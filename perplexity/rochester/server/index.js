/**
 * Rochester Electronics company module: the only entry point the platform (perplexity/server)
 * uses. Registered in server/companies.js for client_id "rochester-electronics".
 */
export const CLIENT_ID = "rochester-electronics";
export { handleRochesterChat as handleChat } from "./chat/rochesterChatHandler.js";
export { registerRochesterRoutes as registerRoutes } from "./routes/rochesterRoutes.js";

/** Market-pricing widget: Rochester's own live catalogue row. Returns a function that adds it to the result. */
export async function prepareMarketRows(partNumber) {
  const { rochesterOwnListing, applyRochesterMarketRows } = await import("./routes/rochesterMarket.js");
  const own = await rochesterOwnListing(partNumber);
  return (result) => applyRochesterMarketRows(result, own, partNumber);
}
