import jwt from "jsonwebtoken";
import { normalizeUserPlan } from "./userStore.js";

function readJwtSecret() {
  const secret = process.env.JWT_SECRET?.trim();
  return secret || "";
}

/** Read user plan from X-AE-Auth JWT. Guests / invalid tokens → free. */
export function resolveRequestUserPlan(req) {
  const header =
    req.headers["x-ae-auth"] ||
    req.headers["X-AE-Auth"] ||
    "";
  const token = String(header).replace(/^Bearer\s+/i, "").trim();
  if (!token) return "free";

  const secret = readJwtSecret();
  if (!secret) return "free";

  try {
    const decoded = jwt.verify(token, secret);
    return normalizeUserPlan(decoded.plan);
  } catch {
    return "free";
  }
}

export function agentAccessError(plan) {
  if (plan === "premium") return null;
  return {
    status: 403,
    code: "PREMIUM_REQUIRED",
    message:
      "Deep Research (Agent API) requires Premium. Upgrade from the sidebar to unlock advanced search.",
  };
}
