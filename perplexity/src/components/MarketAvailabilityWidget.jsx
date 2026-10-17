import { useEffect, useState } from "react";

function extractPartNumber(query) {
  const explicit = String(query || "").match(/\b[A-Z]{2,}[A-Z0-9-]{3,}\b/i);
  return explicit ? explicit[0] : "";
}

export default function MarketAvailabilityWidget({ query }) {
  const partNumber = extractPartNumber(query);
  const [state, setState] = useState({ loading: Boolean(partNumber), data: null, error: "" });

  useEffect(() => {
    if (!partNumber) return undefined;
    const controller = new AbortController();
    setState({ loading: true, data: null, error: "" });
    fetch(`/api/market-pricing/lookup?partNumber=${encodeURIComponent(partNumber)}`, { signal: controller.signal })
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
  const rows = [...(data?.offers || []), ...(data?.stock || [])];
  if (!rows.length) {
    return <div className="ae-market-widget-status">No live offer was returned for {partNumber}. {data?.enabledProviders?.length ? `Checked: ${data.enabledProviders.join(", ")}.` : "Add a Mouser or DigiKey credential to enable live supplier lookup."}</div>;
  }
  return (
    <section className="ae-market-widget" aria-label={`Live supplier availability for ${partNumber}`}>
      <div className="ae-market-widget-heading">
        <strong>Live price & stock — {partNumber}</strong>
        <small>Checked {new Date(data.checkedAt).toLocaleTimeString()}</small>
      </div>
      <div className="ae-market-widget-table-wrap">
        <table>
          <thead><tr><th>Supplier</th><th>Stock</th><th>Unit price</th><th>Qty break</th></tr></thead>
          <tbody>{rows.map((row, index) => <tr key={`${row.distributor}-${row.price || "stock"}-${index}`}>
            <td>{row.url ? <a href={row.url} target="_blank" rel="noreferrer">{row.distributor}</a> : row.distributor}</td>
            <td>{row.availability || "Not published"}</td>
            <td>{Number.isFinite(row.price) ? `${row.currency || "USD"} ${row.price.toFixed(2)}` : "—"}</td>
            <td>{row.quantity || "—"}</td>
          </tr>)}</tbody>
        </table>
      </div>
      <p>Supplier pricing and inventory change frequently. AE cross-reference suitability still requires electrical, mechanical, thermal, pinout, and compliance validation.</p>
    </section>
  );
}
