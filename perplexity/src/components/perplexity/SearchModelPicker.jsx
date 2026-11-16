import React, { useEffect, useRef, useState } from "react";
import AeIcon from "../AeIcon";
import {
  canAccessSearchMode,
  isSearchModePickerOptionSelected,
  normalizeSearchMode,
  searchModePickerDisplayLabel,
  SEARCH_TIER_OPTIONS,
} from "../../constants/searchModes";
import { normalizeUserPlan } from "../../constants/userPlan";
import { AE_RAG_MODES, onAeRagModeChange, readAeRagMode, writeAeRagMode } from "../../constants/aeRagMode";
import { useAeDeepResearch } from "../../constants/aeDeepResearch";

/** "RAG Milvus" button — shows (and switches) the datasheet retrieval backend. */
function AeRagPicker({ disabled = false }) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState(readAeRagMode);
  const rootRef = useRef(null);
  useEffect(() => onAeRagModeChange(setMode), []);
  useEffect(() => {
    if (!open) return undefined;
    const handleClick = (event) => {
      if (!rootRef.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [open]);
  const active = AE_RAG_MODES.find((m) => m.id === mode) || AE_RAG_MODES[0];
  return (
    <div className="ae-model-picker ae-rag-picker" ref={rootRef}>
      <button
        type="button"
        className={`ae-model-picker-btn ${mode === "milvus_rag" ? "ae-rag-picker-btn-milvus" : ""}`}
        onClick={() => setOpen((v) => !v)}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={active.subtitle}
      >
        <span className="ae-model-picker-label">RAG</span>
        <span className="ae-model-picker-value">{active.short}</span>
        <AeIcon name="chevron-down" size={10} />
      </button>
      {open && (
        <div className="ae-model-picker-menu" role="listbox" aria-label="Retrieval backend">
          <div className="ae-model-picker-menu-head">Retrieval backend</div>
          {AE_RAG_MODES.map((option) => {
            const selected = option.id === mode;
            return (
              <button
                key={option.id}
                type="button"
                role="option"
                aria-selected={selected}
                className={`ae-model-picker-option ${selected ? "ae-model-picker-option-active" : ""}`}
                onClick={() => {
                  setMode(writeAeRagMode(option.id));
                  setOpen(false);
                }}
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
  );
}

const TOOL_MODE_LABELS = {
  product_recommendation: "Product recommendation",
  cross_reference: "Cross reference",
  market_pricing: "Market-based pricing",
};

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
    if (!canAccessSearchMode(option.id, plan)) {
      setOpen(false);
      onRequestUpgrade?.(!isLoggedIn);
      return;
    }
    onChange?.(option.id);
    setOpen(false);
  };

  const activeToolLabel = TOOL_MODE_LABELS[toolMode];
  const [deepResearch, setDeepResearch] = useAeDeepResearch();
  const deepLocked = !canAccessSearchMode("agent", plan);
  const toggleDeepResearch = () => {
    if (deepLocked) {
      if (deepResearch) setDeepResearch(false);
      onRequestUpgrade?.(!isLoggedIn);
      return;
    }
    setDeepResearch(!deepResearch);
  };
  // Datasheet RAG is the Pro tier; Standard is web search, Max the Agent API.
  // The Deep Research toggle only changes its own state (Rochester behaviour).
  const showRagPicker = normalizedMode === "pro";

  return (
    <div className="ae-composer-tools">
      <div className="ae-composer-tools-left">
        {showRagPicker && <AeRagPicker disabled={disabled} />}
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
        className={`ae-deep-research-btn ${deepResearch && !deepLocked ? "ae-deep-research-btn-active" : ""} ${deepLocked ? "ae-deep-research-btn-locked" : ""}`}
        onClick={toggleDeepResearch}
        disabled={disabled}
        aria-pressed={deepResearch && !deepLocked}
        title={
          deepLocked
            ? "Deep Research uses the Max agent API — upgrade to enable"
            : "Run queries with Max Deep Search (Perplexity Agent API)"
        }
      >
        {deepLocked ? <AeIcon name="lock" size={11} /> : null}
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
              const locked = !canAccessSearchMode(option.id, plan);
              const selected = isSearchModePickerOptionSelected(option.id, normalizedMode);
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
    </div>
  );
}
