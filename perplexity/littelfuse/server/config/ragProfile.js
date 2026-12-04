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

  // Littelfuse: existing client id litt_0259c6c4 (aliases littelfuse / littlefuse),
  // 7,171 datasheets in Milvus littelfuse_datasheets_chunks (AE cluster).
  littelfuse: {
    id: "littelfuse",
    clientId: "litt_0259c6c4",
    brand: "Littelfuse",
    shortBrand: "Littelfuse",
    domain: "littelfuse.com",
    siteUrl: "https://www.littelfuse.com/",
    milvusTarget: "littelfuse",
    mappingPath: mapping("../../datasheets/littelfuse_datasheet_mapping.json"),
    productPageLabel: "product page",
    productScope:
      "circuit protection and power semiconductors: fuses and fuse holders, PTC resettable fuses, TVS diodes and diode arrays, SIDACtor and gas discharge tubes, varistors, MOSFETs, IGBTs, SiC devices, thyristors, rectifier and fast-recovery diodes, power modules, protection and gate-driver ICs, solid-state relays, reed and Hall-effect sensors, temperature sensors and C&K switches",
    exampleModels: "**IXFH230N10T** or **SMCJ**",
    exampleModelsLong: "**IXFH230N10T**, **SMCJ** or **3425L**",
    exampleQuestions: '*"RDS(on) of IXFH230N10T"* or *"Hold and trip current of 3425L200/60"*',
    envPrefix: "LITTELFUSE",
    logTag: "Littelfuse",
  },
};

const BY_CLIENT = new Map(Object.values(RAG_PROFILES).map((p) => [p.clientId, p]));

/** Profile for a client config / client id, or null when the client has no datasheet RAG. */
export function ragProfileForClient(clientConfigOrId) {
  const id = typeof clientConfigOrId === "string" ? clientConfigOrId : clientConfigOrId?.clientId;
  return BY_CLIENT.get(String(id || "").trim()) || null;
}

const store = new AsyncLocalStorage();

/** Set the profile for the rest of this request's async chain. */
export function enterRagProfile(profile) {
  if (profile) store.enterWith(profile);
}

/** The current request's profile; Advanced Energy outside a datasheet-RAG request. */
export function currentRagProfile() {
  return RAG_PROFILES.littelfuse;
}

/** Env knob with the profile prefix first, then the AE name (shared defaults). */
export function profileEnv(name, fallback, profile = currentRagProfile(), env = process.env) {
  const own = env[`${profile.envPrefix}_${name}`];
  if (own != null && String(own).trim() !== "") return own;
  const ae = env[`AE_${name}`];
  if (ae != null && String(ae).trim() !== "") return ae;
  return fallback;
}
