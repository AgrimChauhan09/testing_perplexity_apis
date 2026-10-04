import React, { useState } from "react";
import AeIcon from "../AeIcon";
import {
  PRICING_PLANS,
  pricingCardAction,
  pricingCardButtonLabel,
} from "../../constants/pricingPlans";
import { normalizeUserPlan } from "../../constants/userPlan";

export default function UpgradeModal({
  isOpen,
  onClose,
  onUpgrade,
  onSignIn,
  loading,
  upgradingPlan,
  isGuest,
  userPlan = "free",
}) {
  const [pendingPlan, setPendingPlan] = useState(null);

  if (!isOpen) return null;

  const normalizedPlan = normalizeUserPlan(userPlan);

  const handleCardAction = (cardKey) => {
    const action = pricingCardAction(cardKey, userPlan, isGuest);
    if (action === "current" || action === "included") return;
    if (action === "signin") {
      onSignIn?.();
      return;
    }
    if (cardKey === "free") return;
    setPendingPlan(cardKey);
    onUpgrade?.(cardKey);
  };

  return (
    <div
      className="ae-upgrade-modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="ae-pricing-widget"
        role="dialog"
        aria-labelledby="ae-pricing-title"
        aria-modal="true"
      >
        <button type="button" className="ae-pricing-close" onClick={onClose} aria-label="Close">
          ✕
        </button>

        <header className="ae-pricing-header">
          <h2 id="ae-pricing-title">Choose your plan</h2>
          <p className="ae-pricing-subtitle">
            Standard is free. Pro adds deeper search. Max unlocks Deep Search.
          </p>
        </header>

        <div className="ae-pricing-grid">
          {PRICING_PLANS.map((card) => {
            const action = pricingCardAction(card.key, userPlan, isGuest);
            const isBusy = loading && upgradingPlan === card.key;
            const disabled =
              action === "current" ||
              action === "included" ||
              action === "unavailable" ||
              (loading && pendingPlan !== card.key);

            return (
              <article
                key={card.key}
                className="ae-pricing-card"
              >
                <div className="ae-pricing-card-top">
                  <h3 className="ae-pricing-card-title">{card.title}</h3>
                  <div className="ae-pricing-price-row">
                    <span className="ae-pricing-price">{card.price}</span>
                    {card.priceSuffix ? (
                      <span className="ae-pricing-price-suffix">{card.priceSuffix}</span>
                    ) : null}
                  </div>
                  <p className="ae-pricing-tagline">{card.tagline}</p>
                </div>

                <button
                  type="button"
                  className={`ae-pricing-cta ae-pricing-cta-${action === "signin" ? "signin" : action}`}
                  disabled={disabled}
                  onClick={() => handleCardAction(card.key)}
                >
                  {isBusy ? "Upgrading…" : pricingCardButtonLabel(action, card.key)}
                </button>

                <ul className="ae-pricing-features">
                  {card.features.map((feature) => (
                    <li key={feature}>
                      <AeIcon name="check" size={14} className="ae-pricing-check" />
                      <span>{feature}</span>
                    </li>
                  ))}
                </ul>
              </article>
            );
          })}
        </div>

        <p className="ae-pricing-footnote">
          {isGuest ? (
            <>Sign in to upgrade. Demo mode — no payment required.</>
          ) : normalizedPlan === "pro" ? (
            <>You have Pro — Standard and Pro search are unlocked. Upgrade to Max for Deep Search.</>
          ) : normalizedPlan === "max" ? (
            <>You have Max — Standard, Pro, and Deep Search (Max) are all unlocked.</>
          ) : (
            <>Demo mode: upgrades apply instantly to your account for testing.</>
          )}
        </p>
      </div>
    </div>
  );
}
