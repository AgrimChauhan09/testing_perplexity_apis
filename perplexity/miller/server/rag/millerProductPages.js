

let cache = { mtime: 0, pages: [], byKey: new Map(), byUrl: new Map() };

/** Product page as plain evidence text (the same layout as its Milvus chunk). */
function productPageText(p) {
  return [
    `Miller MMIC product: ${p.name}${p.status ? ` — lifecycle status on millermmic.com: ${p.status}` : ""}`,
    p.tagline ? `Tagline: ${p.tagline}` : "",
    p.overview ? `Overview: ${p.overview}` : "",
    p.features?.length ? `Features:\n${p.features.map((f) => `- ${f}`).join("\n")}` : "",
    p.benefits?.length ? `Benefits:\n${p.benefits.map((f) => `- ${f}`).join("\n")}` : "",
    p.specifications?.length ? `Key specifications (product page):\n${p.specifications.map(([k, v]) => `- ${k}: ${v}`).join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Evidence row (millerMilvusRowToSearchResult shape) for one product page. */
export function productPageRow(p) {
  const docName = `${p.name} product page`;
  return {
    title: `${docName} — millermmic.com`,
    docName,
    where: "",
    productUrl: "",
    url: p.url,
    snippet: `[${docName} | Miller MMIC | millermmic.com]\n${productPageText(p)}`,
    sourceType: "official_page",
    officialTechnicalPdf: false,
    millerMilvus: true,
    millerSitePage: true,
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

