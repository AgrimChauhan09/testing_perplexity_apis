/** User persistence shared by Express routes and the Perplexity proxy. */

let usersCollection = null;

const inMemoryUsers = new Map();

export function initUserStore(collection) {
  usersCollection = collection || null;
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
