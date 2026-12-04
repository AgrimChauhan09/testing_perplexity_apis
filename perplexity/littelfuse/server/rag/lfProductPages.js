

let cache = { mtime: 0, pages: [], byKey: new Map(), byUrl: new Map() };

/** Product page as plain evidence text (the same layout as its Milvus chunk). */
function productPageText(p) {
  return [
    `Advanced Energy product: ${p.name}${p.status ? ` — lifecycle status on advancedenergy.com: ${p.status}` : ""}`,
    p.tagline ? `Tagline: ${p.tagline}` : "",
    p.overview ? `Overview: ${p.overview}` : "",
    p.features?.length ? `Features:\n${p.features.map((f) => `- ${f}`).join("\n")}` : "",
    p.benefits?.length ? `Benefits:\n${p.benefits.map((f) => `- ${f}`).join("\n")}` : "",
    p.specifications?.length ? `Key specifications (product page):\n${p.specifications.map(([k, v]) => `- ${k}: ${v}`).join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Evidence row (aeMilvusRowToSearchResult shape) for one product page. */
export function productPageRow(p) {
  const docName = `${p.name} product page`;
  return {
    title: `${docName} — advancedenergy.com`,
    docName,
    where: "",
    productUrl: "",
    url: p.url,
    snippet: `[${docName} | Advanced Energy | advancedenergy.com]\n${productPageText(p)}`,
    sourceType: "official_page",
    officialTechnicalPdf: false,
    aeMilvus: true,
    aeSitePage: true,
    isPdf: false,
    retrievalBackend: "product_page",
    documentId: p.documentId || null,
    chunkId: `pp-${p.documentId || p.url}`,
    page: null,
    series: p.name,
    isTable: false,
    score: null,
  };
}

