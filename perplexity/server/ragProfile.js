/**
 * Datasheet-RAG clients: one profile per manufacturer whose datasheets are
 * indexed in Milvus by rochester-product-discovery (v2 pipeline). The AE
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
import fs from "node:fs";

// Crawler output (datasheets_* folders) is gitignored and not in the Docker
// image, so a copy of each mapping is bundled in server/rag_mappings/.
// Local crawler output wins when present (fresh re-crawl); deploys use the copy.
// Refresh the copy after a re-crawl: cp <crawler mapping> server/rag_mappings/
const mapping = (rel) => {
  const crawled = new URL(rel, import.meta.url);
  if (fs.existsSync(crawled)) return crawled;
  return new URL(`./rag_mappings/${rel.split("/").pop()}`, import.meta.url);
};

export const RAG_PROFILES = {
  ae: {
    id: "ae",
    clientId: "advanced-energy",
    brand: "Advanced Energy",
    shortBrand: "AE",
    domain: "advancedenergy.com",
    siteUrl: "https://www.advancedenergy.com/en-us/products/",
    milvusTarget: "ae",
    mappingPath: mapping("../datasheets_AE/ae_datasheet_mapping.json"),
    productPageLabel: "series product page",
    productScope: "power supplies, high-voltage modules, RF power and thermal instruments",
    exampleModels: "**LCM300** or **CSV2000BP-3**",
    exampleModelsLong: "**CSV2000BP-3**, **LCM300** or **MINT1275**",
    exampleQuestions: '*"Output voltage of CSV2000BP-3"* or *"MINT1275 isolation rating"*',
    envPrefix: "AE",
    logTag: "AE",
  },
  miller: {
    id: "miller",
    clientId: "miller-mmic",
    brand: "Miller MMIC",
    shortBrand: "Miller MMIC",
    domain: "millermmic.com",
    siteUrl: "https://millermmic.com/",
    milvusTarget: "miller",
    mappingPath: mapping("../datasheets_miller/miller_datasheet_mapping.json"),
    productPageLabel: "product page",
    productScope:
      "RF / microwave MMICs: low-noise, driver, power, gain-block and distributed amplifiers, switches, digital attenuators and phase shifters, mixers, dividers, couplers, equalizers, filters, limiters, frequency multipliers / dividers, VCOs and true-time-delay devices",
    exampleModels: "**MML011** or **MM3014**",
    exampleModelsLong: "**MML011**, **MM3014** or **MMP145**",
    exampleQuestions: '*"Noise figure of MML011"* or *"MM3014 P1dB and gain"*',
    envPrefix: "MILLER",
    logTag: "Miller",
  },
  sei: {
    id: "sei",
    clientId: "sei-electronics",
    brand: "Stackpole Electronics",
    shortBrand: "Stackpole",
    domain: "seielect.com",
    siteUrl: "https://www.seielect.com/",
    milvusTarget: "sei",
    mappingPath: mapping("../sei_stackpole/sei_datasheet_mapping.json"),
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
    mappingPath: mapping("../datasheets_littlefuse/littelfuse_datasheet_mapping.json"),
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
  return store.run(profile || RAG_PROFILES.ae, fn);
}

/** The current request's profile; Advanced Energy outside a datasheet-RAG request. */
export function currentRagProfile() {
  return store.getStore() || RAG_PROFILES.ae;
}

/** Env knob with the profile prefix first, then the AE name (shared defaults). */
export function profileEnv(name, fallback, profile = currentRagProfile(), env = process.env) {
  const own = env[`${profile.envPrefix}_${name}`];
  if (own != null && String(own).trim() !== "") return own;
  const ae = env[`AE_${name}`];
  if (ae != null && String(ae).trim() !== "") return ae;
  return fallback;
}
