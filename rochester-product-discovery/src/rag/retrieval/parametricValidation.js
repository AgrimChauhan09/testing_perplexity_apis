/**
 * Parametric requirement checks — PASS / FAIL / UNKNOWN (unknown ≠ pass, unknown ≠ fail).
 */
import {
  inferRatedOutputCurrentMa,
  isAmbiguousFamilyToken,
  normalizePartKey,
  partNumberFailsMinOutputCurrent,
} from "./partRatingInference.js";

function parseOutputCurrentMa(blob = "", part = "", needMa = null) {
  const text = String(blob || "");
  const pk = normalizePartKey(part);
  const mpnRated = inferRatedOutputCurrentMa(part);

  const rangeMatch = text.match(
    /\b(?:output\s*)?current[\s\S]{0,50}?\b0\s*[-–to]+\s*(\d+(?:\.\d+)?)\s*ma\b/i
  );
  if (rangeMatch) {
    const hi = Number(rangeMatch[1]);
    if (Number.isFinite(hi) && hi > 0) {
      return { ratedMa: hi, source: "output_current_range" };
    }
  }

  const prioritized = [];
  for (const line of text.split("\n")) {
    if (!/\b(output|io|iout|current|rated)\b/i.test(line)) continue;
    if (pk.length >= 6 && !line.toUpperCase().includes(pk.slice(0, 5)) && mpnRated != null) {
      // Skip lines clearly about a different sibling (773 vs 775).
      if (/773|774/.test(line) && /^TPS775|^TPS776/.test(pk)) continue;
      if (/775|776/.test(line) && /^TPS773|^TPS774/.test(pk)) continue;
    }
    const ma = [...line.matchAll(/\b(\d+(?:\.\d+)?)\s*ma\b/gi)].map((m) => Number(m[1]));
    const a = [...line.matchAll(/\b(\d+(?:\.\d+)?)\s*a\b/gi)]
      .map((m) => Number(m[1]))
      .filter((n) => n > 0 && n < 50)
      .map((n) => n * 1000);
    prioritized.push(...ma, ...a);
  }

  if (prioritized.length) {
    const ratedMa = Math.max(...prioritized);
    return { ratedMa, source: "spec_line" };
  }

  const fallbackMa = [...text.matchAll(/\b(\d+(?:\.\d+)?)\s*ma\b/gi)].map((m) => Number(m[1]));
  const nums = fallbackMa.filter((n) => Number.isFinite(n) && n > 0);
  if (nums.length) {
    return { ratedMa: Math.max(...nums), source: "text_max" };
  }

  if (mpnRated != null) {
    return { ratedMa: mpnRated, source: "mpn_inference" };
  }
  return { ratedMa: null, source: null };
}

function inputVoltageAllows(blob = "", targetVin = null) {
  if (targetVin == null) return null;
  const text = String(blob || "");
  const ranges = [
    ...text.matchAll(
      /(?:input|vin|supply|v\s*in)[\s\S]{0,40}?(\d+(?:\.\d+)?)\s*(?:v\s*)?[-–to]+\s*(\d+(?:\.\d+)?)\s*v/gi
    ),
    ...text.matchAll(/(\d+(?:\.\d+)?)\s*[-–]\s*(\d+(?:\.\d+)?)\s*v[\s\S]{0,30}(?:input|vin|supply)/gi),
  ];
  for (const m of ranges) {
    const lo = Number(m[1]);
    const hi = Number(m[2]);
    if (Number.isFinite(lo) && Number.isFinite(hi) && targetVin >= lo && targetVin <= hi) {
      return { status: "PASS", lo, hi };
    }
  }
  if (new RegExp(`\\b${String(targetVin).replace(".", "\\.")}\\s*v\\b`, "i").test(text)) {
    return { status: "PASS", note: "literal_vin" };
  }
  return text.length > 120 ? { status: "UNKNOWN" } : { status: "UNKNOWN" };
}

export function validateRequirementsAgainstEvidence(requirements = {}, evidenceText = "", part = "") {
  const rows = [];
  const passes = [];
  const failures = [];
  const unknowns = [];
  const blob = String(evidenceText || "");
  const needMa = requirements.minimum_output_current_ma ?? requirements.minOutputCurrentMa;
  const pk = normalizePartKey(part);
  const cat = requirements.product_category;

  if (requirements.require_ldo || cat === "linear_ldo") {
    if (
      /^(AMC|OPA|ISO|ADS|DAC|HMC|MSP|TMS|STM32|ATT|ATMEGA|BQ25|INA\d|PCM\d|LTC\d|LTM|MAX\d{4}|2177|5962)/i.test(
        pk
      ) &&
      !/\b(ldo|linear regulator|low dropout)\b/i.test(blob)
    ) {
      failures.push(`MPN ${part} is not in a linear-regulator / LDO part class`);
      rows.push({ requirement: "require_ldo", expected: true, status: "FAIL" });
      return { part, match: false, passes, failures, unknowns, rows };
    }
  }

  if (cat === "discrete_mosfet") {
    if (/^(TPS7|TLV7|LM1117|AMS1117|UA78|MIC52|LP59)/i.test(pk)) {
      failures.push(`MPN ${part} is a regulator, not a discrete MOSFET`);
      rows.push({ requirement: "product_category", expected: "discrete_mosfet", status: "FAIL" });
      return { part, match: false, passes, failures, unknowns, rows };
    }
  }

  if (cat === "microcontroller") {
    if (/^(P1010|MPC85|QorIQ|LS10|TPS7|BQ25|BQ20)/i.test(pk)) {
      failures.push(`MPN ${part} is not a microcontroller class device for this selection`);
      rows.push({ requirement: "product_category", expected: "microcontroller", status: "FAIL" });
      return { part, match: false, passes, failures, unknowns, rows };
    }
    if (
      /\b(communications processor|cortex-a5|powerquicc)\b/i.test(blob) &&
      !/\b(cortex-m0|cortex-m3|cortex-m4|stm32|microcontroller)\b/i.test(blob)
    ) {
      failures.push(`Evidence describes a communications processor, not an MCU`);
      rows.push({ requirement: "product_category", expected: "microcontroller", status: "FAIL" });
      return { part, match: false, passes, failures, unknowns, rows };
    }
    if (/^STM32|^MSP430|^ATMEGA|^EFM32|^PIC32|^SAM\d/i.test(pk)) {
      rows.push({ requirement: "product_category", expected: "microcontroller", status: "PASS" });
      passes.push("microcontroller MPN class");
    }
    if (/\b(ultra.?low.?power|stop mode|standby|µa\/mhz|ua\/mhz|326\s*na)\b/i.test(blob)) {
      passes.push("low-power MCU characteristics");
    }
    if (/\b-40\s*°?\s*c\b/i.test(blob) || /\bindustrial\b/i.test(blob)) {
      rows.push({ requirement: "temperature_min_c", expected: -40, status: "PASS" });
      passes.push("Tmin -40°C");
    }
  }

  if (cat === "op_amp") {
    const hasOpAmpEvidence =
      /\b(?:operational amplifier|op[- ]?amp|zero[- ]?drift|auto[- ]?zero|rail[- ]?to[- ]?rail amplifier)\b/i.test(blob) ||
      /^(OPA|AD\d|LM\d|TLC|TLV|LMP|MAX\d|LT\d)/i.test(pk);
    const clearlyNotOpAmp =
      /\b(?:low[- ]?dropout|linear regulator|voltage regulator|pwm controller|battery charger)\b/i.test(blob) ||
      /^(TPS|UC\d{3}|MC145|BQ\d|ADS\d|DAC\d|STM32|MSP|TMS|5962)/i.test(pk);

    if (!hasOpAmpEvidence || clearlyNotOpAmp) {
      failures.push(`MPN ${part} is not supported by operational-amplifier evidence`);
      rows.push({ requirement: "product_category", expected: "op_amp", status: "FAIL" });
      return { part, match: false, passes, failures, unknowns, rows };
    }

    rows.push({ requirement: "product_category", expected: "op_amp", status: "PASS" });
    passes.push("operational-amplifier evidence");
    if (/\b(?:precision|zero[- ]?drift|auto[- ]?zero|low[- ]?offset)\b/i.test(blob)) {
      rows.push({ requirement: "precision_interface", expected: true, status: "PASS" });
      passes.push("precision / low-offset evidence");
    }
  }

  if (isAmbiguousFamilyToken(part) && needMa != null && needMa >= 400) {
    failures.push(`part token "${part}" is an ambiguous family placeholder — need an orderable MPN (e.g. 500 mA vs 250 mA class)`);
    rows.push({ requirement: "orderable_mpn", expected: "specific_sku", status: "FAIL" });
  }

  if (partNumberFailsMinOutputCurrent(part, needMa)) {
    const rated = inferRatedOutputCurrentMa(part);
    failures.push(`MPN ${part} is in the ${rated} mA class, below required ≥${needMa} mA`);
    rows.push({
      requirement: "minimum_output_current_ma",
      expected: needMa,
      candidate: rated,
      status: "FAIL",
      source: "mpn_class",
    });
  }

  const loadV = requirements.load_voltage_v ?? requirements.loadVoltageV;
  const gateV = requirements.gate_drive_v ?? requirements.gateDriveV;
  const minLoadMa = requirements.minimum_load_current_ma ?? requirements.minLoadCurrentMa;
  const logicLevel = requirements.require_logic_level ?? requirements.requireLogicLevel;

  if (cat === "discrete_mosfet" || loadV != null || gateV != null || minLoadMa != null) {
    if (loadV != null) {
      const vdsHi = [...blob.matchAll(/\bv\s*\(\s*ds\s*\)\s*[=:]\s*(\d+(?:\.\d+)?)\s*v/gi)].map(
        (m) => Number(m[1])
      );
      const anyV = [...blob.matchAll(/\b(\d+(?:\.\d+)?)\s*v\b/gi)].map((m) => Number(m[1]));
      const maxV = Math.max(...vdsHi, ...anyV.filter((n) => n >= loadV && n <= 200), -Infinity);
      let status = "UNKNOWN";
      if (Number.isFinite(maxV) && maxV >= loadV) status = "PASS";
      else if (/\bv\s*\(\s*ds\s*\)/i.test(blob) && maxV > 0 && maxV < loadV) status = "FAIL";
      rows.push({ requirement: "load_voltage_v", expected: loadV, candidate: Number.isFinite(maxV) ? maxV : null, status });
      if (status === "PASS") passes.push(`Vds supports ${loadV} V load rail`);
      else if (status === "FAIL") failures.push(`Vds rating below ${loadV} V load requirement`);
      else unknowns.push(`${loadV} V load / Vds not verified in excerpt`);
    }

    if (minLoadMa != null) {
      const idMa = [...blob.matchAll(/\b(\d+(?:\.\d+)?)\s*a\b/gi)]
        .map((m) => Math.round(Number(m[1]) * 1000))
        .filter((n) => n > 0 && n < 500_000);
      const idMa2 = [...blob.matchAll(/\b(\d+(?:\.\d+)?)\s*ma\b/gi)].map((m) => Number(m[1]));
      const maxId = Math.max(...idMa, ...idMa2, -Infinity);
      let status = "UNKNOWN";
      if (Number.isFinite(maxId) && maxId >= minLoadMa) status = "PASS";
      else if (Number.isFinite(maxId) && maxId < minLoadMa) status = "FAIL";
      rows.push({
        requirement: "minimum_load_current_ma",
        expected: minLoadMa,
        candidate: Number.isFinite(maxId) ? maxId : null,
        status,
      });
      if (status === "PASS") passes.push(`Id ≥ ${minLoadMa} mA`);
      else if (status === "FAIL") failures.push(`drain current ~${maxId} mA < ${minLoadMa} mA`);
      else unknowns.push(`load current ≥ ${minLoadMa} mA not verified`);
    }

    if (logicLevel || gateV != null) {
      const logicOk =
        /\blogic[- ]?level\b/i.test(blob) ||
        /\bv\s*\(\s*gs\s*\(\s*th\s*\)\s*\)[\s\S]{0,20}(\d+(?:\.\d+)?)\s*v/i.test(blob);
      const status = logicOk ? "PASS" : blob.length > 80 ? "UNKNOWN" : "UNKNOWN";
      rows.push({
        requirement: "gate_drive_v",
        expected: gateV ?? "logic_level",
        status,
      });
      if (status === "PASS") passes.push(gateV != null ? `${gateV} V gate / logic-level` : "logic-level gate");
      else unknowns.push("logic-level / gate drive not verified in excerpt");
    }
  }

  if (cat === "discrete_mosfet") {
    const match =
      failures.length === 0 && unknowns.length === 0 && passes.length > 0;
    return { part, match, passes, failures, unknowns, rows };
  }

  if (requirements.require_ldo) {
    const isLdo =
      /\b(ldo|low[- ]?dropout|linear regulator)\b/i.test(blob) ||
      /\blinear\b/i.test(blob);
    const status = isLdo ? "PASS" : blob.length > 80 ? "UNKNOWN" : "UNKNOWN";
    rows.push({ requirement: "require_ldo", expected: true, status });
    if (status === "PASS") passes.push("linear/LDO");
    else unknowns.push("LDO/linear topology not verified in excerpt");
  }

  const outV = requirements.output_voltage ?? requirements.outputVoltageV;
  if (outV != null) {
    const fixed = new RegExp(`\\b${String(outV).replace(".", "\\.")}\\s*v\\b`, "i");
    const alt = new RegExp(`\\b${String(outV).replace(/\.0$/, "")}\\s*v\\b`, "i");
    const status = fixed.test(blob) || alt.test(blob) ? "PASS" : blob.length > 80 ? "UNKNOWN" : "UNKNOWN";
    rows.push({ requirement: "output_voltage", expected: outV, status });
    if (status === "PASS") passes.push(`Vout ${outV} V`);
    else unknowns.push(`output voltage ${outV} V not verified in excerpt`);
  }

  if (needMa != null && !rows.some((r) => r.requirement === "minimum_output_current_ma" && r.status === "FAIL")) {
    const parsed = parseOutputCurrentMa(blob, part, needMa);
    const maxMa = parsed.ratedMa;
    let status = "UNKNOWN";
    if (maxMa != null && maxMa >= needMa) {
      if (parsed.source === "text_max" && inferRatedOutputCurrentMa(part) === 250) {
        status = "FAIL";
      } else {
        status = "PASS";
      }
    } else if (maxMa != null && maxMa < needMa) status = "FAIL";
    else if (partNumberFailsMinOutputCurrent(part, needMa)) status = "FAIL";

    rows.push({
      requirement: "minimum_output_current_ma",
      expected: needMa,
      candidate: maxMa,
      status,
      source: parsed.source,
    });
    if (status === "PASS") passes.push(`Iout ≥ ${needMa} mA (rated to ${maxMa} mA)`);
    else if (status === "FAIL") failures.push(`output current rating ~${maxMa ?? inferRatedOutputCurrentMa(part)} mA < ${needMa} mA`);
    else unknowns.push(`output current ≥ ${needMa} mA not verified`);
  }

  const vin = requirements.input_voltage_v ?? requirements.inputVoltageV;
  if (vin != null) {
    const vinCheck = inputVoltageAllows(blob, vin);
    const status = vinCheck?.status || "UNKNOWN";
    rows.push({
      requirement: "input_voltage_v",
      expected: vin,
      range: vinCheck?.lo != null ? `${vinCheck.lo}-${vinCheck.hi} V` : null,
      status,
    });
    if (status === "PASS") passes.push(`Vin supports ${vin} V input`);
    else unknowns.push(`input operating range for ${vin} V supply not verified`);
  }

  if (requirements.temperature_min_c != null || requirements.tempMinC != null) {
    const tMin = requirements.temperature_min_c ?? requirements.tempMinC;
    const re = new RegExp(`[−-]?\\s*${Math.abs(tMin)}\\s*°?\\s*c`, "i");
    const status = re.test(blob) ? "PASS" : "UNKNOWN";
    rows.push({ requirement: "temperature_min_c", expected: tMin, status });
    if (status === "PASS") passes.push(`Tmin ${tMin}°C`);
    else unknowns.push(`operating temperature min ${tMin}°C not verified`);
  }

  const minFlashKb = requirements.flash_kb ?? requirements.minFlashKb;
  if (cat === "microcontroller" && minFlashKb != null) {
    const flashNums = [
      ...blob.matchAll(/\b(\d+)\s*k(?:bytes?|b)\s*(?:of\s+)?flash\b/gi),
      ...blob.matchAll(/\bflash[\s\S]{0,40}?(\d+)\s*k(?:bytes?|b)\b/gi),
    ]
      .map((m) => Number(m[1]))
      .filter((n) => Number.isFinite(n) && n > 0);
    const maxFlash = flashNums.length ? Math.max(...flashNums) : null;
    let status = "UNKNOWN";
    if (maxFlash != null && maxFlash >= minFlashKb) status = "PASS";
    else if (maxFlash != null && maxFlash < minFlashKb) status = "FAIL";
    rows.push({
      requirement: "flash_kb",
      expected: minFlashKb,
      candidate: maxFlash,
      status,
    });
    if (status === "PASS") passes.push(`Flash ≥ ${minFlashKb} KB (rated ${maxFlash} KB in excerpt)`);
    else if (status === "FAIL") failures.push(`Flash ~${maxFlash} KB below required ≥${minFlashKb} KB`);
    else unknowns.push(`program flash ≥ ${minFlashKb} KB not verified in excerpt`);
  }

  if (cat === "microcontroller") {
    const match = failures.length === 0 && unknowns.length === 0 && passes.length > 0;
    return { part, match, passes, failures, unknowns, rows };
  }

  const match = failures.length === 0 && unknowns.length === 0 && passes.length > 0;
  return { part, match, passes, failures, unknowns, rows };
}

/** verified | partial | rejected | unknown */
export function qualificationTier(validation = {}) {
  if (validation.failures?.length) return "rejected";
  if (validation.match) return "verified";
  const passes = validation.passes || [];
  const unknowns = validation.unknowns || [];
  const hasVout = passes.some((p) => /^Vout/i.test(p));
  const hasIout = passes.some((p) => /^Iout/i.test(p));
  const hasLinear = passes.some((p) => /linear|LDO/i.test(p));
  const hasVds = passes.some((p) => /Vds/i.test(p));
  const hasGate = passes.some((p) => /gate|logic-level/i.test(p));
  if (!validation.failures?.length && hasVout && hasIout && (hasLinear || unknowns.length <= 1)) {
    return "verified";
  }
  if (!validation.failures?.length && hasVds && hasGate && unknowns.length <= 1) {
    return "verified";
  }
  const hasFlash = passes.some((p) => /^Flash/i.test(p));
  const hasTemp = passes.some((p) => /^Tmin/i.test(p));
  if (!validation.failures?.length && hasFlash && hasTemp) {
    return "verified";
  }
  if (!validation.failures?.length && hasFlash && unknowns.length <= 1) {
    return "verified";
  }
  const hasMcuClass = passes.some((p) => /microcontroller MPN/i.test(p));
  const hasLowPower = passes.some((p) => /low-power MCU/i.test(p));
  if (!validation.failures?.length && hasMcuClass && (hasLowPower || hasFlash) && unknowns.length <= 2) {
    return "verified";
  }
  if (!validation.failures?.length && hasMcuClass && hasLowPower && unknowns.length <= 1) {
    return "verified";
  }
  if (passes.length && unknowns.length) return "partial";
  if (passes.length) return "partial";
  return "unknown";
}

export function formatValidationForSnippet(validation = {}) {
  const tier = qualificationTier(validation);
  const rowTxt = (validation.rows || [])
    .map((r) => `${r.requirement}: ${r.status}${r.candidate != null ? ` (~${r.candidate})` : ""}`)
    .join("; ");
  return `[Parametric validation: ${tier.toUpperCase()} — ${rowTxt}]`;
}
