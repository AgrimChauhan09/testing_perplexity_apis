import fs from "node:fs/promises";
import path from "node:path";

function briefHit(h) {
  return {
    chunkId: h.chunkId,
    score:
      h.rerankScore ??
      h.finalScore ??
      h.rrfScore ??
      h.bm25Score ??
      h.similarity ??
      null,
    product: h.product,
    series: h.series,
    section: h.section,
    page: h.page,
  };
}

export function buildRetrievalDebugReport(pack) {
  const retrieved = (pack.debug?.reranked || pack.results || []).map((h, i) => ({
    rank: i + 1,
    chunkId: h.chunkId,
    vectorScore: h.similarity ?? null,
    bm25Score: h.bm25Score ?? null,
    rrfScore: h.rrfScore ?? null,
    rerankerScore: h.rerankScore ?? null,
    score: h.rerankScore ?? h.finalScore ?? h.hybridScore ?? h.similarity ?? null,
    productName: h.product || h.metadata?.productName,
    manufacturer: h.metadata?.manufacturer,
    series: h.series || h.metadata?.series,
    page: h.page,
    section: h.section,
  }));

  const validation = pack.scopeValidation || { pass: true, reason: "not_checked" };

  return {
    query: pack.query,
    intent: pack.intent || pack.productionIntent?.intent,
    productionIntent: pack.productionIntent || null,
    detectedIntent: pack.intent || pack.route,
    route: pack.route,
    manufacturerFilter: pack.manufacturerFilter || null,
    detectedProduct: pack.requestedPart || pack.detectedPart || null,
    extractedMpn: pack.requestedPart || null,
    extractedRequirements: pack.extractedRequirements || null,
    conversationContext: pack.conversationContext || null,
    parametricValidation: pack.extractedRequirements
      ? { requirements: pack.extractedRequirements, note: "see parametric search module for rows" }
      : null,
    retrievedChunks: retrieved,
    finalSelectedChunks: (pack.results || []).map((h, i) => ({
      rank: i + 1,
      chunkId: h.chunkId,
      productName: h.product || h.metadata?.productName,
      series: h.series,
      page: h.page,
      section: h.section,
      score: h.hybridScore ?? h.rerankScore ?? null,
    })),
    validationResult: validation.pass ? "PASS" : "FAIL",
    validation,
    vectorResults: (pack.debug?.vector || []).map(briefHit),
    bm25Results: (pack.debug?.bm25 || []).map(briefHit),
    rrfResults: (pack.debug?.rrf || []).map(briefHit),
    rerankedResults: (pack.debug?.reranked || []).map((h) => ({
      rank: h.rerankRank,
      rerankScore: h.rerankScore,
      product: h.product,
      section: h.section,
      page: h.page,
      chunkId: h.chunkId,
    })),
    finalContextSentToGroq: (pack.results || []).map((h) => ({
      chunkId: h.chunkId,
      product: h.product,
      section: h.section,
      page: h.page,
      textPreview: String(h.text || "").slice(0, 400),
    })),
    config: pack.config,
  };
}

export async function persistDebugReport(report, debugDir) {
  await fs.mkdir(debugDir, { recursive: true });
  const safe = String(report.query || "query")
    .slice(0, 48)
    .replace(/[^\w-]+/g, "_");
  const file = path.join(debugDir, `${Date.now()}_${safe}.json`);
  await fs.writeFile(file, JSON.stringify(report, null, 2), "utf8");
  return file;
}

export function printRetrievalDebug(report) {
  console.log("\n======== RAG RETRIEVAL DEBUG ========");
  console.log("QUERY:", report.query);
  console.log("Detected intent:", report.detectedIntent || report.route);
  console.log("Detected product:", report.detectedProduct);
  if (report.extractedRequirements) {
    console.log("Extracted requirements:", report.extractedRequirements);
  }
  console.log("\nRETRIEVED CHUNKS");
  for (const r of report.retrievedChunks || report.rerankedResults || []) console.log(" -", r);
  console.log("\nFINAL SELECTED CHUNKS");
  for (const r of report.finalSelectedChunks || report.finalContextSentToGroq || []) console.log(" -", r);
  console.log("\nValidation result:", report.validationResult || (report.validation?.pass ? "PASS" : "FAIL"));
  if (report.validation && !report.validation.pass) console.log("Validation detail:", report.validation);
  console.log("=====================================\n");
}
