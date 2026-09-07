import React from "react";
import AeIcon from "../AeIcon";

export default function UpgradeModal({ isOpen, onClose, onUpgrade, loading, isGuest }) {
  if (!isOpen) return null;

  return (
    <div
      className="ae-upgrade-modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="ae-upgrade-modal-card" role="dialog" aria-labelledby="ae-upgrade-title">
        <button type="button" className="ae-upgrade-modal-close" onClick={onClose} aria-label="Close">
          ✕
        </button>
        <div className="ae-upgrade-modal-icon">
          <AeIcon name="sparkles" size={28} />
        </div>
        <h3 id="ae-upgrade-title">Upgrade to Premium</h3>
        <p className="ae-upgrade-modal-lead">
          Unlock <strong>Deep Research</strong> powered by the Perplexity Agent API — deeper product
          analysis, richer citations, and more thorough answers.
        </p>
        <ul className="ae-upgrade-feature-list">
          <li>Agent API deep research mode</li>
          <li>Switch between Basic (Sonar) and Deep Research anytime</li>
          <li>Same Advanced Energy domain scope and official sources</li>
        </ul>
        {isGuest ? (
          <p className="ae-upgrade-modal-note">Sign in first, then upgrade to Premium.</p>
        ) : (
          <p className="ae-upgrade-modal-note">
            Demo mode: no payment required — click below to activate Premium on your account.
          </p>
        )}
        <div className="ae-upgrade-modal-actions">
          <button type="button" className="ae-upgrade-cancel-btn" onClick={onClose}>
            Not now
          </button>
          {!isGuest && (
            <button
              type="button"
              className="ae-upgrade-confirm-btn"
              onClick={onUpgrade}
              disabled={loading}
            >
              {loading ? "Upgrading…" : "Upgrade to Premium"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
