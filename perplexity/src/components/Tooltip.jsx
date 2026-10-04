import React from "react";

/**
 * Lightweight hover/focus tooltip — native `title` attributes are slow
 * (browser-dependent delay, often 1-1.5s) and inconsistent across
 * browsers/input types, so this renders an always-ready CSS tooltip
 * instead, shown instantly via :hover/:focus-within.
 */
export default function Tooltip({ label, children, className = "" }) {
  if (!label) return children;

  return (
    <span className={`ae-tooltip-wrap ${className}`.trim()}>
      {children}
      <span className="ae-tooltip-bubble" role="tooltip">
        {label}
      </span>
    </span>
  );
}
