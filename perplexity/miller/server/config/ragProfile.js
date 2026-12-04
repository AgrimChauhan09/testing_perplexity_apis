/**
 * Datasheet-RAG clients: one profile per manufacturer whose datasheets are
 * indexed in Milvus by perplexity/rochester/pipeline (v2 pipeline). The AE
 * stack (aeMilvusRag / aeConversation / aeIntentClassifier / aeSpecGrounding /
 * aeSources / aeSearchConfig prompts) is generic over this profile, so a new
 * manufacturer only needs an entry here + its crawler mapping + collection.
 *
 * The profile for the current request is set once (directlineMiddleware →
 * enterRagProfile) and read with currentRagProfile(); anything that runs
 * outside a request (tests, warm-up) gets the Advanced Energy profile, i.e.
 * exactly the behaviour these modules had before.
 */
import { AsyncLocalStorage } from "node:async_hooks";

const mapping = (rel) => new URL(rel, import.meta.url);

export const RAG_PROFILES = {

  miller: {
    id: "miller",
    clientId: "miller-mmic",
    brand: "Miller MMIC",
    shortBrand: "Miller MMIC",
    domain: "millermmic.com",
    siteUrl: "https://millermmic.com/",
    milvusTarget: "miller",
    mappingPath: mapping("../../datasheets/miller_datasheet_mapping.json"),
    productPageLabel: "product page",
    productScope:
      "RF / microwave MMICs: low-noise, driver, power, gain-block and distributed amplifiers, switches, digital attenuators and phase shifters, mixers, dividers, couplers, equalizers, filters, limiters, frequency multipliers / dividers, VCOs and true-time-delay devices",
    exampleModels: "**MML011** or **MM3014**",
    exampleModelsLong: "**MML011**, **MM3014** or **MMP145**",
    exampleQuestions: '*"Noise figure of MML011"* or *"MM3014 P1dB and gain"*',
    envPrefix: "MILLER",
    logTag: "Miller",
  },

};

const BY_CLIENT = new Map(Object.values(RAG_PROFILES).map((p) => [p.clientId, p]));

/** Profile for a client config / client id, or null when the client has no datasheet RAG. */
export function ragProfileForClient(clientConfigOrId) {
  const id = typeof clientConfigOrId === "string" ? clientConfigOrId : clientConfigOrId?.clientId;
  return BY_CLIENT.get(String(id || "").trim()) || null;
}

export function isDatasheetRagClient(clientConfigOrId) {
  return Boolean(ragProfileForClient(clientConfigOrId));
}

const store = new AsyncLocalStorage();

/** Set the profile for the rest of this request's async chain. */
export function enterRagProfile(profile) {
  if (profile) store.enterWith(profile);
}

/** Run fn with a profile (tests / background jobs). */
export function runWithRagProfile(profile, fn) {
  return store.run(profile || RAG_PROFILES.miller, fn);
}

/** The current request's profile; Advanced Energy outside a datasheet-RAG request. */
export function currentRagProfile() {
  return RAG_PROFILES.miller;
}

/** Env knob with the profile prefix first, then the AE name (shared defaults). */
export function profileEnv(name, fallback, profile = currentRagProfile(), env = process.env) {
  const own = env[`${profile.envPrefix}_${name}`];
  if (own != null && String(own).trim() !== "") return own;
  const ae = env[`AE_${name}`];
  if (ae != null && String(ae).trim() !== "") return ae;
  return fallback;
}
