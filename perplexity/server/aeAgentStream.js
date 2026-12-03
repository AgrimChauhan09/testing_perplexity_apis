import { filterOfficialCitations } from "./aeSearchConfig.js";
import { filterOfficialCitations as filterClientCitations } from "./clientConfig.js";

/** Extract citation URLs from an Agent API response output array. */
export function extractAgentCitationUrls(output = [], clientConfig = null, { open = false } = {}) {
  const urls = [];
  const seen = new Set();

  const pushUrl = (value) => {
    if (typeof value !== "string" || !value.trim() || seen.has(value)) return;
    seen.add(value);
    urls.push(value);
  };

  for (const item of output) {
    if (!item || typeof item !== "object") continue;

    if (item.type === "search_results" && Array.isArray(item.results)) {
      for (const result of item.results) {
        pushUrl(result?.url || result?.link);
      }
    }

    if (Array.isArray(item.citations)) {
      for (const cite of item.citations) {
        if (typeof cite === "string") pushUrl(cite);
        else pushUrl(cite?.url || cite?.link);
      }
    }

    if (Array.isArray(item.content)) {
      for (const block of item.content) {
        if (block?.type === "output_text" && Array.isArray(block.annotations)) {
          for (const ann of block.annotations) {
            pushUrl(ann?.url || ann?.link);
          }
        }
      }
    }
  }

  // AE cross reference: the competitor's own datasheet / distributor pages are sources too.
  if (open) return urls;
  if (clientConfig && clientConfig.clientId !== "advanced-energy") {
    return filterClientCitations(urls, clientConfig).map((source) => source.url);
  }
  return filterOfficialCitations(urls);
}

/**
 * Normalize Agent API SSE chunks into Sonar-shaped frames for the existing client parser.
 */
export function parseAgentSseChunk(rawLine, state) {
  if (!rawLine.startsWith("data:")) return state;

  const raw = rawLine.slice(5).trim();
  if (!raw || raw === "[DONE]") return state;

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return state;
  }

  if (payload.error) {
    state.error = payload.error?.message || payload.error;
    return state;
  }

  const eventType = payload.type || payload.event || "";

  if (eventType === "response.output_text.delta" && payload.delta) {
    state.accumulatedText += payload.delta;
    state.pendingDelta = payload.delta;
    return state;
  }

  if (eventType === "response.completed" || payload.status === "completed") {
    const output = payload.response?.output || payload.output;
    if (Array.isArray(output)) {
      state.completedOutput = output;
      const cites = extractAgentCitationUrls(output, state.clientConfig, { open: state.openCitations });
      if (cites.length) state.citations = cites;
    }
    if (payload.response?.output_text) {
      state.accumulatedText = payload.response.output_text;
    }
    return state;
  }

  if (Array.isArray(payload.output)) {
    state.completedOutput = payload.output;
    const cites = extractAgentCitationUrls(payload.output, state.clientConfig, { open: state.openCitations });
    if (cites.length) state.citations = cites;
    if (payload.output_text) state.accumulatedText = payload.output_text;
  }

  const delta =
    payload.delta ||
    payload.choices?.[0]?.delta?.content ||
    payload.choices?.[0]?.message?.content;
  if (typeof delta === "string" && delta) {
    state.accumulatedText += delta;
    state.pendingDelta = delta;
  }

  return state;
}

export function createAgentStreamState(clientConfig = null, { openCitations = false } = {}) {
  return {
    openCitations,
    accumulatedText: "",
    citations: [],
    completedOutput: null,
    pendingDelta: "",
    error: null,
    clientConfig,
  };
}

export function toSonarDeltaFrame(textDelta) {
  return {
    choices: [{ delta: { content: textDelta } }],
  };
}
