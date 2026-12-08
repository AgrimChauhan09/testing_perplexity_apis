function parsePdfReference(value) {
  const input = String(value || "").trim().replace(/^["']|["']$/g, "");
  let url = "";
  let filename = input.split(/[/\\]/).at(-1);
  if (/^https?:\/\//i.test(input)) {
    try {
      const parsed = new URL(input);
      filename = decodeURIComponent(parsed.pathname.split("/").at(-1));
      url = parsed.origin + parsed.pathname;
    } catch {
      return null;
    }
  }
  if (!/^[^/\\\u0000-\u001f]{1,200}\.pdf$/i.test(filename)) return null;
  return { filename, url };
}

export function rochesterPdfScope(query, selected) {
  const text = String(query || "");
  const references = selected != null
    ? (Array.isArray(selected) ? selected : [selected])
    : [...text.matchAll(/https?:\/\/[^\s<>"'`]+\.pdf(?:[?#][^\s<>"'`]*)?|["'`]([^"'`\r\n]+\.pdf)["'`]|[\p{L}\p{N}_.-]+\.pdf\b/giu)]
      .map(([match, quoted]) => quoted || match);
  if (!references.length && selected == null) return null;
  const documents = [];
  for (const value of references) {
    const ref = parsePdfReference(value);
    if (ref && !documents.some((previous) => previous.url === ref.url &&
      previous.filename.toLowerCase() === ref.filename.toLowerCase())) documents.push(ref);
    if (documents.length === 4) break;
  }
  const explicitPage = /\b(?:pdf\s+)?page\s+(\d{1,5})\b/i.exec(text);
  if (documents.length === 1 && Number(explicitPage?.[1]) > 0) documents[0].page = Number(explicitPage[1]);
  return documents;
}
