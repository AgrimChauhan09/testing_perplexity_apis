import { useState } from "react";
import AeIcon from "./AeIcon";
import { StreamingMarkdown } from "./StreamingMarkdown";
import { getProductImage } from "../utils/parseProductResults";

function ParametricSearchRow({ product, index }) {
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
              href={product.datasheetUrl || `https://www.advancedenergy.com/en-us/search/?q=${encodeURIComponent(product.partNumber)}`}
              target="_blank"
              rel="noopener noreferrer"
              className="ae-param-part-link"
            >
              {product.partNumber}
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

function SearchSpinner() {
  return (
    <div className="ae-search-loading" role="status" aria-live="polite">
      <span className="ae-search-spinner" aria-hidden="true" />
      <p>Analyzing products with Advanced Energy AI…</p>
    </div>
  );
}

export default function SearchResults({
  activeQuery,
  products = [],
  summary = "",
  loading,
  error,
  hasSearched,
  onClear,
}) {
  const [showFilters, setShowFilters] = useState(false);
  const [activeTab, setActiveTab] = useState("all");

  if (!hasSearched) return null;

  return (
    <section className="ae-search-results-page" aria-label="Search results">
      {/* 1. Hero Header Band (Dark Navy with Brand Styling) */}
      <div className="ae-search-hero-band">
        <div className="ae-search-hero-inner">
          {/* Breadcrumb Navigation */}
          <nav className="ae-breadcrumbs" aria-label="Breadcrumb navigation">
            <a href="https://www.advancedenergy.com" className="ae-crumb">Home</a>
            <span className="ae-crumb-sep">/</span>
            <a href="https://www.advancedenergy.com/en-us/products/" className="ae-crumb">Products</a>
            <span className="ae-crumb-sep">/</span>
            <span className="ae-crumb-current">AI Search Results</span>
          </nav>

          <div className="ae-search-hero-header">
            <div className="ae-search-hero-text">
              <span className="ae-search-kicker">AI PRODUCT SEARCH</span>
              <h1 className="ae-search-hero-title">
                Results for &ldquo;{activeQuery}&rdquo;
              </h1>
              {!loading && !error && (
                <p className="ae-search-hero-subtitle">
                  {products.length > 0
                    ? `${products.length} matched product${products.length === 1 ? "" : "s"} found`
                    : "Intelligent specification analysis complete"}
                </p>
              )}
            </div>

            <button type="button" className="ae-search-clear-btn" onClick={onClear}>
              Clear Search
            </button>
          </div>
        </div>

        {/* Diagonal / Angle cut decorative bottom curve */}
        <div className="ae-search-hero-slant" aria-hidden="true" />
      </div>

      {/* 2. Floating Rounded Pill Navigation Bar */}
      <div className="ae-pill-nav-container">
        <div className="ae-pill-nav-inner">
          <div className="ae-pill-nav">
            <button
              type="button"
              className={`ae-pill-tab ${activeTab === "all" ? "active" : ""}`}
              onClick={() => setActiveTab("all")}
            >
              Overview & All Results
            </button>
            {summary && (
              <button
                type="button"
                className={`ae-pill-tab ${activeTab === "summary" ? "active" : ""}`}
                onClick={() => setActiveTab("summary")}
              >
                AI Response Summary
              </button>
            )}
            {products.length > 0 && (
              <button
                type="button"
                className={`ae-pill-tab ${activeTab === "parametric" ? "active" : ""}`}
                onClick={() => setActiveTab("parametric")}
              >
                Parametric Search ({products.length})
              </button>
            )}
          </div>
        </div>
      </div>

      {/* 3. Main Content Container */}
      <div className="ae-search-content-container">
        {loading && <SearchSpinner />}

        {error && !loading && (
          <div className="ae-search-error-card" role="alert">
            <div className="ae-search-error-header">
              <span className="ae-error-icon">⚠️</span>
              <h3>Unable to retrieve search results</h3>
            </div>
            <p className="ae-error-message">{error}</p>
            <p className="ae-search-error-hint">
              Please check that <code>DIRECT_LINE_TOKEN_ENDPOINT</code> and{" "}
              <code>DIRECT_LINE_SECRET</code> are configured in your <code>.env</code> file.
            </p>
          </div>
        )}

        {!loading && !error && (
          <>
            {/* AI Summary / Overview Card */}
            {summary && (activeTab === "all" || activeTab === "summary") && (
              <div className="ae-search-summary-card">
                <div className="ae-search-card-header">
                  <span className="ae-ai-badge">
                    <span className="ae-ai-badge-dot" />
                    AI RESPONSE
                  </span>
                  <span className="ae-card-subtitle">Copilot Studio Intelligence</span>
                </div>
                <div className="ae-search-summary-body">
                  <StreamingMarkdown text={summary} />
                </div>
              </div>
            )}

            {/* Parametric Search Table Section */}
            {products.length > 0 && (activeTab === "all" || activeTab === "parametric") && (
              <div className="ae-parametric-section">
                <div className="ae-parametric-bar">
                  <div className="ae-parametric-title-group">
                    <h2 className="ae-parametric-title">
                      Parametric Search
                      <span className="ae-heading-accent-bar" />
                    </h2>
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
                      Export as CSV
                    </button>
                    <button type="button" className="ae-tool-btn">
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>
                      Share Search
                    </button>
                    <button type="button" className="ae-tool-btn">
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>
                      Manage Columns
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
                          key={`${product.partNumber}-${index}`}
                          product={product}
                          index={index}
                        />
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}