import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { ChromaClient } from "chromadb";
import path from "path";
import { fileURLToPath } from "url";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const distPath = path.resolve(__dirname, "../dist");

const app = express();
app.use(cors());
app.use(express.json({ limit: "10mb" }));
app.use(express.static(distPath));

const PORT = process.env.SERVER_PORT || process.env.PORT || 3001;
const JWT_SECRET = process.env.JWT_SECRET || "ae_super_secret_jwt_key_2026";

let chromaClient = null;
let usersCollection = null;
let sessionsCollection = null;

async function initChroma() {
  try {
    const apiKey = process.env.CHROMA_API_KEY;
    const tenant = process.env.CHROMA_TENANT;
    const database = process.env.CHROMA_DATABASE;

    const options = {};
    if (apiKey) {
      options.host = "api.trychroma.com";
      options.ssl = true;
      options.port = 443;
      options.headers = {
        Authorization: `Bearer ${apiKey}`,
        "x-chroma-token": apiKey,
      };
    }
    if (tenant) options.tenant = tenant;
    if (database) options.database = database;

    chromaClient = new ChromaClient(options);

    usersCollection = await chromaClient.getOrCreateCollection({
      name: "ae_users",
    });
    sessionsCollection = await chromaClient.getOrCreateCollection({
      name: "ae_sessions",
    });

    console.log("[Backend] Connected to ChromaDB Cloud successfully.");
  } catch (err) {
    console.error("[Backend] Error initializing ChromaDB client (using memory fallback):", err.message);
  }
}

// Fallback in-memory storage if ChromaDB cloud credentials fail
const inMemoryUsers = new Map();
const inMemorySessions = new Map();

async function getUserByEmail(email) {
  const normalizedEmail = email.toLowerCase().trim();
  if (usersCollection) {
    try {
      const res = await usersCollection.get({
        where: { email: normalizedEmail },
      });
      if (res && res.ids && res.ids.length > 0) {
        const meta = res.metadatas[0];
        return {
          id: res.ids[0],
          email: meta.email,
          passwordHash: meta.passwordHash,
          firstName: meta.firstName || "",
          lastName: meta.lastName || "",
          createdAt: meta.createdAt,
        };
      }
    } catch (e) {
      console.warn("[Backend] Chroma query user warning:", e.message);
    }
  }
  return inMemoryUsers.get(normalizedEmail) || null;
}

async function saveUser(user) {
  const normalizedEmail = user.email.toLowerCase().trim();
  inMemoryUsers.set(normalizedEmail, user);
  if (usersCollection) {
    try {
      await usersCollection.upsert({
        ids: [user.id],
        metadatas: [
          {
            email: normalizedEmail,
            passwordHash: user.passwordHash,
            firstName: user.firstName || "",
            lastName: user.lastName || "",
            createdAt: user.createdAt,
          },
        ],
        documents: [normalizedEmail],
      });
    } catch (e) {
      console.error("[Backend] Chroma upsert user error:", e.message);
    }
  }
}

function compactMessagesForStorage(messages = [], maxBytes = 14000) {
  let json = JSON.stringify(messages);
  if (Buffer.byteLength(json, "utf8") <= maxBytes) {
    return json;
  }

  const recent = messages.map((m) => ({ ...m }));
  while (recent.length > 1 && Buffer.byteLength(JSON.stringify(recent), "utf8") > maxBytes) {
    const oldest = recent[0];
    if (oldest.answer && oldest.answer.length > 200) {
      recent[0] = { ...oldest, answer: oldest.answer.substring(0, 200) + "… [truncated]" };
    } else {
      recent.shift();
    }
  }
  return JSON.stringify(recent);
}

async function getUserSessions(userId) {
  if (sessionsCollection) {
    try {
      const res = await sessionsCollection.get({
        where: { userId: userId },
      });
      if (res && res.ids && res.ids.length > 0) {
        const items = res.ids.map((id, index) => {
          const meta = res.metadatas[index] || {};
          const doc = res.documents[index] || "[]";
          let messages = [];
          try {
            messages = typeof meta.messagesJson === "string" 
              ? JSON.parse(meta.messagesJson) 
              : (typeof doc === "string" ? JSON.parse(doc) : []);
          } catch (e) {
            messages = [];
          }
          return {
            id,
            userId: meta.userId || userId,
            title: meta.title || "Untitled project",
            createdAt: meta.createdAt ? Number(meta.createdAt) : Date.now(),
            messages,
          };
        });
        items.sort((a, b) => b.createdAt - a.createdAt);
        return items;
      }
    } catch (e) {
      console.warn("[Backend] Chroma query sessions warning:", e.message);
    }
  }
  const userMap = inMemorySessions.get(userId) || new Map();
  const items = Array.from(userMap.values());
  items.sort((a, b) => b.createdAt - a.createdAt);
  return items;
}

async function saveSession(userId, sessionData) {
  const sessionId = sessionData.id || `sess_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const title = sessionData.title || "Untitled project";
  const createdAt = sessionData.createdAt || Date.now();
  const messages = sessionData.messages || [];

  const formattedSession = {
    id: sessionId,
    userId,
    title,
    createdAt,
    messages,
  };

  let userMap = inMemorySessions.get(userId);
  if (!userMap) {
    userMap = new Map();
    inMemorySessions.set(userId, userMap);
  }
  userMap.set(sessionId, formattedSession);

  if (sessionsCollection) {
    try {
      const compactJson = compactMessagesForStorage(messages, 14000);
      await sessionsCollection.upsert({
        ids: [sessionId],
        metadatas: [
          {
            userId: userId,
            title: title.substring(0, 200),
            createdAt: String(createdAt),
          },
        ],
        documents: [compactJson],
      });
    } catch (e) {
      console.error("[Backend] Chroma upsert session error:", e.message);
    }
  }

  return formattedSession;
}

async function deleteUserSession(userId, sessionId) {
  const userMap = inMemorySessions.get(userId);
  if (userMap) {
    userMap.delete(sessionId);
  }
  if (sessionsCollection) {
    try {
      await sessionsCollection.delete({
        ids: [sessionId],
      });
    } catch (e) {
      console.error("[Backend] Chroma delete session error:", e.message);
    }
  }
}

function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Unauthorized: Missing or invalid token" });
  }
  const token = authHeader.split(" ")[1];
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
    next();
  } catch (err) {
    return res.status(401).json({ error: "Unauthorized: Invalid or expired token" });
  }
}

app.post("/api/auth/signup", async (req, res) => {
  try {
    const { email, password, firstName, lastName } = req.body || {};
    if (!email || !password || !firstName || !lastName) {
      return res.status(400).json({ error: "First name, last name, email and password are required" });
    }
    const normalizedEmail = email.toLowerCase().trim();
    if (password.length < 4) {
      return res.status(400).json({ error: "Password must be at least 4 characters long" });
    }

    const existingUser = await getUserByEmail(normalizedEmail);
    if (existingUser) {
      return res.status(400).json({ error: "User with this email already exists" });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const userId = `usr_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const newUser = {
      id: userId,
      email: normalizedEmail,
      firstName: firstName.trim(),
      lastName: lastName.trim(),
      passwordHash,
      createdAt: Date.now(),
    };

    await saveUser(newUser);

    const token = jwt.sign(
      { id: userId, email: normalizedEmail, firstName: newUser.firstName, lastName: newUser.lastName },
      JWT_SECRET,
      { expiresIn: "7d" }
    );

    return res.json({
      message: "Signup successful",
      token,
      user: { id: userId, email: normalizedEmail, firstName: newUser.firstName, lastName: newUser.lastName },
    });
  } catch (err) {
    console.error("Signup error:", err);
    return res.status(500).json({ error: "Server error during signup" });
  }
});

app.post("/api/auth/login", async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ error: "Email and password are required" });
    }
    const normalizedEmail = email.toLowerCase().trim();
    const user = await getUserByEmail(normalizedEmail);
    if (!user) {
      return res.status(401).json({ error: "Invalid email or password" });
    }

    const isMatch = await bcrypt.compare(password, user.passwordHash);
    if (!isMatch) {
      return res.status(401).json({ error: "Invalid email or password" });
    }

    const token = jwt.sign(
      { id: user.id, email: user.email, firstName: user.firstName || "", lastName: user.lastName || "" },
      JWT_SECRET,
      { expiresIn: "7d" }
    );

    return res.json({
      message: "Login successful",
      token,
      user: { id: user.id, email: user.email, firstName: user.firstName || "", lastName: user.lastName || "" },
    });
  } catch (err) {
    console.error("Login error:", err);
    return res.status(500).json({ error: "Server error during login" });
  }
});

app.get("/api/sessions", authMiddleware, async (req, res) => {
  try {
    const sessions = await getUserSessions(req.user.id);
    return res.json({ sessions });
  } catch (err) {
    console.error("Fetch sessions error:", err);
    return res.status(500).json({ error: "Failed to fetch sessions" });
  }
});

app.post("/api/sessions/save", authMiddleware, async (req, res) => {
  try {
    const { session } = req.body || {};
    if (!session) {
      return res.status(400).json({ error: "Session data required" });
    }
    const saved = await saveSession(req.user.id, session);
    return res.json({ message: "Session saved successfully", session: saved });
  } catch (err) {
    console.error("Save session error:", err);
    return res.status(500).json({ error: "Failed to save session" });
  }
});

app.delete("/api/sessions/:id", authMiddleware, async (req, res) => {
  try {
    const sessionId = req.params.id;
    await deleteUserSession(req.user.id, sessionId);
    return res.json({ message: "Session deleted successfully" });
  } catch (err) {
    console.error("Delete session error:", err);
    return res.status(500).json({ error: "Failed to delete session" });
  }
});

app.get("*path", (req, res) => {
  res.sendFile(path.resolve(distPath, "index.html"));
});

initChroma().then(() => {
  app.listen(PORT, () => {
    console.log(`[Backend] Express server running on http://localhost:${PORT}`);
  });
});
