const PDF_MAGIC = Buffer.from("%PDF");

/**
 * @param {Buffer} buffer
 * @param {{ contentType?: string }} meta
 */
export function validatePdfBuffer(buffer, meta = {}) {
  if (!buffer || buffer.length === 0) {
    return { valid: false, error: "empty_file" };
  }

  const sniff = buffer.subarray(0, Math.min(2048, buffer.length));
  const asText = sniff.toString("utf8", 0, Math.min(512, sniff.length)).toLowerCase();

  if (
    asText.includes("<!doctype html") ||
    asText.includes("<html") ||
    asText.includes("<head>") ||
    asText.trim().startsWith("{") ||
    asText.trim().startsWith("[")
  ) {
    return { valid: false, error: "html_or_json_response" };
  }

  const hasPdfMagic = sniff.subarray(0, 4).equals(PDF_MAGIC);
  if (!hasPdfMagic) {
    return { valid: false, error: "missing_pdf_magic" };
  }

  const ct = String(meta.contentType || "").toLowerCase();
  if (
    ct &&
    !ct.includes("pdf") &&
    !ct.includes("octet-stream") &&
    !ct.includes("application/download") &&
    !ct.includes("binary")
  ) {
    return { valid: true, warning: `non_pdf_content_type:${meta.contentType}` };
  }

  return { valid: true };
}

/**
 * Re-validate an on-disk file (resume / skip path).
 */
export async function validatePdfFile(filePath, fs) {
  const stat = await fs.stat(filePath);
  if (!stat.size) return { valid: false, error: "empty_file" };
  const fd = await fs.open(filePath, "r");
  const head = Buffer.alloc(Math.min(2048, stat.size));
  await fd.read(head, 0, head.length, 0);
  await fd.close();
  return validatePdfBuffer(head, {});
}
