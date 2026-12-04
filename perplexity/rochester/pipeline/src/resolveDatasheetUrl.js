/**
 * Rochester Commerce often stores Widen *viewer* URLs (HTML 200).
 * Direct PDF bytes live on rocelec.widen.net/download/rocelec/...
 */
export function resolveDatasheetDownloadUrl(url = "") {
  let u = String(url).trim();
  if (!u) return u;

  let m = u.match(/rocelec\.widen\.net\/view\/pdf\/([^/]+)\/([^/?#]+)/i);
  if (m) {
    return `https://rocelec.widen.net/download/rocelec/${m[1]}/${m[2]}`;
  }

  m = u.match(/embed\.widencdn\.net\/pdf\/plus\/rocelec\/([^/]+)\/([^/?#]+)/i);
  if (m) {
    return `https://rocelec.widen.net/download/rocelec/${m[1]}/${m[2]}`;
  }

  if (/^http:\/\//i.test(u)) {
    u = u.replace(/^http:/i, "https:");
  }

  return u;
}

export function isWidenViewerUrl(url = "") {
  return /rocelec\.widen\.net\/view\/pdf|embed\.widencdn\.net\/pdf/i.test(url);
}
