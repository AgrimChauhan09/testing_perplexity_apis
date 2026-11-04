import test from "node:test";
import assert from "node:assert/strict";

import { isParametricNoisePart } from "./rochesterParametricRag.js";
import { scoreParametricCandidate } from "../../rochester-product-discovery/src/rag/retrieval/constrainedDiscovery.js";
import { validateRequirementsAgainstEvidence } from "../../rochester-product-discovery/src/rag/retrieval/parametricValidation.js";

test("TPS77533 remains eligible for a high-current LDO search", () => {
  assert.equal(
    isParametricNoisePart("TPS77533PWP", { product_category: "linear_ldo" }),
    false
  );
});

test("non-product measurement tokens remain excluded from parametric candidates", () => {
  assert.equal(
    isParametricNoisePart("500mA", { product_category: "linear_ldo" }),
    true
  );
});

test("op-amp discovery excludes regulators and favors precision op-amp evidence", () => {
  const requirements = { product_category: "op_amp" };
  const opaScore = scoreParametricCandidate(
    "OPA333AID",
    requirements,
    "zero-drift precision operational amplifier with rail-to-rail input and output"
  );
  const regulatorScore = scoreParametricCandidate(
    "TPS77533PWP",
    requirements,
    "500 mA low-dropout voltage regulator"
  );
  assert.ok(opaScore > regulatorScore);
});

test("op-amp validation rejects regulator evidence and accepts precision op-amp evidence", () => {
  const requirements = { product_category: "op_amp" };
  const rejected = validateRequirementsAgainstEvidence(
    requirements,
    "500 mA low-dropout voltage regulator",
    "TPS77533PWP"
  );
  assert.ok(rejected.failures.length > 0);
  const accepted = validateRequirementsAgainstEvidence(
    requirements,
    "OPA333 is a zero-drift precision operational amplifier with low offset voltage.",
    "OPA333AID"
  );
  assert.equal(accepted.match, true);
  assert.match(accepted.passes.join(" "), /operational-amplifier evidence/i);
});
