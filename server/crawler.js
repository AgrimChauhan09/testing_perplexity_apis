import { getEmbedding } from "./index.js";
import { sanitizeRelatedQuestions } from "./directlineMiddleware.js";

// Crawler state
const crawlerState = {
  status: "idle", // "idle" | "running"
  lastRunAt: null,
  totalRuns: 0,
  lastRunUpdatedCount: 0,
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
  console.log(`[Crawler] ${message}`);
}
/**
 * Executes a crawler refresh cycle over frequently repeated cached queries.
 * @param {Array} queryLogs - Global query log list
 * @param {Array} inMemoryQATurns - Memory fallback turns list
 * @param {object} sessionsCollection - ChromaDB sessions collection
 */
export async function runCrawlerCycle(queryLogs = [], inMemoryQATurns = [], sessionsCollection = null) {
  if (crawlerState.status === "running") {
    addCrawlerLog("Crawler cycle already in progress, skipping.", "warn");
    return { status: "already_running", updatedCount: 0 };
  }

  crawlerState.status = "running";
  addCrawlerLog("Starting periodic crawler refresh cycle for repeated queries...");

  let updatedCount = 0;
  const apiKey = process.env.VITE_PERPLEXITY_API_KEY
  try {
    // 1. Map queries and count frequencies
    const frequencyMap = new Map();
    queryLogs.forEach((log) => {
      const norm = (log.query || "").trim().toLowerCase();
      if (!norm) return;
      if (!frequencyMap.has(norm)) {
        frequencyMap.set(norm, {
          rawQuery: log.query,
          count: 0,
          fromCacheCount: 0,
          latestAnswer: log.answer,
        });
      }
      const item = frequencyMap.get(norm);
      item.count++;
      if (log.fromCache) item.fromCacheCount++;
    });

    // Candidates: Queries queried at least 2 times OR queries served from cache
    const targetCandidates = Array.from(frequencyMap.values()).filter(
      (item) => item.count >= 2 || item.fromCacheCount >= 1
    ); 

    addCrawlerLog(`Found ${targetCandidates.length} candidate repeated/cached queries to inspect.`);

    for (const candidate of targetCandidates) {
      const queryText = candidate.rawQuery;
      addCrawlerLog(`Fetching updated web documentation for query: "${queryText}"...`);

      if (!apiKey) {
        addCrawlerLog(`Skipping "${queryText}" — Perplexity API key not configured.`, "warn");
        continue;
      }

      // Call Perplexity API directly to get updated data
      const systemMessage = {
        role: "system",
        content:
          "You are an expert technical AI assistant exclusively for Advanced Energy (advancedenergy.com).\n" +
          "Fetch the latest official specs, datasheets, schematics, and product details from advancedenergy.com.\n" +
          "CRITICAL: All model acronyms/codes (such as LCM, LCM300, LCM 300, LPP, Paramount, Trek, UltraVolt, Mikron, Artesyn, Excelsys, etc.) refer exclusively to Advanced Energy hardware and power supplies. NEVER interpret any query as mathematics, least common multiple, or elementary math concepts.\n" +
          "Write a thorough, structured, accurate technical answer citing advancedenergy.com sources.",
      };

      try {
        const pRes = await fetch("https://api.perplexity.ai/chat/completions", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: "sonar",
            messages: [systemMessage, { role: "user", content: queryText }],
            search_domain_filter: ["advancedenergy.com"],
            return_citations: true,
            return_related_questions: true,
            temperature: 0.2,
          }),
        });

        if (!pRes.ok) {
          const errBody = await pRes.text().catch(() => "");
          addCrawlerLog(`API fetch error for "${queryText}": HTTP ${pRes.status} ${errBody}`, "error");
          continue;
        }

        const data = await pRes.json();
        const freshAnswer = data.choices?.[0]?.message?.content || "";
        const citations = data.citations || [];
        const turnSources = citations.map((urlStr) => ({
          title: urlStr,
          url: urlStr,
          snippet: "Official product documentation on advancedenergy.com",
        }));
        const rawRelated = data.related_questions || [];
        const relatedQuestions = sanitizeRelatedQuestions(rawRelated);

        if (freshAnswer && freshAnswer.trim().length > 10) {
          const turnText = `${queryText} ${freshAnswer.substring(0, 1000)}`;
          const freshEmbedding = await getEmbedding(turnText);

          // Update memory fallback turns
          const existingMemoryIdx = inMemoryQATurns.findIndex(
            (t) => (t.query || "").trim().toLowerCase() === queryText.trim().toLowerCase()
          );
          const now = Date.now();

          if (existingMemoryIdx !== -1) {
            inMemoryQATurns[existingMemoryIdx].answer = freshAnswer;
            inMemoryQATurns[existingMemoryIdx].sources = turnSources;
            inMemoryQATurns[existingMemoryIdx].relatedQuestions = relatedQuestions;
            inMemoryQATurns[existingMemoryIdx].lastRefreshedAt = now;
          } else {
            inMemoryQATurns.unshift({
              id: `crawler_turn_${now}_${Math.random().toString(36).substring(2, 6)}`,
              sessionId: "crawler_updated",
              userId: "system_crawler",
              query: queryText,
              answer: freshAnswer,
              sources: turnSources,
              relatedQuestions,
              createdAt: now,
              lastRefreshedAt: now,
            });
          }

          // Update ChromaDB Cloud
          if (sessionsCollection) {
            const turnId = `crawler_turn_${now}_${Math.random().toString(36).substring(2, 6)}`;
            await sessionsCollection.upsert({
              ids: [turnId],
              embeddings: [freshEmbedding],
              metadatas: [
                {
                  type: "qa_turn",
                  sessionId: "crawler_updated",
                  userId: "system_crawler",
                  storedQuery: queryText,
                  storedAnswer: freshAnswer.substring(0, 8000),
                  sourcesJson: JSON.stringify(turnSources),
                  relatedQuestionsJson: JSON.stringify(relatedQuestions),
                  entitiesJson: JSON.stringify([]),
                  createdAt: String(now),
                  lastRefreshedAt: String(now),
                  isCrawlerUpdated: true,
                },
              ],
              documents: [queryText],
            });
          }

          updatedCount++;
          addCrawlerLog(`Successfully refreshed and re-indexed cached entry for "${queryText}".`);
        }
      } catch (err) {
        addCrawlerLog(`Error processing query "${queryText}": ${err.message}`, "error");
      }
    }

    crawlerState.lastRunAt = Date.now();
    crawlerState.totalRuns++;
    crawlerState.lastRunUpdatedCount = updatedCount;
    addCrawlerLog(`Crawler cycle completed. Refreshed ${updatedCount} query records.`);
    return { status: "success", updatedCount };
  } catch (err) {
    addCrawlerLog(`Crawler cycle failed: ${err.message}`, "error");
    return { status: "error", message: err.message, updatedCount: 0 };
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

export function startPeriodicCrawler(queryLogsGetter, inMemoryQATurnsGetter, sessionsCollectionGetter, intervalMs = 300000) {
  addCrawlerLog(`Initializing background crawler timer (interval: ${Math.round(intervalMs / 1000)}s)...`);

  // Initial run after 10 seconds startup delay
  setTimeout(() => {
    runCrawlerCycle(queryLogsGetter(), inMemoryQATurnsGetter(), sessionsCollectionGetter()).catch((err) =>
      console.error("[Crawler] Startup run error:", err.message)
    );
  }, 10000);

  // Periodic schedule
  const intervalId = setInterval(() => {
    runCrawlerCycle(queryLogsGetter(), inMemoryQATurnsGetter(), sessionsCollectionGetter()).catch((err) =>
      console.error("[Crawler] Periodic run error:", err.message)
    );
  }, intervalMs);

  return intervalId;
}
