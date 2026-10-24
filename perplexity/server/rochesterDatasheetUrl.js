/**
 * Rochester catalogue often stores manufacturer datasheet URLs with ST.com CMS
 * suffixes (.../file.pdf/jcr:content/...). Browsers need the direct .pdf path.
 */
export function normalizeRochesterDatasheetUrl(url = "") {
  let u = String(url || "").trim();
  if (!u || !/^https?:\/\//i.test(u)) return "";

  const stFiles = u.match(/^(https?:\/\/[^?\s]+\/files\/[^/?\s]+\.pdf)/i);
  if (stFiles) return stFiles[1];

  const pdfBeforeJcr = u.match(/^(https?:\/\/[^?\s]+\.pdf)(?=\/jcr:)/i);
  if (pdfBeforeJcr) return pdfBeforeJcr[1];

  if (/widen\.net/i.test(u) && !/\.pdf(\?|$)/i.test(u)) {
    const widenPdf = u.match(/^(https?:\/\/[^?\s]+\.pdf)/i);
    if (widenPdf) return widenPdf[1];
  }

  return u;
}
