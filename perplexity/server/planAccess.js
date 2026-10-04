import jwt from "jsonwebtoken";
import { normalizeUserPlan } from "./userStore.js";

function readAuthToken(req) {
  const header =
    req.headers["x-ae-auth"] ||
    req.headers["X-AE-Auth"] ||
    "";
  return String(header).replace(/^Bearer\s+/i, "").trim();
}

function resolveJwtSecret(jwtSecretOverride) {
  const secret = String(jwtSecretOverride ?? process.env.JWT_SECRET ?? "").trim();
  return secret || "";
}

/** Read user plan from X-AE-Auth JWT. Guests / invalid tokens → free. */
export function resolveRequestUserPlan(req, jwtSecretOverride) {
  const token = readAuthToken(req);
  if (!token) return "free";

  const secret = resolveJwtSecret(jwtSecretOverride);
  if (!secret) return "free";

  try {
    const decoded = jwt.verify(token, secret);
    return normalizeUserPlan(decoded.plan);
  } catch {
    return "free";
  }
}

/**
 * JWT plan claim + DB fallback (source of truth after demo upgrade / plan changes).
 * Use on chat proxy so Vite middleware and Express share the same billing checks.
 */
export async function resolveRequestUserPlanForRequest(req, options = {}) {
  const { jwtSecret, getUserById } = options;
  const token = readAuthToken(req);
  if (!token) return "free";

  const secret = resolveJwtSecret(jwtSecret);
  if (!secret) return "free";

  try {
    const decoded = jwt.verify(token, secret);
    const tokenPlan = normalizeUserPlan(decoded.plan);
    if (tokenPlan === "pro" || tokenPlan === "max") return tokenPlan;

    if (typeof getUserById === "function" && decoded.id) {
      const user = await getUserById(decoded.id);
      if (user) return normalizeUserPlan(user.plan);
    }

    return tokenPlan;
  } catch {
    return "free";
  }
}

function planIncludesPro(plan) {
  const p = normalizeUserPlan(plan);
  return p === "pro" || p === "max";
}

function planIncludesMax(plan) {
  return normalizeUserPlan(plan) === "max";
}

/** Dev/demo: skip Pro + Max billing checks (never enable in production). */
export function paidSearchTiersUnlockedByEnv(env = process.env) {
  const raw = String(env.AE_UNLOCK_PAID_SEARCH_TIERS || "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export function proAccessError(plan) {
  if (planIncludesPro(plan)) return null;
  return {
    status: 403,
    code: "PRO_REQUIRED",
    message:
      "Pro search requires a Pro or Max subscription. Upgrade to unlock more sources and longer memory.",
  };
}

export function agentAccessError(plan) {
  if (planIncludesMax(plan)) return null;
  return {
    status: 403,
    code: "MAX_REQUIRED",
    message:
      "Deep Search (Max) requires a Max subscription. Pro includes Standard and Pro modes only.",
  };
}
