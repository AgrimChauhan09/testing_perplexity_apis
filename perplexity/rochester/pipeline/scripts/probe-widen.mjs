const u =
  "https://rocelec.widen.net/view/pdf/006abepg93/MAXMS06921-1.pdf?t.download=true&u=5oefqw";
const r = await fetch(u, {
  headers: { "User-Agent": "Mozilla/5.0", Accept: "application/pdf" },
});
const t = await r.text();
console.log("ct", r.headers.get("content-type"), "len", t.length);
const pdfUrls = [...t.matchAll(/https?:\/\/[^"'\\s]+\.pdf[^"'\\s]*/gi)].map((m) => m[0]);
console.log("pdf urls in page", pdfUrls.slice(0, 5));
const embed = t.match(/embed\.widencdn\.net[^"'\\s]+/i);
console.log("embed", embed?.[0]?.slice(0, 120));
