/**
 * Third-party Advanced Energy conversation history.
 *
 *   POST /api/advanced-energy/conversations
 *   GET  /api/advanced-energy/conversations
 *
 * Header: x-ae-history-key: <AE_HISTORY_API_KEY>
 *
 * By user and dates:
 *   { "email": "user@example.com", "from": "2026-12-01", "to": "2026-12-08" }
 *
 * By one thread (dates optional; when set, only turns in that window):
 *   { "session_id": "sess_..." }
 */
import { createHistoryHandler } from "../history/aeConversationHistory.js";
import {
  findUserByEmail,
  findUserById,
  getSession,
  listSessions,
} from "../history/aeConversationStore.js";

export function registerAeConversationHistoryRoutes(app) {
  const handler = createHistoryHandler({
    findUserByEmail,
    findUserById,
    listSessions,
    getSession,
  });
  app.post("/api/advanced-energy/conversations", handler);
  app.get("/api/advanced-energy/conversations", handler);
}
