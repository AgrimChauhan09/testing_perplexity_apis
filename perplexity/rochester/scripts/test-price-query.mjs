import { fetchRochesterCommerceSearchResults, resetRochesterCatalogCache } from "../server/catalog/rochesterCatalog.js";
import { getClientConfig } from "../../server/clientConfig.js";
import { applyCatalogHardFilters, parseMaxUnitPriceUsd } from "../server/catalog/rochesterCatalogFilters.js";
import { planRochesterCommerceSearch } from "../server/commerce/rochesterCommerceIntent.js";

const q = "Find 5 in-stock Rochester Electronics products priced under $2.";
resetRochesterCatalogCache();
const plan = planRochesterCommerceSearch(q);
console.log("maxPrice", parseMaxUnitPriceUsd(q), "stockOnly", plan.stockOnly);
const rows = await fetchRochesterCommerceSearchResults({
  query: q,
  clientConfig: getClientConfig("rochester-electronics"),
  maxResults: 10,
});
const catalog = rows.filter((r) => r.sourceType === "catalog");
console.log("catalog rows", catalog.length);
if (catalog[0]) console.log("snippet has Unit price:", /Unit price:/i.test(catalog[0].snippet));
