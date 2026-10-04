/**
 * Parse Copilot Studio product search responses into structured product rows.
 * Handles markdown tables, markdown lists, key-value blocks, and adaptive-card-style fact lines.
 */

import { IMG } from "../constants/brand";
import { cleanAiResponseText } from "./cleanAiResponseText";

const FIELD_ALIASES = {
  partNumber: /^(?:part\s*#?|part\s*number|partnumber|model)\s*[:.]?\s*(.+)$/i,
  series: /^(?:series|manufacturer|brand)\s*[:.]?\s*(.+)$/i,
  datasheet: /^(?:datasheet(?:\s*url)?|pdf|datasheet\s*link)\s*[:.]?\s*(.+)$/i,
  power: /^(?:power(?:\s*rating)?|output|wattage)\s*[:.]?\s*(.+)$/i,
};

const URL_PATTERN = /(https?:\/\/[^\s)\]"']+)/i;
const MARKDOWN_LINK = /\[([^\]]*)\]\((https?:\/\/[^)]+)\)/;

function cleanValue(value) {
  if (!value) return "";
  const cleaned = cleanAiResponseText(value);
  return cleaned
    .replace(/^\*+|\*+$/g, "")
    .replace(/^`+|`+$/g, "")
    .trim();
}

function extractUrl(value) {
  if (!value) return "";
  const md = value.match(MARKDOWN_LINK);
  if (md) return md[2];
  const plain = value.match(URL_PATTERN);
  return plain ? plain[1] : value.trim();
}

export function getProductImage(product = {}) {
  if (product.imageUrl) return product.imageUrl;
  const str = `${product.partNumber} ${product.series} ${product.partDescription}`.toLowerCase();

  if (str.includes("aif") || str.includes("aee") || str.includes("avo") || str.includes("avd")) {
    return IMG.productAif;
  }
  if (str.includes("lpp300") || str.includes("300w") || str.includes("dip")) {
    return IMG.productLpp300;
  }
  if (str.includes("lpp200") || str.includes("200w") || str.includes("brick")) {
    return IMG.productLpp200;
  }
  if (str.includes("slb") || str.includes("din") || str.includes("rail") || str.includes("cui")) {
    return IMG.productSlb1000;
  }
  return IMG.productAif;
}

function createProduct(seed = {}) {
  const partNumber = cleanValue(seed.partNumber ?? "");
  const series = cleanValue(seed.series ?? "");
  const partDescription = cleanValue(seed.partDescription ?? "");
  
  return {
    partNumber,
    series: series || "Power Module",
    partDescription,
    power: seed.power ?? "",
    datasheetUrl: seed.datasheetUrl || (partNumber ? `https://www.advancedenergy.com/en-us/search/?q=${encodeURIComponent(partNumber)}` : ""),
    status: seed.status || "Active",
    manufacturer: seed.manufacturer || "Advanced Energy",
    imageUrl: seed.imageUrl || getProductImage({ partNumber, series, partDescription }),
  };
}

function isComplete(product) {
  return Boolean(
    (product.partNumber || product.partDescription) &&
      (product.partNumber.length > 2 || product.partDescription.length > 5)
  );
}

function pushProduct(products, product) {
  if (!product.partDescription && !product.partNumber) return;
  products.push(createProduct(product));
}

function parseMarkdownTables(text) {
  const products = [];
  const lines = text.split(/\r?\n/);
  
  let inTable = false;
  let headers = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith("|") && line.endsWith("|")) {
      const cells = line.split("|").map((c) => c.trim()).slice(1, -1);
      
      // Check separator line e.g. |---|---|---|
      if (cells.every((c) => /^:?-+:?$/.test(c))) {
        continue;
      }

      if (!inTable) {
        // Header line
        headers = cells.map((h) => cleanValue(h).toLowerCase());
        inTable = true;
      } else {
        // Data row
        const rowData = {};
        cells.forEach((cell, idx) => {
          if (headers[idx]) {
            rowData[headers[idx]] = cell;
          }
        });

        const partNumberRaw =
          rowData["part number"] ||
          rowData["part #"] ||
          rowData["part"] ||
          rowData["model"] ||
          cells[0] ||
          "";

        const descriptionRaw =
          rowData["description"] ||
          rowData["details"] ||
          rowData["specs"] ||
          cells[1] ||
          "";

        const seriesRaw =
          rowData["series"] ||
          rowData["manufacturer"] ||
          rowData["brand"] ||
          cells[2] ||
          "";

        const powerRaw =
          rowData["power"] ||
          rowData["output"] ||
          rowData["power rating"] ||
          cells[3] ||
          "";

        const partNumber = cleanValue(partNumberRaw);
        const partDescription = cleanValue(descriptionRaw);
        const series = cleanValue(seriesRaw);
        const power = cleanValue(powerRaw);

        if (partNumber || partDescription) {
          const product = createProduct({
            partNumber: partNumber || series,
            partDescription: partDescription || partNumber,
            series: series || "Power Module",
            power: power,
            datasheetUrl:
              extractUrl(descriptionRaw) ||
              extractUrl(seriesRaw) ||
              (partNumber
                ? `https://www.advancedenergy.com/en-us/search/?q=${encodeURIComponent(partNumber)}`
                : ""),
            status: "Active",
            manufacturer: rowData["manufacturer"]
              ? cleanValue(rowData["manufacturer"])
              : series.includes("CUI")
              ? "CUI Inc."
              : series.includes("TRACO")
              ? "TRACO Power"
              : "Advanced Energy",
          });

          products.push(product);
        }
      }
    } else {
      inTable = false;
      headers = [];
    }
  }

  return products;
}

function parseFieldLine(line, product) {
  const trimmed = line.replace(/^[-*•]\s*/, "").trim();
  for (const [field, pattern] of Object.entries(FIELD_ALIASES)) {
    const match = trimmed.match(pattern);
    if (!match) continue;
    const value = cleanValue(match[1]);
    if (field === "datasheet") product.datasheetUrl = extractUrl(value);
    else product[field] = value;
    return true;
  }
  return false;
}

function parseBlocks(text) {
  const products = [];
  const chunks = text.split(/\n(?=\d+[.)]\s|\*\*[^*]+\*\*)/);

  for (const chunk of chunks) {
    const lines = chunk
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    if (!lines.length) continue;

    const product = createProduct();
    const titleMatch = lines[0].match(/^(?:\d+[.)]\s*)?\*\*(.+?)\*\*/);
    const numberedMatch = lines[0].match(/^\d+[.)]\s*(.+)/);

    if (titleMatch) {
      product.partDescription = cleanValue(titleMatch[1]);
    } else if (numberedMatch) {
      product.partDescription = cleanValue(numberedMatch[1]);
    }

    const bodyStart = titleMatch || numberedMatch ? 1 : 0;
    for (const line of lines.slice(bodyStart)) {
      if (!parseFieldLine(line, product) && !product.partDescription) {
        product.partDescription = cleanValue(line.replace(/^[-*•]\s*/, ""));
      }
    }

    if (isComplete(product)) pushProduct(products, product);
  }

  return products;
}

function parseFactLines(text) {
  const products = [];
  let current = createProduct();

  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;

    const descMatch = line.match(
      /^(?:part\s*description|description|product)\s*[:.]?\s*(.+)$/i
    );
    if (descMatch) {
      if (isComplete(current)) {
        pushProduct(products, current);
        current = createProduct();
      }
      current.partDescription = cleanValue(descMatch[1]);
      continue;
    }

    if (parseFieldLine(line, current) && isComplete(current)) {
      pushProduct(products, current);
      current = createProduct();
    }
  }

  if (isComplete(current)) pushProduct(products, current);
  return products;
}

function dedupeProducts(products) {
  const seen = new Set();
  return products.filter((product) => {
    const key = `${product.partNumber}|${product.partDescription}`.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function parseProductResults(text) {
  const raw = text?.trim() ?? "";
  if (!raw) {
    return { products: [], summary: "" };
  }

  const fromTables = parseMarkdownTables(raw);
  const fromBlocks = parseBlocks(raw);
  const fromFacts = parseFactLines(raw);

  let products = fromTables;
  if (!products.length) {
    products = fromBlocks.length >= fromFacts.length ? fromBlocks : fromFacts;
  }
  products = dedupeProducts(products);

  return {
    products,
    summary: raw,
  };
}
