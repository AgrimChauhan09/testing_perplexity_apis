// Direct Line client for Copilot Studio Web Channel
//
// Correct flow (this is the part that was broken before):
//   1. POST /api/directline/token          -> raw Direct Line token (from secret)
//   2. POST /api/directline-api/conversations (with that token) -> conversationId + conversation-scoped token
//   3. Use the conversation-scoped token for every /conversations/{id}/... call after that
//
// Step 2 is mandatory. Sending activities using the token from step 1 alone
// (skipping /conversations) is what produced the 404s.

const DIRECT_LINE_BASE = "/api/directline-api";
const POLL_INTERVAL_MS = 600;
const REPLY_TIMEOUT_MS = 90000;
const INITIAL_POLL_DELAY_MS = 500; // give the agent a moment before the first poll

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function directLineFetch(path, token, options = {}) {
  if (!token) {
    throw new Error(`directLineFetch called without a token (path: ${path})`);
  }

  const res = await fetch(`${DIRECT_LINE_BASE}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...options.headers,
    },
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(
      `Direct Line request failed [${options.method || "GET"} ${path}] (${res.status})${
        detail ? `: ${detail}` : ""
      }`
    );
  }

  if (res.status === 204) return null;

  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Direct Line response for ${path} was not valid JSON: ${text.slice(0, 200)}`);
  }
}

/**
 * Step 1 + Step 2 combined: get a token, then immediately start a conversation
 * with it. This is the piece that must never be skipped.
 */
export async function acquireDirectLineSession() {
  // Step 1: get the raw token from our backend (which holds the secret)
  const res = await fetch("/api/directline/token", { method: "POST" });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(
      `Failed to acquire Direct Line token (${res.status})${detail ? `: ${detail}` : ""}`
    );
  }

  const payload = await res.json().catch(() => null);
  const token = payload?.token;

  if (!token) {
    throw new Error(
      "Direct Line token response did not include a token — check DIRECT_LINE_SECRET / DIRECT_LINE_TOKEN_ENDPOINT in .env"
    );
  }

  // Step 2: actually start the conversation with that token. Skipping this
  // and going straight to postUserMessage is what causes 404s.
  const started = await directLineFetch("/conversations", token, {
    method: "POST",
    body: JSON.stringify({}),
  });

  if (!started?.conversationId) {
    throw new Error(
      "POST /conversations did not return a conversationId — the token from step 1 may be invalid/expired, or the proxy isn't forwarding the Authorization header."
    );
  }

  // Direct Line usually issues a fresh, conversation-scoped token here.
  // Use it going forward; fall back to the original token only if absent.
  return {
    token: started.token || token,
    conversationId: started.conversationId,
    watermark: null,
    expiresIn: started.expires_in ?? payload.expires_in ?? null,
  };
}

export async function postUserMessage(session, text) {
  if (!session?.conversationId || !session?.token) {
    throw new Error("postUserMessage called with an incomplete session (missing conversationId/token)");
  }

  const activity = {
    type: "message",
    from: { id: `user-${crypto.randomUUID()}`, role: "user" },
    text,
  };

  const sent = await directLineFetch(
    `/conversations/${session.conversationId}/activities`,
    session.token,
    { method: "POST", body: JSON.stringify(activity) }
  );

  if (!sent?.id) {
    throw new Error("Direct Line accepted the request but did not return an activity id for the sent message.");
  }

  return sent.id;
}

export async function fetchActivities(session) {
  const query = session.watermark
    ? `?watermark=${encodeURIComponent(session.watermark)}`
    : "";

  const data = await directLineFetch(
    `/conversations/${session.conversationId}/activities${query}`,
    session.token
  );

  if (data?.watermark) {
    session.watermark = data.watermark;
  }

  return data?.activities ?? [];
}

function isBotMessage(activity) {
  return (
    activity?.type === "message" &&
    activity.from?.role !== "user" &&
    activity.from?.id !== "user" &&
    !activity.from?.id?.startsWith("user-")
  );
}

function extractActivityText(activity) {
  if (activity.text?.trim()) return activity.text.trim();

  if (activity.attachments?.length) {
    const parts = [];
    for (const attachment of activity.attachments) {
      if (attachment.contentType === "application/vnd.microsoft.card.adaptive") {
        parts.push(extractAdaptiveCardText(attachment.content));
      } else if (attachment.content?.text) {
        parts.push(String(attachment.content.text));
      }
    }
    if (parts.length) return parts.join("\n\n");
  }

  return "";
}

function extractAdaptiveCardText(card) {
  if (!card?.body) return "";

  const lines = [];
  for (const item of card.body) {
    if (item.type === "TextBlock" && item.text) {
      lines.push(item.text);
    }
    if (item.type === "FactSet" && item.facts) {
      for (const fact of item.facts) {
        lines.push(`${fact.title}: ${fact.value}`);
      }
    }
  }
  return lines.join("\n");
}

/**
 * Poll until the bot sends a message after `afterActivityId`.
 * Returns { text, activities }.
 */
export async function waitForBotReply(session, afterActivityId = null) {
  const deadline = Date.now() + REPLY_TIMEOUT_MS;
  let lastText = "";
  let stablePolls = 0;

  await sleep(INITIAL_POLL_DELAY_MS);

  while (Date.now() < deadline) {
    const activities = await fetchActivities(session);
    const botMessages = activities.filter(isBotMessage);

    let candidates = botMessages;
    if (afterActivityId) {
      const sentIdx = activities.findIndex((a) => a.id === afterActivityId);
      if (sentIdx >= 0) {
        candidates = botMessages.filter((msg) => {
          const idx = activities.findIndex((a) => a.id === msg.id);
          return idx > sentIdx;
        });
      }
      // If the sent activity id isn't in this batch (watermark already moved
      // past it on an earlier poll), keep using all botMessages from this
      // batch — they are by definition newer than what we've already seen.
    }

    const typing = activities.some((a) => a.type === "typing");
    const combined = candidates
      .map(extractActivityText)
      .filter(Boolean)
      .join("\n\n");

    if (combined && !typing) {
      if (combined === lastText) {
        stablePolls += 1;
        if (stablePolls >= 2) {
          return { text: combined, activities: candidates };
        }
      } else {
        lastText = combined;
        stablePolls = 0;
      }
    } else if (typing) {
      lastText = combined || lastText;
      stablePolls = 0;
    }

    await sleep(POLL_INTERVAL_MS);
  }

  if (lastText) return { text: lastText, activities: [] };
  throw new Error("Timed out waiting for AI search response");
}

import { parseMessageSources } from "../utils/parseMessageSources";

/** Send a query and return the bot's full text reply plus extracted sources. */
export async function askDirectLineWithSources(session, query) {
  const activityId = await postUserMessage(session, query);
  const reply = await waitForBotReply(session, activityId);
  const text = reply.text || "";
  const sources = extractSourcesFromActivities(reply.activities, text);
  return { text, sources, activities: reply.activities };
}

export function extractSourcesFromActivities(activities = [], replyText = "") {
  const sourcesMap = new Map();

  const isAeUrl = (urlStr) => {
    try {
      const host = new URL(urlStr).hostname.toLowerCase();
      return host === "advancedenergy.com" || host.endsWith(".advancedenergy.com");
    } catch (e) {
      return false;
    }
  };

  const addSource = (urlStr, titleStr, snippetStr = "") => {
    if (!urlStr || typeof urlStr !== "string") return;
    const cleanUrl = urlStr.trim().replace(/[.,;:!?)]+$/, "");
    if (!cleanUrl.startsWith("http://") && !cleanUrl.startsWith("https://")) return;
    if (!isAeUrl(cleanUrl)) return; // Strictly keep advancedenergy.com URLs only
    if (sourcesMap.has(cleanUrl)) return;

    let displayTitle = titleStr?.trim() || "";
    if (!displayTitle || displayTitle.startsWith("cite:") || /^citation-\d+$/i.test(displayTitle) || /digikey|mouser|newark/i.test(displayTitle)) {
      displayTitle = cleanTitleFromUrl(cleanUrl);
    }
    sourcesMap.set(cleanUrl, {
      title: displayTitle,
      url: cleanUrl,
      snippet: snippetStr || "Official product documentation on advancedenergy.com",
    });
  };

  // 1. Footnotes / Markdown links from replyText
  if (replyText) {
    const parsed = parseMessageSources(replyText);
    if (parsed.sources && parsed.sources.length > 0) {
      parsed.sources.forEach((s) => addSource(s.url, s.title));
    }

    // Markdown inline links: [Title](https://...)
    const linkRegex = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
    let match;
    while ((match = linkRegex.exec(replyText)) !== null) {
      addSource(match[2], match[1]);
    }
  }

  // 2. Direct Line Activity Entities & Attachments
  if (Array.isArray(activities)) {
    for (const activity of activities) {
      if (Array.isArray(activity.entities)) {
        for (const entity of activity.entities) {
          if (entity.citation?.url) {
            addSource(entity.citation.url, entity.citation.title || entity.citation.name, entity.citation.snippet);
          } else if (entity.url) {
            addSource(entity.url, entity.name || entity.title);
          }
        }
      }

      if (Array.isArray(activity.attachments)) {
        for (const att of activity.attachments) {
          if (att.content?.buttons) {
            for (const btn of att.content.buttons) {
              if (btn.type === "openUrl" && btn.value) {
                addSource(btn.value, btn.title);
              }
            }
          }
          if (att.content?.body && Array.isArray(att.content.body)) {
            for (const bodyItem of att.content.body) {
              if (bodyItem.url) {
                addSource(bodyItem.url, bodyItem.title || bodyItem.text);
              }
            }
          }
        }
      }
    }
  }

  return Array.from(sourcesMap.values());
}

function cleanTitleFromUrl(urlStr) {
  try {
    const parsed = new URL(urlStr);
    let pathname = parsed.pathname.replace(/\/$/, "");
    const parts = pathname.split("/").filter(Boolean);
    if (parts.length > 0) {
      const lastPart = parts[parts.length - 1];
      return lastPart
        .replace(/[-_]/g, " ")
        .replace(/\.html?$/i, "")
        .replace(/\b\w/g, (c) => c.toUpperCase()) || "Advanced Energy Page";
    }
  } catch (e) {}
  return "Advanced Energy Document";
}

/** Send a query and return the bot's full text reply. */
export async function askDirectLine(session, query) {
  const activityId = await postUserMessage(session, query);
  const reply = await waitForBotReply(session, activityId);
  return reply.text;
}

/** One-shot search — fresh conversation per query. */
export async function searchProducts(query) {
  const session = await acquireDirectLineSession();
  return askDirectLine(session, query);
}

/** Read any welcome message the agent sent when the conversation started. */
export async function getWelcomeGreeting(session) {
  await sleep(600);
  const activities = await fetchActivities(session);
  const greeting = activities
    .filter(isBotMessage)
    .map(extractActivityText)
    .filter(Boolean)
    .join("\n");
  return greeting;
}