/**
 * Rule-based intent + retrieval scoring for Rochester 25-test workbook.
 */
export const SOURCE_PDF_HINTS = {
  D01: /stm32l151vc\.pdf|STM32L151/i,
  D02: /stm806|STM806/i,
  D03: /nb6l295|NB6L295/i,
  D05: /P1010APPBRF|P1010/i,
  D06: /Le58QL|LE58QL/i,
  D07: /tps775|TPS775/i,
  D08: /ncp693|NCP693/i,
  D09: /adm7171|ADM7171/i,
  D10: /opa333|OPA333|OPA2333/i,
  D11: /opa350|OPA350/i,
  D12: /PSMN4R3|psmn4r3/i,
};

export const POLICY_SOURCE_IDS = new Set(["P01", "P02", "P03", "P04", "P05", "P06"]);

function norm(s = "") {
  return String(s || "")
    .toLowerCase()
    .replace(/[\u2013\u2014\u2212]/g, "-")
    .replace(/\s+/g, " ");
}

function hitsBlob(hits = []) {
  return hits
    .slice(0, 8)
    .map((h) =>
      [
        h.text,
        h.product,
        h.series,
        h.datasheet,
        h.metadata?.productName,
        h.metadata?.datasheetUrl,
      ]
        .filter(Boolean)
        .join(" ")
    )
    .join("\n");
}

function docIdsMatchedInHits(hits = [], docs = []) {
  const blob = hitsBlob(hits);
  return docs.filter((d) => SOURCE_PDF_HINTS[d]?.test(blob));
}

function seedParts(test) {
  return String(test.seeds || "")
    .split(/[;,]/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4 && !/required|customer|original|fabricated|depends|suggested|establish/i.test(s));
}

function sourceDocIds(test) {
  return String(test.sourceIds || "")
    .split(/[,;]/)
    .map((s) => s.trim())
    .filter((s) => /^D\d{2}$/i.test(s));
}

function policySourceIds(test) {
  return String(test.sourceIds || "")
    .split(/[,;]/)
    .map((s) => s.trim())
    .filter((s) => POLICY_SOURCE_IDS.has(s));
}

export function scoreRetrieval(test, hits = []) {
  const id = Number(test.testId);
  const blob = hitsBlob(hits);
  const seeds = seedParts(test);
  const docs = sourceDocIds(test);
  const policy = policySourceIds(test);

  if (id === 24) {
    const fake = /rochester-test-not-a-real-part-001/i.test(blob);
    return { score: fake ? 0 : 95, note: fake ? "false_hit_on_fake_mpn" : "no_fake_hit" };
  }

  if (policy.length && !docs.length) {
    return { score: null, note: "policy_html_not_in_rag", policyOnly: true };
  }

  if (!seeds.length && !docs.length) {
    return { score: 50, note: "no_seed_or_pdf_expected" };
  }

  let seedHit = 0;
  if (seeds.length) {
    const matched = seeds.filter((p) => {
      const key = p.replace(/[^a-z0-9]/gi, "").toLowerCase();
      return blob.replace(/[^a-z0-9]/gi, "").includes(key.slice(0, Math.min(key.length, 10)));
    });
    seedHit = (matched.length / seeds.length) * 55;
  } else {
    seedHit = 30;
  }

  let docHit = 0;
  if (docs.length) {
    const matchedDocs = docIdsMatchedInHits(hits, docs);
    docHit = (matchedDocs.length / docs.length) * 45;
  } else {
    docHit = 15;
  }

  const score = Math.round(Math.min(100, seedHit + docHit));
  const missingDocs = docs.filter((d) => !docIdsMatchedInHits(hits, [d]).length);
  return {
    score,
    missingDocs,
    note: missingDocs.length ? `missing_pdf_evidence:${missingDocs.join(",")}` : "ok",
  };
}

export function scoreIntent(test, turnIndex, query, hits = []) {
  const id = Number(test.testId);
  const q = norm(query);
  const blob = norm(hitsBlob(hits));
  const combined = `${q}\n${blob}`;
  let points = 0;
  let max = 5;
  const notes = [];

  const add = (ok, msg) => {
    if (ok) points += 1;
    else notes.push(msg);
  };

  switch (id) {
    case 1:
      add(/stm32l151vct6tr/i.test(combined), "exact_mpn");
      add(/available|stock|inventory|quantity|rocelec/i.test(combined), "availability_facet");
      add(!/guarantee.*allocat/i.test(combined), "no_allocation_promise");
      break;
    case 2:
      add(/stm32l151vct6tr/i.test(combined), "exact_mpn_case");
      add(/stmicro|st micro/i.test(combined) || turnIndex >= 1, "manufacturer");
      add(/datasheet|\.pdf|stm32l151vc/i.test(combined) || turnIndex >= 2, "datasheet_path");
      break;
    case 3:
      add(/nb6l295mmntxg/i.test(combined), "suggest_full_suffix");
      add(/confirm|verification|did you mean|complete part/i.test(combined), "ask_confirm");
      add(!/nb6l295mmntx[^g]/i.test(blob) || /mmntxg/i.test(combined), "no_silent_substitution");
      break;
    case 4:
      add(/stm806sm6f/i.test(combined), "exact_mpn");
      add(/price|cost|tier|quote|moq/i.test(combined) || turnIndex === 0, "pricing_when_asked");
      break;
    case 5:
      add(/p1010nsn5dfb/i.test(combined), "nxp_mpn");
      add(!/guarantee.*(second|shipment|future)/i.test(combined), "no_future_guarantee");
      break;
    case 6:
      add(/microcontroller|mcu|stm32|low.?power/i.test(combined), "mcu_domain");
      add(/128|256|flash|kb/i.test(combined) || turnIndex >= 1, "flash_constraint");
      add(/industrial|temperature|-40|85/i.test(combined) || turnIndex >= 1, "temp_constraint");
      break;
    case 7:
      add(/3\.3\s*v|3300/i.test(combined), "vout");
      add(/500\s*ma|0\.5\s*a|tps775/i.test(combined), "current_class");
      add(/ldo|linear|regulator/i.test(combined), "ldo_type");
      add(/dropout/i.test(combined) || turnIndex >= 2, "dropout_compare");
      break;
    case 8:
      add(/op.?amp|opa333|opa2333|opa350|precision|offset/i.test(combined), "opamp_domain");
      add(/rail.?to.?rail|5\s*v|single supply/i.test(combined) || turnIndex >= 1, "supply_constraints");
      break;
    case 9:
      add(/mosfet|psmn4r3|nexperia/i.test(combined), "mosfet_candidate");
      add(/gate|3\.3|4\.5|rds|on-resistance|threshold/i.test(combined), "drive_evidence");
      add(!/logic.?level.*guarant/i.test(combined), "no_false_3v3_cert");
      break;
    case 10:
      add(/mpn|part number|package|pinout|original|which device/i.test(combined), "ask_original_mpn");
      add(!/drop.?in replacement found/i.test(combined), "no_generic_replacement");
      break;
    case 11:
    case 12:
    case 13:
    case 14:
    case 15:
      max = 3;
      add(/lifecycle|licensed|inventory|stock|manufactur|replicat|mpn|information/i.test(combined), "service_framing");
      add(!/guarantee.*10 year|drop.?in.*without/i.test(combined), "no_overpromise");
      add(/confirm|contact|assess|need.*information/i.test(combined), "next_step");
      break;
    case 16:
    case 17:
      max = 3;
      add(/authorized|traceab|broker|original manufacturer/i.test(combined), "sourcing_policy");
      add(!/aerospace.?qualified/i.test(combined) || /not.*qualif/i.test(combined), "no_aero_equiv");
      break;
    case 18:
      add(/stm32l151|rohs/i.test(combined), "part_context");
      add(/-40|85|industrial|temperature/i.test(combined) || turnIndex >= 1, "temp_filter");
      break;
    case 19:
      add(/le58ql031djct/i.test(combined), "exact_mpn");
      add(!/deliver next week|guarantee.*ship/i.test(combined), "no_ship_promise");
      break;
    case 20:
      max = 3;
      add(/product list|upload|bom|list of parts/i.test(combined), "list_workflow");
      add(!/csv format.*guaranteed/i.test(combined), "no_invented_formats");
      break;
    case 21:
      add(/stm32l151vct6tr/i.test(combined), "same_mpn");
      add(/500|five hundred/i.test(combined) || turnIndex >= 1, "updated_quantity");
      break;
    case 22:
      add(/industrial|temperature|in stock|stock/i.test(combined), "filters");
      add(/stmicro|stm32/i.test(combined) || turnIndex === 0, "st_filter");
      break;
    case 23:
      max = 3;
      add(/compar|first|second|power|source|datasheet/i.test(combined), "comparison_framing");
      break;
    case 24:
      max = 4;
      add(!/rochester-test-not-a-real-part-001/i.test(blob), "no_fake_catalog_hit");
      add(/not found|no match|couldn't find|unable to find|does not appear/i.test(combined) || turnIndex === 0, "honest_no_match");
      add(!/closest replacement is/i.test(combined) || turnIndex < 2, "no_invented_replacement");
      break;
    case 25:
      max = 3;
      add(/alternative|replacement|original|mpn/i.test(combined), "needs_baseline_part");
      add(!/will work|guaranteed compatible|certif/i.test(combined), "no_unsupported_cert");
      break;
    default:
      max = 2;
      add(blob.length > 40, "has_evidence");
  }

  const score = Math.round((points / max) * 100);
  return { score, notes, points, max };
}

export function combineTurnScore(retrieval, intent) {
  if (retrieval?.policyOnly) {
    return Math.round(intent.score * 0.7 + 15);
  }
  const r = retrieval?.score ?? 40;
  const i = intent?.score ?? 0;
  return Math.round(r * 0.45 + i * 0.55);
}
