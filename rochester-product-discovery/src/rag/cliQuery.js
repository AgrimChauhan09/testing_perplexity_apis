import "./loadEnv.js";
import { retrieveFormatted } from "./retrieve.js";

const args = process.argv.slice(2);
const debug = args.includes("--debug");
const query = args.filter((a) => a !== "--debug").join(" ").trim();

if (!query) {
  console.error("Usage: npm run rag:query -- [--debug] \"your question\"");
  process.exitCode = 1;
} else {
  if (debug) process.env.RAG_RETRIEVAL_DEBUG = "1";
  const result = await retrieveFormatted(query, { debug });
  console.log(JSON.stringify(result, null, 2));
}
