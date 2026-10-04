import { useState, useEffect } from "react";
import { LOGO_HEADER } from "../constants/brand";
import AeIcon from "./AeIcon";

const NAV_ITEMS = [
  { label: "Products", hasCaret: true },
  { label: "Applications", hasCaret: true },
  { label: "Design Resources", hasCaret: true },
  { label: "Services", hasCaret: false },
  { label: "Support", hasCaret: false },
  { label: "Shop Online", hasCaret: false },
];

export default function Navbar({
  query = "",
  onSearch,
  onClear,
  onOpenSearch,
  onOpenAdmin,
  loading,
  hasSearched,
}) {
  const [searchVal, setSearchVal] = useState(query);

  useEffect(() => {
    setSearchVal(query);
  }, [query]);

  const handleSubmit = (e) => {
    e.preventDefault();
    if (searchVal?.trim() && onSearch) {
      onSearch(searchVal.trim());
    } else if (onOpenSearch) {
      // Empty submit (icon click or Enter with nothing typed) still opens
      // the search panel, ready to type.
      onOpenSearch();
    }
  };

  const handleClear = () => {
    setSearchVal("");
    if (onClear) onClear();
  };

  return (
    <header className={`ae-header ${hasSearched ? "ae-header-searching" : ""}`}>
      <div className="ae-utility-bar">
        <div className="ae-header-inner ae-utility-inner">
          <nav className="ae-utility-links">
            {/* <span className="ae-utility-brand-tag">
              <AeIcon name="sparkles" size={13} />
              AI Deep Product Search
            </span> */}
          </nav>
          <div className="ae-utility-right">
            <button
              type="button"
              onClick={onOpenAdmin}
              className="ae-util-link ae-admin-btn-header"
              title="Access Admin Telemetry & Crawler Dashboard"
            >
              <AeIcon name="config" size={14} />
              Admin Portal
            </button>
            <a href="#" className="ae-util-link">
              <AeIcon name="globe" size={14} />
              Language
            </a>
            <a href="#" className="ae-util-link">
              <AeIcon name="user" size={14} />
              MyAE
            </a>
            <a href="#" className="ae-util-link">
              <AeIcon name="cart" size={14} />
              Cart 0
            </a>
          </div>
        </div>
      </div>

      <div className="ae-main-nav">
        <div className="ae-header-inner ae-main-nav-inner">
          <a href="#" onClick={(e) => { e.preventDefault(); if (onClear) onClear(); }} className="ae-logo" aria-label="Advanced Energy Home">
            <img src={LOGO_HEADER} alt="Advanced Energy logo" className="ae-logo-img" />
          </a>

          <form onSubmit={handleSubmit} className="ae-search-wrap">
            <div className="ae-search-bar">
              <input
                type="text"
                placeholder="Search products with AI (e.g. LPP300, 200W PSU)..."
                value={searchVal}
                onChange={(e) => setSearchVal(e.target.value)}
                className="ae-search-input"
                aria-label="Search products"
                disabled={loading}
                onClick={onOpenSearch}
              />
              {searchVal && (
                <button
                  type="button"
                  onClick={handleClear}
                  className="ae-search-clear-input-btn"
                  aria-label="Clear search input"
                >
                  ✕
                </button>
              )}
              <button
                type="submit"
                className="ae-search-btn"
                aria-label="Submit search"
                disabled={loading}
              >
                <AeIcon name="search" size={16} />
              </button>
            </div>
          </form>

          <nav className="ae-nav-links" aria-label="Main navigation">
            {NAV_ITEMS.map((item) => (
              <a key={item.label} href="#" className="ae-nav-link">
                {item.label}
                {item.hasCaret && (
                  <AeIcon name="chevron-down" size={10} className="ae-nav-caret" />
                )}
              </a>
            ))}
          </nav>
        </div>
      </div>
    </header>
  );
}

