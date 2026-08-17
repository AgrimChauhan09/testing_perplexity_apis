import crypto from "crypto";
import { getEmbedding } from "./index.js";

// Crawler state
const crawlerState = {
  status: "idle", // "idle" | "running"
  lastRunAt: null,
  totalRuns: 0,
  lastRunCheckedCount: 0,
  healthyCount: 0,
  brokenCount: 0,
  logs: [],
};

function addCrawlerLog(message, level = "info") {
  const entry = {
    timestamp: Date.now(),
    level,
    message,
  };
  crawlerState.logs.unshift(entry);
  if (crawlerState.logs.length > 50) crawlerState.logs.pop();
  console.log(`[AE Link Crawler] ${message}`);
}

/**
 * Validates whether an official documentation link is alive and responding with HTTP 200 OK.
 * Checks against 501 (Not Implemented), 500 (Server Error), 404 (Not Found), and connection timeouts.
 */
async function validateUrlHealth(urlStr) {
  if (!urlStr || typeof urlStr !== "string" || !urlStr.startsWith("http")) {
    return { valid: false, status: 400, statusText: "Invalid URL" };
  }

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);

    // Try lightweight HEAD request first
    let response = await fetch(urlStr, {
      method: "HEAD",
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AE-Health-Crawler/1.0",
        Accept: "text/html,*/*",
      },
      signal: controller.signal,
    }).catch(() => null);

    clearTimeout(timeoutId);

    // If server does not allow HEAD (405) or not implemented (501), retry with lightweight GET
    if (!response || response.status === 405 || response.status === 501) {
      const getController = new AbortController();
      const getTimeoutId = setTimeout(() => getController.abort(), 8000);
      response = await fetch(urlStr, {
        method: "GET",
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AE-Health-Crawler/1.0",
          Accept: "text/html,*/*",
        },
        signal: getController.signal,
      }).catch(() => null);
      clearTimeout(getTimeoutId);
    }

    if (!response) {
      return { valid: false, status: 504, statusText: "Unreachable / Timeout" };
    }

    const isValid200 = response.status === 200 || (response.status >= 200 && response.status < 300);
    return {
      valid: isValid200,
      status: response.status,
      statusText: isValid200 ? "200 OK" : `HTTP ${response.status}`,
    };
  } catch (err) {
    return { valid: false, status: 500, statusText: err.message };
  }
}

/**
 * Executes a 7-day link health and validation cycle across all indexed documentation links.
 * Cost: $0 (Validates link health only, no LLM API calls).
 * @param {Array} queryLogs - Global query log list
 * @param {Array} inMemoryQATurns - Memory fallback turns list
 * @param {object} sessionsCollection - ChromaDB sessions collection
 */
export async function runCrawlerCycle(queryLogs = [], inMemoryQATurns = [], sessionsCollection = null) {
  if (crawlerState.status === "running") {
    addCrawlerLog("Link health validation cycle already in progress, skipping.", "warn");
    return { status: "already_running", checkedCount: 0 };
  }

  crawlerState.status = "running";
  addCrawlerLog("Starting 7-day Advanced Energy documentation link validation cycle...");

  let totalChecked = 0;
  let healthyLinks = 0;
  let brokenLinks = 0;

  try {
    // 1. Gather all unique documentation URLs from in-memory QA turns and query logs
    const urlMap = new Map(); // url -> Set of turn objects/ids referencing it

    inMemoryQATurns.forEach((turn) => {
      if (Array.isArray(turn.sources)) {
        turn.sources.forEach((s) => {
          const url = typeof s === "string" ? s : s?.url;
          if (url && url.startsWith("http")) {
            if (!urlMap.has(url)) urlMap.set(url, []);
            urlMap.get(url).push(turn);
          }
        });
      }
    });

    queryLogs.forEach((log) => {
      if (Array.isArray(log.sources)) {
        log.sources.forEach((s) => {
          const url = typeof s === "string" ? s : s?.url;
          if (url && url.startsWith("http")) {
            if (!urlMap.has(url)) urlMap.set(url, []);
          }
        });
      }
    });

    addCrawlerLog(`Found ${urlMap.size} unique documentation URLs to validate for HTTP 200.`);

    // 2. Validate each link's HTTP status
    const verifiedUrlStatus = new Map(); // url -> { valid: boolean, status: number }

    for (const [url, referencingTurns] of urlMap.entries()) {
      totalChecked++;
      const health = await validateUrlHealth(url);
      verifiedUrlStatus.set(url, health);

      if (health.valid) {
        healthyLinks++;
        addCrawlerLog(`[200 OK] Valid link: ${url}`);
      } else {
        brokenLinks++;
        addCrawlerLog(`[BROKEN ${health.status}] Link failed health check: ${url} (${health.statusText})`, "warn");

        // Clean broken link from referencing turns
        referencingTurns.forEach((turn) => {
          if (Array.isArray(turn.sources)) {
            turn.sources = turn.sources.filter((s) => {
              const u = typeof s === "string" ? s : s?.url;
              return u !== url;
            });
          }
        });
      }
    }

    // 3. Update ChromaDB if sessionsCollection is connected
    if (sessionsCollection && inMemoryQATurns.length > 0) {
      for (const turn of inMemoryQATurns) {
        if (turn.id && turn.query) {
          try {
            const turnEmbedding = await getEmbedding(turn.query);
            await sessionsCollection.upsert({
              ids: [turn.id],
              embeddings: [turnEmbedding],
              metadatas: [
                {
                  type: "qa_turn",
                  sessionId: turn.sessionId || "global",
                  userId: turn.userId || "guest",
                  storedQuery: turn.query,
                  storedAnswer: (turn.answer || "").substring(0, 8000),
                  sourcesJson: JSON.stringify(turn.sources || []),
                  relatedQuestionsJson: JSON.stringify(turn.relatedQuestions || []),
                  entitiesJson: JSON.stringify(turn.entities || []),
                  createdAt: String(turn.createdAt || Date.now()),
                  lastVerifiedAt: String(Date.now()),
                },
              ],
              documents: [turn.query],
            });
          } catch (e) {
            // ignore individual upsert errors
          }
        }
      }
    }

    crawlerState.lastRunAt = Date.now();
    crawlerState.totalRuns++;
    crawlerState.lastRunCheckedCount = totalChecked;
    crawlerState.healthyCount = healthyLinks;
    crawlerState.brokenCount = brokenLinks;

    addCrawlerLog(
      `Link health cycle complete: ${totalChecked} checked | ${healthyLinks} Healthy (200 OK) | ${brokenLinks} Broken (Filtered). Next run in 7 days.`
    );

    return {
      status: "success",
      checkedCount: totalChecked,
      healthyCount: healthyLinks,
      brokenCount: brokenLinks,
    };
  } catch (err) {
    addCrawlerLog(`Link health validation cycle failed: ${err.message}`, "error");
    return { status: "error", message: err.message, checkedCount: totalChecked };
  } finally {
    crawlerState.status = "idle";
  }
}

export function getCrawlerStatus() {
  return {
    ...crawlerState,
    logCount: crawlerState.logs.length,
  };
}

// 7 days in milliseconds: 7 * 24 * 60 * 60 * 1000 = 604,800,000 ms
export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * 7-Day periodic link validation scheduler.
 * Runs once every 7 days (604,800s) to guarantee high link quality and 0 broken links.
 */
export function startPeriodicCrawler(
  queryLogsGetter,
  inMemoryQATurnsGetter,
  sessionsCollectionGetter,
  intervalMs = SEVEN_DAYS_MS
) {
  const safeInterval = intervalMs && intervalMs > 0 ? intervalMs : SEVEN_DAYS_MS;
  addCrawlerLog(`7-Day Link Health Validator initialized (interval: ${Math.round(safeInterval / (1000 * 60 * 60 * 24))} days)...`);

  // Initial startup verification after 30 seconds
  setTimeout(() => {
    runCrawlerCycle(queryLogsGetter(), inMemoryQATurnsGetter(), sessionsCollectionGetter()).catch((err) =>
      console.error("[AE Link Crawler] Initial run error:", err.message)
    );
  }, 30000);

  // Periodic 7-day schedule
  const intervalId = setInterval(() => {
    runCrawlerCycle(queryLogsGetter(), inMemoryQATurnsGetter(), sessionsCollectionGetter()).catch((err) =>
      console.error("[AE Link Crawler] 7-day periodic error:", err.message)
    );
  }, safeInterval);

  return intervalId;
}
