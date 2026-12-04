import { fetchRochesterCommerceSearchResults, resetRochesterCatalogCache } from "../server/catalog/rochesterCatalog.js";
import { getClientConfig } from "../../server/clientConfig.js";
import { resolveCatalogListContinuation } from "../server/catalog/rochesterCatalogContinuation.js";
import { snippetField } from "../server/catalog/rochesterCatalogFilters.js";

const messages = [
  { role: "user", content: "Show 5 op-amps in SOIC package from Rochester." },
  {
    role: "assistant",
    content: `Here are **5** verified Rochester products:

| # | Part Number | Manufacturer | Technology Subcategory | Description | Stock | Price | Package | Rochester Link |
|---|---|---|---|---|---|---|---|---|
| 1 | AD629AR-REEL7 | x | Amplifiers | op | In Stock | $5.08 | SOIC | link |
| 2 | AD745JR-16-REEL7 | x | Amplifiers | op | In Stock | $5 | SOIC | link |
| 3 | AD744JR-REEL | x | Amplifiers | op | In Stock | $5 | SOIC | link |
| 4 | AD648KR | x | Amplifiers | op | In Stock | $5 | SOIC | link |
| 5 | AD745JRZ-16-REEL | x | Amplifiers | op | In Stock | $5 | SOIC | link |`,
  },
  { role: "user", content: "can you give me 5 more" },
];

const cont = resolveCatalogListContinuation(messages, "can you give me 5 more");
resetRochesterCatalogCache();
const rows = await fetchRochesterCommerceSearchResults({
  query: "can you give me 5 more",
  catalogContinuation: cont,
  clientConfig: getClientConfig("rochester-electronics"),
  maxResults: 10,
});

const prior = new Set(cont.excludePartKeys);
for (const r of rows.filter((x) => x.sourceType === "catalog")) {
  const part = snippetField(r.snippet, "Manufacturer OPN") || r.title;
  const key = part.replace(/[^a-z0-9]/gi, "").toLowerCase();
  console.log(part, prior.has(key) ? "DUPLICATE" : "ok", snippetField(r.snippet, "Unit price"));
}
