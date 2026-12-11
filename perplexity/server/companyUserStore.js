/**
 * Per-company user accounts in Milvus (Rochester, Miller MMIC, SEI / Stackpole, Littelfuse …).
 *
 * Each company has its OWN collection, so an account created on one site never signs in
 * on another:
 *
 *   rochester_users   (client_id "rochester-electronics")
 *   miller_users      (client_id "miller-mmic")
 *   sei_users         (client_id "sei-electronics")
 *   littelfuse_users  (client_id "litt_0259c6c4")
 *
 * Advanced Energy keeps the shared account store (userStore.js → ae_users). Which clients
 * use company accounts: COMPANY_ACCOUNT_CLIENTS (comma list, default
 * "rochester-electronics,miller-mmic,sei-electronics,litt_0259c6c4").
 *
 * Row: id = userId, document = email,
 *      meta = { type: "user", email, passwordHash, firstName, lastName, plan, clientId,
 *               createdAt, lastLoginAt? , migratedFrom? }
 */
import { appCollection, appDataCollectionName, MilvusUnavailable } from "./milvusDocStore.js";
import { normalizeUserPlan } from "./userStore.js";

const DEFAULT_CLIENTS = "rochester-electronics,miller-mmic,sei-electronics,litt_0259c6c4";

export function companyAccountClients(env = process.env) {
  return String(env.COMPANY_ACCOUNT_CLIENTS ?? env.COMPANY_MONGO_USER_CLIENTS ?? DEFAULT_CLIENTS)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function usesCompanyAccounts(clientId, env = process.env) {
  const id = String(clientId || "").trim();
  return Boolean(id) && companyAccountClients(env).includes(id);
}

/** "sei-electronics" → "sei_users". */
export function companyUsersCollectionName(clientId) {
  return appDataCollectionName(clientId, "users");
}

export class CompanyUserStoreUnavailable extends Error {
  constructor(message = "Account service is temporarily unavailable. Please try again shortly.") {
    super(message);
    this.name = "CompanyUserStoreUnavailable";
  }
}

function usersCollection(clientId) {
  return appCollection(companyUsersCollectionName(clientId));
}

/** Store errors (Milvus down / not configured) become one "try again" error for the routes. */
async function guarded(fn) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof CompanyUserStoreUnavailable) throw err;
    console.warn("[companyUsers] store unavailable:", err?.message || err);
    throw new CompanyUserStoreUnavailable(
      err instanceof MilvusUnavailable ? "Account storage is not configured." : undefined
    );
  }
}

function fromRow(id, meta = {}) {
  if (!id) return null;
  return {
    id,
    email: meta.email,
    passwordHash: meta.passwordHash,
    firstName: meta.firstName || "",
    lastName: meta.lastName || "",
    plan: normalizeUserPlan(meta.plan),
    clientId: meta.clientId,
    createdAt: Number(meta.createdAt) || meta.createdAt,
  };
}

const normEmail = (email) => String(email || "").toLowerCase().trim();

async function rawById(clientId, userId) {
  const res = await usersCollection(clientId).get({ ids: [String(userId)] });
  return res.ids.length ? { id: res.ids[0], meta: res.metadatas[0] || {} } : null;
}

export async function getCompanyUserByEmail(clientId, email) {
  return guarded(async () => {
    const res = await usersCollection(clientId).get({ where: { email: normEmail(email) }, limit: 1 });
    return res.ids.length ? fromRow(res.ids[0], res.metadatas[0]) : null;
  });
}

export async function getCompanyUserById(clientId, userId) {
  if (!userId) return null;
  return guarded(async () => {
    const row = await rawById(clientId, userId);
    return row ? fromRow(row.id, row.meta) : null;
  });
}

async function writeUser(clientId, id, meta) {
  await usersCollection(clientId).upsert({ ids: [String(id)], metadatas: [meta], documents: [meta.email || ""] });
}

/**
 * Insert a new account. Returns { user } or { duplicate: true } when the email is already
 * registered in this company's collection.
 */
export async function createCompanyUser(clientId, user) {
  return guarded(async () => {
    const email = normEmail(user.email);
    const existing = await usersCollection(clientId).get({ where: { email }, limit: 1 });
    if (existing.ids.length) return { duplicate: true };
    const meta = {
      type: "user",
      email,
      passwordHash: user.passwordHash,
      firstName: String(user.firstName || "").trim(),
      lastName: String(user.lastName || "").trim(),
      plan: normalizeUserPlan(user.plan),
      clientId,
      createdAt: Number(user.createdAt) || Date.now(),
      ...(user.migratedFrom ? { migratedFrom: user.migratedFrom } : {}),
    };
    await writeUser(clientId, user.id, meta);
    return { user: fromRow(String(user.id), meta) };
  });
}

async function patchUser(clientId, userId, patch) {
  const row = await rawById(clientId, userId);
  if (!row) return null;
  const meta = { ...row.meta, ...patch };
  await writeUser(clientId, row.id, meta);
  return fromRow(row.id, meta);
}

export async function touchCompanyUserLogin(clientId, userId) {
  try {
    await patchUser(clientId, userId, { lastLoginAt: Date.now() });
  } catch (err) {
    console.warn("[companyUsers] lastLoginAt update failed:", err.message);
  }
}

export async function updateCompanyUserPlan(clientId, userId, plan) {
  return guarded(() => patchUser(clientId, userId, { plan: normalizeUserPlan(plan) }));
}
