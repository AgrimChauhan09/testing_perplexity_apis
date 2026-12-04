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

  sei: {
    id: "sei",
    clientId: "sei-electronics",
    brand: "Stackpole Electronics",
    shortBrand: "Stackpole",
    domain: "seielect.com",
    siteUrl: "https://www.seielect.com/",
    milvusTarget: "sei",
    mappingPath: mapping("../../datasheets/sei_datasheet_mapping.json"),
    productPageLabel: "series page",
    productScope:
      "passive components: thick-film, thin-film, metal-film, metal-foil, carbon-film, wirewound, current-sense, high-voltage, pulse / anti-surge, fusible and high-power resistors, jumpers, varistors and multilayer ceramic capacitors",
    exampleModels: "**RMCF0603** or **CSR1206**",
    exampleModelsLong: "**RMCF0603**, **CSR1206** or **RNCP0805**",
    exampleQuestions: '*"TCR and resistance range of RMCF0402"* or *"CSR2512 power rating"*',
    // Part page on the website (description, specifications & documents, stock, MOQ):
    // seielect.com/?stockcheck=CSR2010FKR250. Only orderable part numbers resolve.
    partPageUrl: (part) => `https://www.seielect.com/?stockcheck=${encodeURIComponent(part)}`,
    partPageLabel: (part) => `${part} on seielect.com — specifications, documents & stock`,
    // Printed in the specification-sheet footers (verified 2026-11-25; most recent address).
    companyFacts: {
      fields: {
        Company: "Stackpole Electronics, Inc.",
        Address: "3110 Edwards Mill Road, Suite 207, Raleigh, North Carolina 27612",
        Phone: "(888) 734-7347",
        "E-mail": "marketing@seielect.com",
        Website: "www.seielect.com",
      },
      note: "from the footers of Stackpole specification sheets",
    },
    catalogueScopeNote:
      "The indexed Stackpole documents are 134 specification sheets for resistors, varistors and multilayer ceramic capacitors. Inductors and ferrite beads (e.g. FB, MPC) are not included.",
    unknownSeriesGuard: true,
    envPrefix: "SEI",
    logTag: "SEI",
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
  return store.run(profile || RAG_PROFILES.sei, fn);
}

/** The current request's profile; Advanced Energy outside a datasheet-RAG request. */
export function currentRagProfile() {
  return RAG_PROFILES.sei;
}

/** Env knob with the profile prefix first, then the AE name (shared defaults). */
export function profileEnv(name, fallback, profile = currentRagProfile(), env = process.env) {
  const own = env[`${profile.envPrefix}_${name}`];
  if (own != null && String(own).trim() !== "") return own;
  const ae = env[`AE_${name}`];
  if (ae != null && String(ae).trim() !== "") return ae;
  return fallback;
}
