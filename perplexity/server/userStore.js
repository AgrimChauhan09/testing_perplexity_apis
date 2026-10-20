/** User persistence shared by Express routes and the Perplexity proxy. */

import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const USERS_FILE = path.resolve(__dirname, "data", "ae_users.json");

let usersCollection = null;

const inMemoryUsers = new Map();

export function initUserStore(collection) {
  usersCollection = collection || null;
}

/** Load disk-backed users so auth works when Chroma is down or after a restart. */
export async function bootstrapUserStore() {
  try {
    const raw = await fs.readFile(USERS_FILE, "utf8");
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return;
    for (const user of list) {
      const email = String(user?.email || "").toLowerCase().trim();
      if (!email || !user.passwordHash) continue;
      inMemoryUsers.set(email, {
        ...user,
        email,
        plan: normalizeUserPlan(user.plan),
      });
    }
    if (list.length) {
      console.log(`[userStore] Loaded ${inMemoryUsers.size} user(s) from local disk fallback.`);
    }
  } catch (err) {
    if (err?.code !== "ENOENT") {
      console.warn("[userStore] Could not load local users file:", err.message);
    }
  }
}

async function persistUsersToDisk() {
  try {
    await fs.mkdir(path.dirname(USERS_FILE), { recursive: true });
    const payload = [...inMemoryUsers.values()].map((u) => ({
      id: u.id,
      email: u.email,
      passwordHash: u.passwordHash,
      firstName: u.firstName || "",
      lastName: u.lastName || "",
      plan: normalizeUserPlan(u.plan),
      createdAt: u.createdAt,
    }));
    await fs.writeFile(USERS_FILE, JSON.stringify(payload, null, 2), "utf8");
  } catch (err) {
    console.warn("[userStore] Could not persist users to disk:", err.message);
  }
}

export function normalizeUserPlan(plan) {
  const v = String(plan || "free").trim().toLowerCase();
  if (v === "max" || v === "premium") return "max";
  if (v === "pro") return "pro";
  return "free";
}

export function publicUserFields(user) {
  if (!user) return null;
  return {
    id: user.id,
    email: user.email,
    firstName: user.firstName || "",
    lastName: user.lastName || "",
    plan: normalizeUserPlan(user.plan),
    createdAt: user.createdAt,
  };
}

function userFromChromaRecord(id, meta = {}) {
  return {
    id,
    email: meta.email,
    passwordHash: meta.passwordHash,
    firstName: meta.firstName || "",
    lastName: meta.lastName || "",
    plan: normalizeUserPlan(meta.plan),
    createdAt: meta.createdAt,
  };
}

export async function getUserByEmail(email) {
  const normalizedEmail = email.toLowerCase().trim();
  if (usersCollection) {
    try {
      const res = await usersCollection.get({
        where: { email: normalizedEmail },
      });
      if (res?.ids?.length) {
        return userFromChromaRecord(res.ids[0], res.metadatas[0]);
      }
    } catch (e) {
      console.warn("[userStore] Chroma query user warning:", e.message);
    }
  }
  return inMemoryUsers.get(normalizedEmail) || null;
}

export async function getUserById(userId) {
  if (!userId) return null;
  if (usersCollection) {
    try {
      const res = await usersCollection.get({ ids: [userId] });
      if (res?.ids?.length) {
        return userFromChromaRecord(res.ids[0], res.metadatas[0]);
      }
    } catch (e) {
      console.warn("[userStore] Chroma get user by id warning:", e.message);
    }
  }
  for (const user of inMemoryUsers.values()) {
    if (user.id === userId) return user;
  }
  return null;
}

export async function saveUser(user, getEmbedding) {
  const normalizedEmail = user.email.toLowerCase().trim();
  const nextUser = {
    ...user,
    email: normalizedEmail,
    plan: normalizeUserPlan(user.plan),
  };
  inMemoryUsers.set(normalizedEmail, nextUser);
  await persistUsersToDisk();

  if (usersCollection && typeof getEmbedding === "function") {
    try {
      const userEmbedding = await getEmbedding(normalizedEmail);
      if (!Array.isArray(userEmbedding) || userEmbedding.length !== 384) {
        throw new Error(
          `[ChromaDB Validation Error] Expected 384 dimensions, got ${userEmbedding ? userEmbedding.length : 0}`
        );
      }
      await usersCollection.upsert({
        ids: [nextUser.id],
        embeddings: [userEmbedding],
        metadatas: [
          {
            type: "user",
            email: normalizedEmail,
            passwordHash: nextUser.passwordHash,
            firstName: nextUser.firstName || "",
            lastName: nextUser.lastName || "",
            plan: nextUser.plan,
            createdAt: nextUser.createdAt,
          },
        ],
        documents: [normalizedEmail],
      });
    } catch (e) {
      console.error("[userStore] Chroma upsert user error:", e.message);
    }
  }

  return nextUser;
}
