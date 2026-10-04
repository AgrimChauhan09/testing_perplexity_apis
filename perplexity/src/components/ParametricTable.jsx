import React, { useState } from "react";
import AeIcon from "./AeIcon";
import { getProductImage } from "../utils/parseProductResults";

export function ParametricSearchRow({ product, index }) {
  const [selected, setSelected] = useState(false);
  const imgUrl = getProductImage(product);
  const isAE = product.manufacturer?.toLowerCase().includes("advanced");
  const purchaseLabel = isAE ? "Stock Check" : "Contact Sales";

  return (
    <tr className={`ae-param-row ${selected ? "ae-param-row-selected" : ""}`}>
      <td className="ae-param-cell-check">
        <input
          type="checkbox"
          checked={selected}
          onChange={(e) => setSelected(e.target.checked)}
          className="ae-param-checkbox"
          aria-label={`Select product ${product.partNumber}`}
        />
      </td>

      <td className="ae-param-cell-product">
        <div className="ae-param-product-wrap">
          <div className="ae-param-thumb-container">
            <img
              src={imgUrl}
              alt={product.partNumber || "Product"}
              className="ae-param-thumb-img"
              loading="lazy"
            />
          </div>
          <div className="ae-param-product-meta">
            <a
              href={
                product.datasheetUrl ||
                `https://www.advancedenergy.com/en-us/search/?q=${encodeURIComponent(product.partNumber)}`
              }
              target="_blank"
              rel="noopener noreferrer"
              className="ae-param-part-link"
            >
              {product.partNumber || "Advanced Energy Item"}
            </a>
            {product.series && (
              <span className="ae-param-series">{product.series}</span>
            )}
          </div>
        </div>
      </td>

      <td className="ae-param-cell-status">
        <span className="ae-status-pill active">
          <span className="ae-status-icon">✓</span> Active
        </span>
      </td>

      <td className="ae-param-cell-datasheet">
        {product.datasheetUrl ? (
          <a
            href={product.datasheetUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="ae-param-ds-btn"
            title="Download Datasheet"
          >
            <AeIcon name="datasheet" size={15} />
            <span className="ae-ds-btn-text">PDF</span>
          </a>
        ) : (
          <span className="ae-param-ds-disabled">—</span>
        )}
      </td>

      <td className="ae-param-cell-purchase">
        <a
          href={product.datasheetUrl || "https://www.advancedenergy.com/en-us/how-to-buy/"}
          target="_blank"
          rel="noopener noreferrer"
          className="ae-param-purchase-btn"
        >
          {purchaseLabel}
        </a>
      </td>

      <td className="ae-param-cell-desc">
        <p className="ae-param-desc-text">{product.partDescription}</p>
      </td>

      <td className="ae-param-cell-power">
        {product.power ? (
          <span className="ae-param-power-badge">{product.power}</span>
        ) : (
          <span className="ae-param-power-empty">—</span>
        )}
      </td>
    </tr>
  );
}

export default function ParametricTable({ products = [] }) {
  const [showFilters, setShowFilters] = useState(false);

  if (!products || products.length === 0) return null;

  return (
    <div className="ae-parametric-section ae-inline-parametric-section">
      <div className="ae-parametric-bar">
        <div className="ae-parametric-title-group">
          <h3 className="ae-parametric-title">
            Matched Products ({products.length})
            <span className="ae-heading-accent-bar" />
          </h3>
          <label className="ae-filter-toggle">
            <input
              type="checkbox"
              checked={showFilters}
              onChange={(e) => setShowFilters(e.target.checked)}
            />
            <span className="ae-toggle-slider" />
            <span className="ae-toggle-label">Show Filters</span>
          </label>
        </div>

        <div className="ae-parametric-tools">
          <button type="button" className="ae-tool-btn">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18"/><path d="M15 3v18"/></svg>
            Compare Selected
          </button>
          <button type="button" className="ae-tool-btn">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
            Export CSV
          </button>
        </div>
      </div>

      <div className="ae-param-table-wrapper">
        <table className="ae-param-table">
          <thead>
            <tr>
              <th className="ae-th-check">
                <input type="checkbox" className="ae-param-checkbox" aria-label="Select all" />
              </th>
              <th className="ae-th-product">Series / Part Number</th>
              <th className="ae-th-status">Status</th>
              <th className="ae-th-datasheet">Datasheet</th>
              <th className="ae-th-purchase">Purchase</th>
              <th className="ae-th-desc">Description</th>
              <th className="ae-th-power">Power</th>
            </tr>
          </thead>
          <tbody>
            {products.map((product, index) => (
              <ParametricSearchRow
                key={`${product.partNumber || index}-${index}`}
                product={product}
                index={index}
              />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
