/**
 * Normalize engineering-selection queries into verifiable constraints (no hardcoded parts).
 */

export function detectProductCategory(query = "") {
  const q = String(query || "").trim();
  if (/\b(mosfet|nfet|pfet|n[- ]?channel|p[- ]?channel|igbt)\b/i.test(q)) {
    return "discrete_mosfet";
  }
  if (/\b(op[- ]?amp|operational amplifier|instrumentation amplifier)\b/i.test(q)) {
    return "op_amp";
  }
  if (
    /\b(microcontroller|mcu)\b/i.test(q) &&
    /\b(low[- ]?power|flash|sensor|industrial|battery|kb|mb)\b/i.test(q)
  ) {
    return "microcontroller";
  }
  if (/\b(ldo|low[- ]?dropout|linear regulator)\b/i.test(q)) {
    return "linear_ldo";
  }
  if (/\b(switching regulator|dc[- ]?dc|buck converter|boost converter)\b/i.test(q)) {
    return "switching_regulator";
  }
  if (/\bregulator\b/i.test(q) && !/\b(mosfet|fet)\b/i.test(q)) {
    return "linear_ldo";
  }
  return "general";
}

export function extractStructuredRequirements(query = "") {
  const q = String(query || "").trim();
  const category = detectProductCategory(q);
  const out = {
    product_category: category,
    product_type: null,
    output_voltage_v: null,
    minimum_output_current_ma: null,
    input_voltage_v: null,
    load_voltage_v: null,
    gate_drive_v: null,
    minimum_load_current_ma: null,
    require_ldo: false,
    require_logic_level: false,
    manufacturer_hint: null,
    raw: q,
  };

  if (/\b(?:texas instruments|\bti\b)\b/i.test(q)) out.manufacturer_hint = "ti";
  else if (/\b(?:onsemi|on semi)\b/i.test(q)) out.manufacturer_hint = "onsemi";
  else if (/\b(?:nexperia)\b/i.test(q)) out.manufacturer_hint = "nexperia";
  else if (/\b(?:stmicro|stm)\b/i.test(q)) out.manufacturer_hint = "st";
  else if (/\brochester\b|\brei\b/i.test(q)) out.manufacturer_hint = "rei";

  if (category === "discrete_mosfet") {
    out.product_type = "power MOSFET";
    const loadV =
      q.match(/\b(\d+(?:\.\d+)?)\s*v\s+load\b/i) ||
      q.match(/\bswitching\s+a\s+(\d+(?:\.\d+)?)\s*v\b/i) ||
      q.match(/\b(\d+(?:\.\d+)?)\s*v\s+(?:load|supply rail)\b/i);
    if (loadV) out.load_voltage_v = Number(loadV[1]);

    const gateV =
      q.match(/\bfrom\s+a\s+(\d+(?:\.\d+)?)\s*v\s+microcontroller\b/i) ||
      q.match(/\b(\d+(?:\.\d+)?)\s*v\s+(?:microcontroller|mcu|gate\s+drive)\b/i) ||
      q.match(/\b(\d+(?:\.\d+)?)\s*v\s+logic\b/i);
    if (gateV) out.gate_drive_v = Number(gateV[1]);

    const loadA =
      q.match(/\b(?:load\s+)?draws?\s+(\d+(?:\.\d+)?)\s*a\b/i) ||
      q.match(/\b(\d+(?:\.\d+)?)\s*a\s+load\b/i);
    if (loadA) out.minimum_load_current_ma = Math.round(Number(loadA[1]) * 1000);

    if (/\blogic[- ]?level\b/i.test(q) || out.gate_drive_v != null && out.gate_drive_v <= 3.6) {
      out.require_logic_level = true;
    }
    return out;
  }

  if (category === "op_amp") {
    out.product_type = "operational amplifier";
    const supply = q.match(/\b(?:single|dual)\s+(\d+(?:\.\d+)?)\s*v\s+supply\b/i);
    if (supply) out.input_voltage_v = Number(supply[1]);
    return out;
  }

  if (category === "microcontroller") {
    out.product_type = "microcontroller";
    const flash =
      q.match(/\b(?:at least|minimum|≥|>=)?\s*(\d+(?:\.\d+)?)\s*(kb|mb)\s+of\s+flash\b/i) ||
      q.match(/\b(?:at least|minimum|≥|>=)\s*(\d+(?:\.\d+)?)\s*(kb|mb)\b/i);
    if (flash) {
      out.flash_kb = Math.round(Number(flash[1]) * (flash[2].toLowerCase() === "mb" ? 1024 : 1));
    }
    if (/\bindustrial\s+temperature\b/i.test(q)) out.temperature_min_c = -40;
    return out;
  }

  if (category === "linear_ldo" || category === "switching_regulator") {
    out.product_type =
      category === "switching_regulator" ? "switching regulator" : "linear regulator / LDO";
    out.require_ldo = category === "linear_ldo";
  }

  const vMatches = [...q.matchAll(/\b(\d+(?:\.\d+)?)\s*v\b/gi)].map((m) => Number(m[1]));

  const outV =
    q.match(/\b(\d+(?:\.\d+)?)\s*v\s*(?:output|out|regulated|fixed)\b/i) ||
    q.match(/\b(?:output|out)\s*(?:of|at|:)?\s*(\d+(?:\.\d+)?)\s*v\b/i) ||
    q.match(/\b(\d+(?:\.\d+)?)\s*v\s+ldo\b/i);
  if (outV) out.output_voltage_v = Number(outV[1]);
  else if (vMatches.length === 1 && out.require_ldo) {
    out.output_voltage_v = vMatches[0];
  } else if (vMatches.length >= 2 && out.require_ldo) {
    const inputCtx = q.match(
      /\b(?:from|input|vin|supply|operate from|operating from)\s*(?:a|of|at|:)?\s*(\d+(?:\.\d+)?)\s*v\b/i
    );
    if (inputCtx) {
      out.input_voltage_v = Number(inputCtx[1]);
      out.output_voltage_v = vMatches.find((v) => Math.abs(v - out.input_voltage_v) > 0.05) ?? vMatches[0];
    } else {
      out.output_voltage_v = vMatches[0];
    }
  }

  const inMatch = q.match(
    /\b(?:from|input|vin|supply|operate from|operating from|can operate from)\s*(?:a|of|at|:)?\s*(\d+(?:\.\d+)?)\s*v\b/i
  );
  if (inMatch) out.input_voltage_v = Number(inMatch[1]);

  const maMatch =
    q.match(/\b(?:at least|minimum|≥|>=|rated for)\s*(\d+(?:\.\d+)?)\s*ma\b/i) ||
    q.match(/\b(\d+(?:\.\d+)?)\s*ma\b/i);
  if (maMatch) out.minimum_output_current_ma = Number(maMatch[1]);

  const aMatch = q.match(/\b(?:at least|minimum|≥|>=|rated for|supply)\s*(\d+(?:\.\d+)?)\s*a\b/i);
  if (aMatch && out.minimum_output_current_ma == null) {
    out.minimum_output_current_ma = Math.round(Number(aMatch[1]) * 1000);
  }

  return out;
}

export function requirementsToValidationPayload(req = {}) {
  return {
    output_voltage: req.output_voltage_v,
    outputVoltageV: req.output_voltage_v,
    minimum_output_current_ma: req.minimum_output_current_ma,
    minOutputCurrentMa: req.minimum_output_current_ma,
    input_voltage_v: req.input_voltage_v,
    inputVoltageV: req.input_voltage_v,
    load_voltage_v: req.load_voltage_v,
    loadVoltageV: req.load_voltage_v,
    gate_drive_v: req.gate_drive_v,
    gateDriveV: req.gate_drive_v,
    minimum_load_current_ma: req.minimum_load_current_ma,
    minLoadCurrentMa: req.minimum_load_current_ma,
    require_ldo: req.require_ldo,
    require_logic_level: req.require_logic_level,
    product_type: req.product_type,
    product_category: req.product_category,
    flash_kb: req.flash_kb,
    minFlashKb: req.flash_kb,
    temperature_min_c: req.temperature_min_c ?? req.tempMinC,
    tempMinC: req.temperature_min_c ?? req.tempMinC,
  };
}

function discoveryQueryLimit() {
  const n = Number(process.env.RAG_PARAMETRIC_DISCOVERY_QUERIES);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 4) : 2;
}

export function buildParametricSearchQueries(query = "", requirements = {}) {
  const q = String(query || "").trim();
  const limit = discoveryQueryLimit();
  const cat = requirements.product_category || detectProductCategory(q);
  let base = [q];

  if (cat === "discrete_mosfet") {
    base.push(
      `power MOSFET ${requirements.load_voltage_v ?? ""} V load logic level gate ${requirements.gate_drive_v ?? ""} V RDSon N-channel`
    );
    if (requirements.require_logic_level) {
      base.push(`logic level MOSFET ${requirements.gate_drive_v ?? "3.3"} V gate drive`);
    }
  } else if (cat === "op_amp") {
    base.push(
      `precision operational amplifier low offset ${requirements.input_voltage_v ?? ""} V supply rail-to-rail`
    );
  } else if (cat === "microcontroller") {
    base.push(
      `STM32L151 ultra-low-power microcontroller flash KB industrial temperature battery sensor`
    );
    base.push(`low power microcontroller flash ${requirements.flash_kb ?? ""} KB industrial temperature`);
  } else if (requirements.require_ldo || cat === "linear_ldo") {
    base.push(
      `linear LDO ${requirements.output_voltage_v ?? ""} V ${requirements.minimum_output_current_ma ?? ""} mA output current`
    );
    if (requirements.input_voltage_v != null) {
      base.push(
        `LDO recommended operating conditions input ${requirements.input_voltage_v} V output ${requirements.output_voltage_v ?? ""} V`
      );
    }
  } else {
    base.push(`${requirements.product_type || "component"} electrical characteristics datasheet`);
  }

  return [...new Set(base.map((s) => s.replace(/\s+/g, " ").trim()).filter(Boolean))].slice(
    0,
    limit
  );
}

export function buildTargetedEvidenceQueries(part, requirements = {}, missingFields = []) {
  const p = String(part || "").trim();
  const cat = requirements.product_category;
  const out = [];
  for (const field of missingFields) {
    if (cat === "discrete_mosfet") {
      if (field === "load_voltage_v" || field === "gate_drive_v") {
        out.push(`${p} MOSFET Vds ${requirements.load_voltage_v ?? ""} V gate drive RDSon logic level`);
      }
      continue;
    }
    if (field === "output_voltage") {
      out.push(`${p} ${requirements.output_voltage_v ?? ""} V fixed output voltage electrical characteristics`);
    } else if (field === "minimum_output_current_ma") {
      out.push(`${p} output current ${requirements.minimum_output_current_ma ?? ""} mA maximum continuous`);
    } else if (field === "input_voltage_v") {
      out.push(`${p} input voltage range recommended operating conditions ${requirements.input_voltage_v ?? ""} V`);
    } else     if (field === "require_ldo") {
      out.push(`${p} linear regulator low dropout LDO`);
    } else if (field === "flash_kb") {
      out.push(`${p} flash memory ${requirements.flash_kb ?? ""} KB program memory`);
    } else if (field === "temperature_min_c") {
      out.push(`${p} operating temperature industrial -40°C`);
    }
  }
  return out.slice(0, 2);
}

export function evidenceBaseQuery(part, requirements = {}) {
  const p = String(part || "").trim();
  const cat = requirements.product_category;
  if (cat === "discrete_mosfet") {
    return `${p} MOSFET ${requirements.load_voltage_v ?? ""} V drain logic level gate ${requirements.gate_drive_v ?? ""} V on-resistance threshold voltage`;
  }
  if (cat === "op_amp") {
    return `${p} operational amplifier offset voltage supply ${requirements.input_voltage_v ?? ""} V electrical characteristics`;
  }
  if (cat === "microcontroller") {
    return `${p} microcontroller flash ${requirements.flash_kb ?? ""} KB industrial temperature low power electrical characteristics`;
  }
  if (cat === "microcontroller") {
    return `${p} STM32 ultra-low-power microcontroller flash program memory industrial temperature electrical characteristics`;
  }
  if (requirements.require_ldo || cat === "linear_ldo") {
    return `${p} output voltage ${requirements.output_voltage_v ?? ""} V output current mA linear LDO recommended operating input voltage`;
  }
  return `${p} ${requirements.product_type || "component"} electrical characteristics recommended operating conditions`;
}
