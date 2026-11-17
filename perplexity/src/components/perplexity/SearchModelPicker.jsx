import React, { useEffect, useRef, useState } from "react";
import AeIcon from "../AeIcon";
import {
  isSearchModePickerOptionSelected,
  normalizeSearchMode,
  searchModePickerDisplayLabel,
  SEARCH_TIER_OPTIONS,
} from "../../constants/searchModes";
import { useAeDeepResearch } from "../../constants/aeDeepResearch";

const TOOL_MODE_LABELS = {
  product_recommendation: "Product recommendation",
  cross_reference: "Cross reference",
  market_pricing: "Market-based pricing",
};

/**
 * Composer tools: Deep Research toggle + model picker.
 * Advanced Energy has no paid plans — every tier and Deep Research is open to
 * everyone (no lock icons, no upgrade prompts). Milvus datasheet RAG runs in the
 * background for Pro (ae_retrieval_mode defaults to "milvus_rag"), so there is
 * no "RAG Milvus" button in the UI.
 */
export default function SearchModelPicker({
  searchMode = "standard",
  disabled = false,
  onChange,
  align = "left",
  toolMode = null,
  onToolModeChange,
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);
  const normalizedMode = normalizeSearchMode(searchMode);
  const pickerLabel = searchModePickerDisplayLabel(normalizedMode);

  useEffect(() => {
    if (!open) return undefined;
    const handleClick = (event) => {
      if (!rootRef.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [open]);

  const handleSelect = (option) => {
    onChange?.(option.id);
    setOpen(false);
  };

  const activeToolLabel = TOOL_MODE_LABELS[toolMode];
  const [deepResearch, setDeepResearch] = useAeDeepResearch();

  return (
    <div className="ae-composer-tools">
      <div className="ae-composer-tools-left">
        {activeToolLabel && (
          <button
            type="button"
            className="ae-tool-mode-btn ae-tool-mode-btn-active"
            onClick={() => onToolModeChange?.(null)}
            disabled={disabled}
            title="Turn off this feature"
          >
            {activeToolLabel}
            <span className="ae-tool-mode-clear" aria-hidden="true">✕</span>
          </button>
        )}
      </div>

      <div className="ae-composer-tools-right">
        <button
          type="button"
          className={`ae-deep-research-btn ${deepResearch ? "ae-deep-research-btn-active" : ""}`}
          onClick={() => setDeepResearch(!deepResearch)}
          disabled={disabled}
          aria-pressed={deepResearch}
          title="Run queries with Max Deep Search (Perplexity Agent API)"
        >
          Deep Research
        </button>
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
            <span className="ae-model-picker-value">{pickerLabel}</span>
            <AeIcon name="chevron-down" size={10} />
          </button>

          {open && (
            <div className="ae-model-picker-menu" role="listbox" aria-label="Search model">
              <div className="ae-model-picker-menu-head">Choose search mode</div>
              {SEARCH_TIER_OPTIONS.map((option) => {
                const selected = isSearchModePickerOptionSelected(option.id, normalizedMode);
                return (
                  <button
                    key={option.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className={`ae-model-picker-option ${selected ? "ae-model-picker-option-active" : ""}`}
                    onClick={() => handleSelect(option)}
                  >
                    <div className="ae-model-picker-option-text">
                      <span className="ae-model-picker-option-title">{option.label}</span>
                      <span className="ae-model-picker-option-sub">{option.subtitle}</span>
                    </div>
                    {selected ? <AeIcon name="check" size={12} /> : null}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
