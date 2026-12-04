/**
 * Live GPT-5.4 mini + Rochester commerce tool conversation (requires OPENAI_API_KEY).
 * Usage: node scripts/test-rochester-orchestrator-conversation.mjs
 */
import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { getClientConfig } from "../../server/clientConfig.js";
import { runRochesterOrchestrator } from "../server/core/rochesterOrchestrator.js";
import { resolveRochesterSynthesisConfig } from "../server/shared/llmProviderConfig.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, "..", ".env") });

const clientConfig = getClientConfig("rochester-electronics");
const part = "EN80C186XL-20";

const turns = [
  `What is the stock price for ${part} for 300 units?`,
  "What about 2000?",
  "Are you sure about pricing?",
  "What about 500 instead?",
  "Give me all pricing breaks from 0 to 10000.",
  "Show the pricing in a table.",
  "What is the price for 100 units?",
  "Compare 100, 500 and 2000 units.",
];

const messages = [];

function readEnv(key) {
  return process.env[key] || "";
}

const synth = resolveRochesterSynthesisConfig(readEnv, process.env);
if (!synth.apiKey) {
  console.error("Set OPENAI_API_KEY (or LLM_API_KEY) in perplexity/.env to run this script.");
  process.exit(1);
}

let topicHint = part;
for (let i = 0; i < turns.length; i++) {
  const userQuery = turns[i];
  messages.push({ role: "user", content: userQuery });
  console.log(`\n--- Turn ${i + 1} ---\nUser: ${userQuery}\n`);
  const result = await runRochesterOrchestrator({
    userQuery,
    messages,
    topicHint,
    clientConfig,
    readEnvVar: readEnv,
    initialEnv: process.env,
  });
  if (!result.ok) {
    console.error("Orchestrator failed:", result.error);
    process.exit(1);
  }
  console.log(result.text);
  console.log("\nTools:", JSON.stringify(result.toolTrace?.map((t) => t.name)));
  messages.push({ role: "assistant", content: result.text });
}

console.log("\nConversation complete.");
