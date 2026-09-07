import React, { useEffect, useRef, useState } from "react";
import AeIcon from "../AeIcon";

const MODEL_OPTIONS = [
  {
    id: "sonar",
    label: "Basic",
    subtitle: "Sonar — fast product search",
    premium: false,
  },
  {
    id: "agent",
    label: "Deep Research",
    subtitle: "Agent API — premium deep analysis",
    premium: true,
  },
];

export default function SearchModelPicker({
  searchMode = "sonar",
  userPlan = "free",
  isLoggedIn = false,
  disabled = false,
  onChange,
  onRequestUpgrade,
  align = "left",
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);
  const isPremium = userPlan === "premium";
  const activeOption = MODEL_OPTIONS.find((opt) => opt.id === searchMode) || MODEL_OPTIONS[0];

  useEffect(() => {
    if (!open) return undefined;
    const handleClick = (event) => {
      if (!rootRef.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [open]);

  const handleSelect = (option) => {
    if (option.premium && !isPremium) {
      setOpen(false);
      onRequestUpgrade?.(!isLoggedIn);
      return;
    }
    onChange?.(option.id);
    setOpen(false);
  };

  return (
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
          {MODEL_OPTIONS.map((option) => {
            const locked = option.premium && !isPremium;
            const selected = option.id === searchMode;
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
  );
}
