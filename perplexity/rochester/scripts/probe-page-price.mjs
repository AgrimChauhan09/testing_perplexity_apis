const html = await fetch("https://www.rocelec.com/part/01t4w00000PPJGwAAP-LM317LCDRG4", {
  headers: { "User-Agent": "Mozilla/5.0" },
}).then((r) => r.text());

const apis = [...html.matchAll(/\/webruntime\/api[^"'\\s]+/g)].map((m) => m[0]);
const unique = [...new Set(apis)].filter((u) => /pric|product|commerce/i.test(u));
console.log(unique.slice(0, 30));
