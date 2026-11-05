/** Billing plan — sync with server userStore.normalizeUserPlan. */

export function normalizeUserPlan(plan) {
  const v = String(plan || "free").trim().toLowerCase();
  if (v === "max" || v === "premium") return "max";
  if (v === "pro") return "pro";
  return "free";
}

/** Pro Search tier — included with Pro or Max subscriptions. */
export function planIncludesPro(plan) {
  const p = normalizeUserPlan(plan);
  return p === "pro" || p === "max";
}

export function planIncludesMax(plan) {
  return normalizeUserPlan(plan) === "max";
}

export function planDisplayLabel(plan) {
  const p = normalizeUserPlan(plan);
  if (p === "max") return "Max";
  if (p === "pro") return "Pro";
  // return "Standard";
  return "Pro";
}

export function userDisplayName(firstName, lastName, email = "") {
  const fn = String(firstName || "").trim();
  const ln = String(lastName || "").trim();
  if (fn || ln) return [fn, ln].filter(Boolean).join(" ");
  const mail = String(email || "").trim();
  if (mail.includes("@")) return mail.split("@")[0];
  return "User";
}

export function userInitials(firstName, lastName, email = "") {
  const fn = String(firstName || "").trim();
  const ln = String(lastName || "").trim();
  if (fn && ln) return `${fn[0]}${ln[0]}`.toUpperCase();
  if (fn.length >= 2) return fn.slice(0, 2).toUpperCase();
  if (fn) return fn[0].toUpperCase();
  const mail = String(email || "").trim();
  if (mail) return mail.slice(0, 2).toUpperCase();
  return "U";
}
