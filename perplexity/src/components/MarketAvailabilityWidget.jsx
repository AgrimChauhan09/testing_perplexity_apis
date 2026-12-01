import { useEffect, useState } from "react";

// A part number has letters AND digits ("NGB250S12K", "ADH1100-380S50B-4LI"); the old
// pattern also matched plain words such as "Market".
function extractPartNumber(query) {
  const tokens = String(query || "").match(/[A-Za-z0-9][A-Za-z0-9./#+-]{3,}/g) || [];
  return tokens.find((t) => /[A-Za-z]/.test(t) && /\d/.test(t))?.replace(/[.,]+$/, "") || "";
}

const NA = "Not available";
const show = (v) => (v && !/^not available$/i.test(String(v)) ? v : NA);

/**
 * One row per supplier (Mouser, DigiKey, Advanced Energy direct …) from the lookup's
 * `suppliers` list — the old flat price-break list was capped at 5 rows in total, so
 * Mouser's five breaks hid DigiKey. A supplier without the part says so ("Not available").
 */
function supplierRows(data) {
  const suppliers = Array.isArray(data?.suppliers) ? data.suppliers : [];
  if (suppliers.length) {
    return suppliers.map((s) => {
      const found = s.matchStatus === "Exact";
      const status = found
        ? Number(s.stock) > 0
          ? "Available"
          : "Listed — no stock"
        : s.matchStatus === "Lookup failed"
          ? "Lookup failed"
          : s.matchStatus === "Not published"
            ? "Not published"
            : "Not available";
      return {
        supplier: s.supplier,
        url: s.url || "",
        status,
        stock: found ? show(s.stockText) : status === "Not published" ? "Not published" : NA,
        unitPrice: found ? show(s.unitPrice) : status === "Not published" ? "Not published" : NA,
        priceBreaks: found ? show(s.priceBreaks) : "—",
        leadTime: found ? show(s.leadTime) : "—",
        note: s.note || (!found && s.variants?.length ? `Variants listed: ${s.variants.map((v) => v.mpn).filter(Boolean).slice(0, 3).join(", ")} (not the exact part number)` : ""),
      };
    });
  }
  // Older server: flat offers, one row per distributor (lowest-quantity break).
  const byDist = new Map();
  for (const o of [...(data?.offers || []), ...(data?.stock || [])]) if (!byDist.has(o.distributor)) byDist.set(o.distributor, o);
  return [...byDist.values()].map((o) => ({
    supplier: o.distributor,
    url: o.url || "",
    status: "Available",
    stock: o.availability || "Not published",
    unitPrice: Number.isFinite(o.price) ? `${o.currency || "USD"} ${o.price.toFixed(2)}` : "Not published",
    priceBreaks: "—",
    leadTime: "—",
    note: "",
  }));
}

export default function MarketAvailabilityWidget({ query }) {
  const partNumber = extractPartNumber(query);
  const [state, setState] = useState({ loading: Boolean(partNumber), data: null, error: "" });

  useEffect(() => {
    if (!partNumber) return undefined;
    const controller = new AbortController();
    setState({ loading: true, data: null, error: "" });
    fetch(`/api/market-pricing/lookup?partNumber=${encodeURIComponent(partNumber)}&client_id=advanced-energy`, { signal: controller.signal })
      .then(async (response) => {
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Live lookup failed");
        return data;
      })
      .then((data) => setState({ loading: false, data, error: "" }))
      .catch((error) => {
        if (error.name !== "AbortError") setState({ loading: false, data: null, error: error.message });
      });
    return () => controller.abort();
  }, [partNumber]);

  if (!partNumber) return null;
  if (state.loading) return <div className="ae-market-widget-status">Checking live supplier price and stock for {partNumber}…</div>;
  if (state.error) return <div className="ae-market-widget-status">Live price/stock unavailable: {state.error}</div>;
  const { data } = state;
  const rows = supplierRows(data);
  if (!rows.length) {
    return <div className="ae-market-widget-status">No live offer was returned for {partNumber}. {data?.enabledProviders?.length ? `Checked: ${data.enabledProviders.join(", ")}.` : "Add a Mouser or DigiKey credential to enable live supplier lookup."}</div>;
  }
  const available = rows.filter((r) => r.status === "Available").map((r) => r.supplier);
  return (
    <section className="ae-market-widget" aria-label={`Live supplier availability for ${partNumber}`}>
      <div className="ae-market-widget-heading">
        <strong>Live price & stock — {partNumber}</strong>
        <small>Checked {new Date(data.checkedAt || Date.now()).toLocaleTimeString()}</small>
      </div>
      <div className="ae-market-widget-table-wrap">
        <table>
          <thead><tr><th>Supplier</th><th>Status</th><th>Stock</th><th>Unit price (qty 1)</th><th>Price breaks</th><th>Lead time</th></tr></thead>
          <tbody>{rows.map((row) => <tr key={row.supplier} className={row.status === "Available" ? "" : "ae-market-row-na"}>
            <td>{row.url ? <a href={row.url} target="_blank" rel="noreferrer">{row.supplier}</a> : row.supplier}</td>
            <td>{row.status}</td>
            <td>{row.stock}</td>
            <td>{row.unitPrice}</td>
            <td className="ae-market-breaks">{row.priceBreaks}</td>
            <td>{row.leadTime}</td>
          </tr>)}</tbody>
        </table>
      </div>
      {rows.filter((r) => r.note).map((r) => <p key={`n-${r.supplier}`} className="ae-market-note"><strong>{r.supplier}:</strong> {r.note}</p>)}
      <p>{available.length ? `Available at: ${available.join(", ")}. ` : "No supplier lists this exact part number in stock. "}Supplier pricing and inventory change frequently. AE cross-reference suitability still requires electrical, mechanical, thermal, pinout, and compliance validation.</p>
    </section>
  );
}
