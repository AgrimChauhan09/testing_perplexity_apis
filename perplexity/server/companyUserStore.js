/**
 * Per-company user accounts in MongoDB (Miller MMIC, SEI / Stackpole …).
 *
 * Each company has its OWN collection, so an account created on one site never
 * signs in on another:
 *
 *   miller_mmic_users        (client_id "miller-mmic")
 *   sei_electronics_users    (client_id "sei-electronics")
 *   litt_0259c6c4_users      (client_id "litt_0259c6c4", Littelfuse)
 *
 * Same database as the usage dashboard (USAGE_MONGODB_URI / MONGODB_URI,
 * MONGODB_DB_NAME). Advanced Energy and Rochester keep the shared user store
 * (userStore.js). Which clients use Mongo accounts: COMPANY_MONGO_USER_CLIENTS
 * (comma list, default "miller-mmic,sei-electronics,litt_0259c6c4").
 *
 * Document: { _id: userId, email (unique per collection), passwordHash,
 *             firstName, lastName, plan, clientId, createdAt, lastLoginAt }
 */
import { MongoClient } from "mongodb";
import { normalizeUserPlan } from "./userStore.js";

const DEFAULT_CLIENTS = "miller-mmic,sei-electronics,litt_0259c6c4";

let db = null;
let connecting = null;
let clientOverride = null; // tests inject a fake db
const indexed = new Set();

export function companyMongoUserClients(env = process.env) {
  return String(env.COMPANY_MONGO_USER_CLIENTS ?? DEFAULT_CLIENTS)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function usesCompanyMongoUsers(clientId, env = process.env) {
  const id = String(clientId || "").trim();
  return Boolean(id) && companyMongoUserClients(env).includes(id);
}

/** "sei-electronics" → "sei_electronics_users" (same key style as <app>_llm_usage_*). */
export function companyUsersCollectionName(clientId) {
  const key = String(clientId || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  return `${key || "company"}_users`;
}

export class CompanyUserStoreUnavailable extends Error {
  constructor(message = "Account service is temporarily unavailable. Please try again shortly.") {
    super(message);
    this.name = "CompanyUserStoreUnavailable";
  }
}

/** Tests: use an in-memory db ({ collection(name) }) instead of MongoDB. */
export function __setCompanyUserDbForTests(fakeDb) {
  clientOverride = fakeDb;
  indexed.clear();
}

async function getDb() {
  if (clientOverride) return clientOverride;
  if (db) return db;
  const uri = process.env.USAGE_MONGODB_URI || process.env.MONGODB_URI;
  if (!uri) throw new CompanyUserStoreUnavailable("Account storage is not configured (MONGODB_URI).");
  if (!connecting) {
    connecting = (async () => {
      const client = new MongoClient(uri, { serverSelectionTimeoutMS: 8000 });
      await client.connect();
      db = client.db(process.env.USAGE_MONGODB_DB_NAME || process.env.MONGODB_DB_NAME || "advanced_energy");
      console.log(`[companyUsers] MongoDB connected (${db.databaseName}: <client>_users).`);
      return db;
    })().finally(() => {
      connecting = null;
    });
  }
  try {
    return await connecting;
  } catch (err) {
    console.warn("[companyUsers] MongoDB unavailable:", err.message);
    throw new CompanyUserStoreUnavailable();
  }
}

async function usersCollection(clientId) {
  const d = await getDb();
  const name = companyUsersCollectionName(clientId);
  const col = d.collection(name);
  if (!indexed.has(name) && typeof col.createIndex === "function") {
    indexed.add(name);
    col.createIndex({ email: 1 }, { unique: true }).catch((err) => {
      indexed.delete(name);
      console.warn(`[companyUsers] index create failed on ${name}:`, err.message);
    });
  }
  return col;
}

function fromDoc(doc) {
  if (!doc) return null;
  return {
    id: doc._id,
    email: doc.email,
    passwordHash: doc.passwordHash,
    firstName: doc.firstName || "",
    lastName: doc.lastName || "",
    plan: normalizeUserPlan(doc.plan),
    clientId: doc.clientId,
    createdAt: doc.createdAt,
  };
}

const normEmail = (email) => String(email || "").toLowerCase().trim();

export async function getCompanyUserByEmail(clientId, email) {
  const col = await usersCollection(clientId);
  return fromDoc(await col.findOne({ email: normEmail(email) }));
}

export async function getCompanyUserById(clientId, userId) {
  if (!userId) return null;
  const col = await usersCollection(clientId);
  return fromDoc(await col.findOne({ _id: String(userId) }));
}

/**
 * Insert a new account. Returns { user } or { duplicate: true } when the email
 * is already registered in this company's collection.
 */
export async function createCompanyUser(clientId, user) {
  const col = await usersCollection(clientId);
  const doc = {
    _id: String(user.id),
    email: normEmail(user.email),
    passwordHash: user.passwordHash,
    firstName: String(user.firstName || "").trim(),
    lastName: String(user.lastName || "").trim(),
    plan: normalizeUserPlan(user.plan),
    clientId,
    createdAt: user.createdAt || Date.now(),
    ...(user.migratedFrom ? { migratedFrom: user.migratedFrom } : {}),
  };
  try {
    await col.insertOne(doc);
  } catch (err) {
    if (err?.code === 11000) return { duplicate: true };
    throw err;
  }
  return { user: fromDoc(doc) };
}

export async function touchCompanyUserLogin(clientId, userId) {
  try {
    const col = await usersCollection(clientId);
    await col.updateOne({ _id: String(userId) }, { $set: { lastLoginAt: Date.now() } });
  } catch (err) {
    console.warn("[companyUsers] lastLoginAt update failed:", err.message);
  }
}

export async function updateCompanyUserPlan(clientId, userId, plan) {
  const col = await usersCollection(clientId);
  await col.updateOne({ _id: String(userId) }, { $set: { plan: normalizeUserPlan(plan) } });
  return getCompanyUserById(clientId, userId);
}

/* ------------------------------------------------------------------------- */
/* Chat threads for the same company sites (Miller, SEI, Littelfuse …).       */
/*                                                                           */
/* One Mongo document per thread in <client>_sessions (same database as the  */
/* accounts), so a thread saved locally is there after a deploy and at the   */
/* next sign-in. Chroma *_sessions is only a fallback for older data.        */
/* ------------------------------------------------------------------------- */

/** "miller-mmic" → "miller_mmic_sessions". */
export function companySessionsCollectionName(clientId) {
  return companyUsersCollectionName(clientId).replace(/_users$/, "_sessions");
}

const sessionsIndexed = new Set();

async function sessionsCollection(clientId) {
  const d = await getDb();
  const name = companySessionsCollectionName(clientId);
  const col = d.collection(name);
  if (!sessionsIndexed.has(name) && typeof col.createIndex === "function") {
    sessionsIndexed.add(name);
    col.createIndex({ userId: 1, createdAt: -1 }).catch((err) => {
      sessionsIndexed.delete(name);
      console.warn(`[companySessions] index create failed on ${name}:`, err.message);
    });
  }
  return col;
}

function sessionDocId(userId, sessionId) {
  return `${String(userId)}::${String(sessionId)}`;
}

function sessionFromDoc(doc) {
  return {
    id: doc.sessionId,
    userId: doc.userId,
    title: doc.title || "Untitled project",
    createdAt: Number(doc.createdAt) || Date.now(),
    pinned: Boolean(doc.pinned),
    messages: Array.isArray(doc.messages) ? doc.messages : [],
  };
}

/** Upsert one thread ({ id, title, createdAt, pinned, messages }) for a user. */
export async function saveCompanySessionMongo(clientId, userId, session) {
  const col = await sessionsCollection(clientId);
  const messages = Array.isArray(session?.messages) ? session.messages : [];
  const doc = {
    sessionId: String(session.id),
    userId: String(userId),
    clientId,
    title: String(session?.title || "Untitled project").slice(0, 200),
    createdAt: Number(session?.createdAt) || Date.now(),
    pinned: Boolean(session?.pinned),
    messages,
    updatedAt: Date.now(),
  };
  const _id = sessionDocId(userId, doc.sessionId);
  try {
    await col.replaceOne({ _id }, doc, { upsert: true });
  } catch (err) {
    // Mongo's 16 MB document limit: keep every answer, drop sources/related.
    if (!/too large|BSONObjectTooLarge|16793600/i.test(String(err?.message || "")) && err?.code !== 10334) throw err;
    doc.messages = messages.map((m) => ({ ...m, sources: [], related: [] }));
    await col.replaceOne({ _id }, doc, { upsert: true });
  }
  return sessionFromDoc(doc);
}

export async function loadCompanySessionsMongo(clientId, userId) {
  const col = await sessionsCollection(clientId);
  const docs = await col.find({ userId: String(userId) }).sort({ createdAt: -1 }).toArray();
  return docs.map(sessionFromDoc);
}

export async function deleteCompanySessionMongo(clientId, userId, sessionId) {
  const col = await sessionsCollection(clientId);
  await col.deleteOne({ _id: sessionDocId(userId, sessionId) });
}
