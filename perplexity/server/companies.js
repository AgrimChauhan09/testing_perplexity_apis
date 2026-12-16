/**
 * Company modules. Each company's assistant (chat tiers, prompts, RAG, data) lives in its own
 * folder and exposes one entry module; the platform reaches a company only through this list.
 *
 *   perplexity/server/rochesterProxy.js          rochester-electronics (Python service: perplexity/rochester)
 *   perplexity/advanced-energy/server/index.js   advanced-energy
 *   perplexity/miller/server/index.js            miller-mmic
 *   perplexity/sei/server/index.js               sei-electronics
 *   perplexity/littelfuse/server/index.js        litt_0259c6c4
 *
 * Entry module contract (all optional except CLIENT_ID and handleChat):
 *   CLIENT_ID                                   canonical client id
 *   handleChat({ req, res, requestPayload, clientConfig, initialEnv, apiKey, usageCtx })
 *   registerRoutes(app, { adminAuthMiddleware, usageTurnMiddleware })
 *   warmUp(env)                                 startup warm-up (document index, models)
 *   prepareMarketRows(partNumber) → (result) => void | Promise   own rows for the market-pricing widget
 *   rewriteSessionMessages(sessions)            fix up stored threads before they are listed
 */
import * as rochester from "./rochesterProxy.js";
import * as advancedEnergy from "../advanced-energy/server/index.js";
import * as miller from "../miller/server/index.js";
import * as sei from "../sei/server/index.js";
import * as littelfuse from "../littelfuse/server/index.js";
import { logProcessMemory, readProcessMemory } from "./memoryDiagnostics.js";

export const COMPANY_MODULES = [rochester, advancedEnergy, miller, sei, littelfuse];
const BY_ID = new Map(COMPANY_MODULES.map((m) => [m.CLIENT_ID, m]));

/** The company module for a client id / client config, or null (generic platform pipeline). */
export function companyModuleFor(clientConfigOrId) {
  const id = typeof clientConfigOrId === "string" ? clientConfigOrId : clientConfigOrId?.clientId;
  return BY_ID.get(String(id || "").trim()) || null;
}

export function registerCompanyRoutes(app, deps) {
  for (const m of COMPANY_MODULES) m.registerRoutes?.(app, deps);
}

export async function warmUpCompanies(env = process.env) {
  // 512MB Render: stop eager work before the next index load can OOM the
  // process (a dead process 502s every page, including the static company sites).
  const capMb = Number(env.WARMUP_RSS_CAP_MB || 420);
  for (const m of COMPANY_MODULES) {
    const rssMb = readProcessMemory().rssMb;
    if (Number.isFinite(capMb) && capMb > 0 && rssMb >= capMb) {
      console.warn(
        `[${m.CLIENT_ID}] warm-up skipped — rss ${rssMb}MB is at the ${capMb}MB cap. The document index loads on the first question.`
      );
      continue;
    }
    try {
      await m.warmUp?.(env);
      logProcessMemory(`after ${m.CLIENT_ID} warm-up`);
    } catch (err) {
      console.warn(`[${m.CLIENT_ID}] warm-up failed:`, err?.message || err);
    }
  }
}
