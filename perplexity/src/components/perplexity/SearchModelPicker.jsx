import React, { useEffect, useRef, useState } from "react";
import AeIcon from "../AeIcon";
import {
  canAccessSearchMode,
  normalizeSearchMode,
  SEARCH_TIER_OPTIONS,
} from "../../constants/searchModes";
import { normalizeUserPlan } from "../../constants/userPlan";

export default function SearchModelPicker({
  searchMode = "standard",
  userPlan = "free",
  isLoggedIn = false,
  disabled = false,
  onChange,
  onRequestUpgrade,
  align = "left",
  toolMode = null,
  onToolModeChange,
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);
  const plan = normalizeUserPlan(userPlan);
  const normalizedMode = normalizeSearchMode(searchMode);
  const activeOption =
    SEARCH_TIER_OPTIONS.find((opt) => opt.id === normalizedMode) || SEARCH_TIER_OPTIONS[0];

  useEffect(() => {
    if (!open) return undefined;
    const handleClick = (event) => {
      if (!rootRef.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [open]);

  const handleSelect = (option) => {
    if (!canAccessSearchMode(option.id, plan)) {
      setOpen(false);
      onRequestUpgrade?.(!isLoggedIn);
      return;
    }
    onChange?.(option.id);
    setOpen(false);
  };

  const toggleToolMode = (mode) => {
    onToolModeChange?.(toolMode === mode ? null : mode);
  };

  return (
    <div className="ae-composer-tools">
      <div className="ae-composer-tools-left">
        <button
          type="button"
          className={`ae-tool-mode-btn ${toolMode === "product_recommendation" ? "ae-tool-mode-btn-active" : ""}`}
          onClick={() => toggleToolMode("product_recommendation")}
          disabled={disabled}
          aria-pressed={toolMode === "product_recommendation"}
        >
          Product recommendation
        </button>
        <button
          type="button"
          className={`ae-tool-mode-btn ${toolMode === "cross_reference" ? "ae-tool-mode-btn-active" : ""}`}
          onClick={() => toggleToolMode("cross_reference")}
          disabled={disabled}
          aria-pressed={toolMode === "cross_reference"}
        >
          Cross reference
        </button>
      </div>

      <div className={`ae-model-picker ${align === "right" ? "ae-model-picker-right" : ""}`} ref={rootRef}>
        <button
          type="button"
          className="ae-model-picker-btn"
          onClick={() => setOpen((v) => !v)}
          disabled={disabled}
          aria-haspopup="listbox"
          aria-expanded={open}
        >
          <span className="ae-model-picker-label">Model</span>
          <span className="ae-model-picker-value">{activeOption.label}</span>
          <AeIcon name="chevron-down" size={10} />
        </button>

        {open && (
          <div className="ae-model-picker-menu" role="listbox" aria-label="Search model">
            <div className="ae-model-picker-menu-head">Choose search mode</div>
            {SEARCH_TIER_OPTIONS.map((option) => {
              const locked = !canAccessSearchMode(option.id, plan);
              const selected = option.id === normalizedMode;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`ae-model-picker-option ${selected ? "ae-model-picker-option-active" : ""} ${locked ? "ae-model-picker-option-locked" : ""}`}
                  onClick={() => handleSelect(option)}
                >
                  <div className="ae-model-picker-option-text">
                    <span className="ae-model-picker-option-title">{option.label}</span>
                    <span className="ae-model-picker-option-sub">{option.subtitle}</span>
                  </div>
                  {locked ? (
                    <AeIcon name="lock" size={12} className="ae-model-picker-lock" />
                  ) : selected ? (
                    <AeIcon name="check" size={12} />
                  ) : null}
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
