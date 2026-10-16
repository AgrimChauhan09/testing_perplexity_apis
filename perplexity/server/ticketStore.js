import crypto from "crypto";
import { MongoClient } from "mongodb";

const VALID_STATUSES = new Set(["Open", "In Progress", "Resolved"]);
const memoryTickets = new Map();
let mongoClient = null;
let ticketsCollection = null;

function publicTicket(ticket) {
  return { ...ticket, _id: undefined };
}

export async function initTicketStore({ uri = process.env.MONGODB_URI, dbName = process.env.MONGODB_DB_NAME || "advanced_energy" } = {}) {
  if (!uri) {
    console.warn("[tickets] MONGODB_URI is not configured; using non-persistent in-memory tickets.");
    return { connected: false };
  }
  mongoClient = new MongoClient(uri, { serverSelectionTimeoutMS: 8000 });
  await mongoClient.connect();
  ticketsCollection = mongoClient.db(dbName).collection("support_tickets");
  await Promise.all([
    ticketsCollection.createIndex({ ticketId: 1 }, { unique: true }),
    ticketsCollection.createIndex({ status: 1, createdAt: -1 }),
    ticketsCollection.createIndex({ contactEmail: 1, createdAt: -1 }),
  ]);
  console.log(`[tickets] Connected to MongoDB database '${dbName}'.`);
  return { connected: true };
}

export function isTicketStatus(value) {
  return VALID_STATUSES.has(value);
}

export async function createTicket({ description, contactEmail, subject = "Support request", userId = null, source = "chat_widget" }) {
  const cleanDescription = String(description || "").trim();
  const cleanEmail = String(contactEmail || "").trim().toLowerCase();
  if (cleanDescription.length < 10) throw new Error("Please provide at least 10 characters describing the issue.");
  if (!/^\S+@\S+\.\S+$/.test(cleanEmail)) throw new Error("A valid contact email is required.");

  const now = new Date();
  const ticket = {
    ticketId: `AE-${now.toISOString().slice(0, 10).replace(/-/g, "")}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`,
    subject: String(subject || "Support request").trim().slice(0, 160),
    description: cleanDescription.slice(0, 5000),
    contactEmail: cleanEmail,
    userId: userId || null,
    source,
    status: "Open",
    internalNote: "",
    createdAt: now,
    updatedAt: now,
    resolvedAt: null,
  };
  if (ticketsCollection) {
    await ticketsCollection.insertOne(ticket);
  } else {
    memoryTickets.set(ticket.ticketId, ticket);
  }
  return publicTicket(ticket);
}

export async function listTickets() {
  if (ticketsCollection) {
    const tickets = await ticketsCollection.find({}).sort({ createdAt: -1 }).limit(500).toArray();
    return tickets.map(publicTicket);
  }
  return Array.from(memoryTickets.values()).sort((a, b) => b.createdAt - a.createdAt).map(publicTicket);
}

export async function updateTicket(ticketId, patch, adminEmail) {
  const next = {};
  if (patch.status != null) {
    if (!isTicketStatus(patch.status)) throw new Error("status must be Open, In Progress, or Resolved.");
    next.status = patch.status;
    next.resolvedAt = patch.status === "Resolved" ? new Date() : null;
  }
  if (patch.internalNote != null) next.internalNote = String(patch.internalNote).trim().slice(0, 3000);
  if (!Object.keys(next).length) throw new Error("No supported ticket fields were provided.");
  next.updatedAt = new Date();
  next.updatedBy = adminEmail || "admin";

  if (ticketsCollection) {
    const result = await ticketsCollection.findOneAndUpdate(
      { ticketId }, { $set: next }, { returnDocument: "after" }
    );
    if (!result) throw new Error("Ticket not found.");
    return publicTicket(result);
  }
  const current = memoryTickets.get(ticketId);
  if (!current) throw new Error("Ticket not found.");
  const updated = { ...current, ...next };
  memoryTickets.set(ticketId, updated);
  return publicTicket(updated);
}

export async function closeTicketStore() {
  await mongoClient?.close();
}
