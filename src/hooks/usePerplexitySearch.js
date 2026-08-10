import { useState, useEffect, useCallback } from "react";
import { askPerplexityApi } from "../services/perplexityApi";
import { parseProductResults } from "../utils/parseProductResults";

const STORAGE_KEY = "ae_deep_search_sessions_v1";
const SHARE_SESSION_PARAM = "s";
const SHARE_TURN_PARAM = "t";

function loadSavedSessions() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    console.error("[useDeepSearch] Error loading sessions from localStorage:", e);
    return [];
  }
}

function saveSessionsToStorage(sessions) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(sessions));
  } catch (e) {
    console.error("[useDeepSearch] Error saving sessions to localStorage:", e);
  }
}

function isAeUrl(urlStr) {
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    return host === "advancedenergy.com" || host.endsWith(".advancedenergy.com");
  } catch (e) {
    return false;
  }
}

function cleanTitleFromUrl(urlStr) {
  try {
    const parsed = new URL(urlStr);
    let pathname = parsed.pathname.replace(/\/$/, "");
    const parts = pathname.split("/").filter(Boolean);
    if (parts.length > 0) {
      const lastPart = parts[parts.length - 1];
      return (
        lastPart
          .replace(/[-_]/g, " ")
          .replace(/\.html?$/i, "")
          .replace(/\b\w/g, (c) => c.toUpperCase()) || "Advanced Energy Page"
      );
    }
  } catch (e) {}
  return "Advanced Energy Document";
}

function stripRawUrlsFromText(text) {
  if (!text) return "";
  let cleaned = text.replace(/\(\s*https?:\/\/[^\s)]+\s*\)/g, "");
  cleaned = cleaned.replace(/(?<!\]\()\bhttps?:\/\/[^\s<)]+/g, "");
  return cleaned.replace(/\n{3,}/g, "\n\n").trim();
}

function truncateTitle(queryText, maxLength = 36) {
  if (!queryText) return "New Search";
  const trimmed = queryText.trim();
  if (trimmed.length <= maxLength) return trimmed;
  return trimmed.substring(0, maxLength).trim() + "…";
}

function readShareParamsFromUrl() {
  if (typeof window === "undefined") return null;
  const params = new URLSearchParams(window.location.search);
  const sessionId = params.get(SHARE_SESSION_PARAM);
  const turnIndexRaw = params.get(SHARE_TURN_PARAM);
  if (!sessionId) return null;
  const turnIndex = turnIndexRaw != null ? parseInt(turnIndexRaw, 10) : null;
  return { sessionId, turnIndex: Number.isInteger(turnIndex) ? turnIndex : null };
}

export function usePerplexitySearch() {
  const [sessions, setSessions] = useState(() => loadSavedSessions());
  // Which projects (sessions) the user has manually collapsed in the
  // sidebar. Lives here rather than in SessionListPanel's local state
  // because that component unmounts/remounts whenever hasSearched flips
  // (e.g. "New project" -> blank homepage -> first question), which would
  // otherwise silently reset every project back to expanded.
  const [collapsedProjectIds, setCollapsedProjectIds] = useState(() => new Set());

  const toggleProjectCollapsed = useCallback((sessionId) => {
    setCollapsedProjectIds((prev) => {
      const next = new Set(prev);
      if (next.has(sessionId)) {
        next.delete(sessionId);
      } else {
        next.add(sessionId);
      }
      return next;
    });
  }, []);
  const [activeSessionId, setActiveSessionId] = useState(() => {
    const shared = readShareParamsFromUrl();
    const saved = loadSavedSessions();
    if (shared && saved.some((s) => s.id === shared.sessionId)) {
      return shared.sessionId;
    }
    return saved.length > 0 ? saved[0].id : null;
  });
  // How many turns of the active session are visible (null = show all / latest).
  const [activeTurnCount, setActiveTurnCount] = useState(() => {
    const shared = readShareParamsFromUrl();
    const saved = loadSavedSessions();
    if (shared && saved.some((s) => s.id === shared.sessionId) && shared.turnIndex != null) {
      return shared.turnIndex + 1;
    }
    return null;
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  // In-flight streaming answer, kept out of `sessions`/localStorage until it
  // finishes so partial tokens never get persisted mid-stream.
  const [streamingTurn, setStreamingTurn] = useState(null); // { sessionId, id, query, text }

  // Sync sessions to localStorage whenever they change
  useEffect(() => {
    saveSessionsToStorage(sessions);
  }, [sessions]);

  const activeSessionFull = sessions.find((s) => s.id === activeSessionId) || null;
  const activeSession = activeSessionFull
    ? {
        ...activeSessionFull,
        messages:
          activeTurnCount == null
            ? activeSessionFull.messages
            : activeSessionFull.messages.slice(0, activeTurnCount),
      }
    : null;

  // Append the live-streaming turn (if any) to the tail of the active
  // session's messages so the UI shows it growing in real time.
  if (
    activeSession &&
    streamingTurn &&
    streamingTurn.sessionId === activeSessionId &&
    activeTurnCount == null
  ) {
    activeSession.messages = [
      ...activeSession.messages,
      {
        id: streamingTurn.id,
        query: streamingTurn.query,
        answer: streamingTurn.text,
        sources: [],
        relatedQuestions: [],
        streaming: true,
        timestamp: streamingTurn.timestamp,
      },
    ];
  }

  // Creates a real, empty project immediately — it shows up in the sidebar
  // and becomes active right away, rather than just clearing the selection
  // and waiting for a first question to implicitly create one.
  const createSession = useCallback((title) => {
    const newSessionId = `sess_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const newSession = {
      id: newSessionId,
      title: title?.trim() || "New Project",
      createdAt: Date.now(),
      directLineSession: null,
      messages: [],
    };
    setSessions((prev) => [newSession, ...prev]);
    setActiveSessionId(newSessionId);
    setActiveTurnCount(null);
    setError(null);
    return newSessionId;
  }, []);

  // Deselects the active project without creating anything — used by the
  // navbar/logo "clear" action to return to the marketing homepage.
  const clearActiveSession = useCallback(() => {
    setActiveSessionId(null);
    setActiveTurnCount(null);
    setError(null);
  }, []);

  const selectSession = useCallback((sessionId) => {
    setActiveSessionId(sessionId);
    setActiveTurnCount(null);
    setError(null);
  }, []);

  // Select a single turn from the flattened history — shows the thread
  // up through (and including) that turn.
  const selectTurn = useCallback((sessionId, turnIndex) => {
    setActiveSessionId(sessionId);
    setActiveTurnCount(turnIndex + 1);
    setError(null);
  }, []);

  const deleteSession = useCallback(
    (sessionId, e) => {
      if (e) e.stopPropagation();
      setSessions((prev) => prev.filter((s) => s.id !== sessionId));
      setActiveSessionId((currentActiveId) => {
        if (currentActiveId === sessionId) {
          const remaining = sessions.filter((s) => s.id !== sessionId);
          return remaining.length > 0 ? remaining[0].id : null;
        }
        return currentActiveId;
      });
    },
    [sessions]
  );

  // Builds a URL that, when opened, restores this exact session+turn.
  // Only resolves for whoever has this data in their own localStorage
  // (there's no backend), so it works for bookmarking / returning to a
  // question, and for sharing between tabs/sessions on the same browser.
  const getShareUrl = useCallback((sessionId, turnIndex) => {
    const url = new URL(window.location.href);
    url.search = "";
    url.searchParams.set(SHARE_SESSION_PARAM, sessionId);
    url.searchParams.set(SHARE_TURN_PARAM, String(turnIndex));
    return url.toString();
  }, []);

  // Persist like/disliked state onto a specific turn. `feedback` is
  // "liked" | "disliked" | null (null clears it, e.g. toggling off).
  const setTurnFeedback = useCallback((turn, feedback) => {
    setSessions((prev) =>
      prev.map((session) => {
        const idx = (session.messages || []).findIndex((m) => m.id === turn.id);
        if (idx === -1) return session;
        const updatedMessages = [...session.messages];
        updatedMessages[idx] = { ...updatedMessages[idx], feedback };
        return { ...session, messages: updatedMessages };
      })
    );
  }, []);

  const submitQuery = useCallback(
    async (queryText, options = {}) => {
      const trimmed = queryText?.trim();
      if (!trimmed || loading) return;

      setLoading(true);
      setError(null);

      let targetSessionId = activeSessionId;
      let existingSession = sessions.find((s) => s.id === targetSessionId);

      // Create new session shell if none active
      if (!targetSessionId || !existingSession) {
        targetSessionId = `sess_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
        existingSession = {
          id: targetSessionId,
          title: truncateTitle(trimmed),
          createdAt: Date.now(),
          directLineSession: null,
          messages: [],
        };
      }

      const turnId = `msg_${Date.now()}`;
      const startedAt = Date.now();

      setActiveSessionId(targetSessionId);
      setActiveTurnCount(null);
      setStreamingTurn({
        sessionId: targetSessionId,
        id: turnId,
        query: trimmed,
        text: "",
        timestamp: startedAt,
      });

      try {
        console.log("[usePerplexitySearch] Querying Perplexity API (streaming)...");
        const res = await askPerplexityApi(
          existingSession.messages || [],
          trimmed,
          (partialText) => {
            setStreamingTurn((prev) =>
              prev && prev.id === turnId ? { ...prev, text: partialText } : prev
            );
          }
        );

        const newTurn = {
          id: turnId,
          query: trimmed,
          answer: res.text,
          sources: res.sources || [],
          relatedQuestions: res.relatedQuestions || [],
          timestamp: startedAt,
        };

        // Save session update and clear the streaming placeholder together so
        // React batches them into a single commit — doing this in two separate
        // updates (e.g. clearing the placeholder in `finally`) makes the
        // message count drop then rise again a frame later, which double-fires
        // the scroll-to-bottom effect and causes a visible jump/flicker.
        setSessions((prev) => {
          const idx = prev.findIndex((s) => s.id === targetSessionId);
          if (idx !== -1) {
            const updated = [...prev];
            const current = updated[idx];
            // An empty project still carrying its default placeholder title
            // (created via "New Project" but never explicitly named) picks
            // up the first question as its title, same as Perplexity does.
            const shouldRetitle = current.messages.length === 0 && current.title === "New Project";
            const sessionToUpdate = {
              ...current,
              title: shouldRetitle ? truncateTitle(trimmed) : current.title,
              messages: [...current.messages, newTurn],
            };
            updated[idx] = sessionToUpdate;
            return updated;
          } else {
            const newSess = {
              ...existingSession,
              messages: [newTurn],
            };
            return [newSess, ...prev];
          }
        });
        setStreamingTurn(null);
      } catch (err) {
        console.error("[usePerplexitySearch] Search failed:", err);
        setError(err);
        setStreamingTurn(null);
      } finally {
        setLoading(false);
      }
    },
    [activeSessionId, loading, sessions]
  );

  return {
    sessions,
    activeSession,
    activeSessionId,
    activeTurnCount,
    collapsedProjectIds,
    toggleProjectCollapsed,
    loading,
    error,
    createSession,
    clearActiveSession,
    selectSession,
    selectTurn,
    deleteSession,
    submitQuery,
    setTurnFeedback,
    getShareUrl,
    clearError: () => setError(null),
  };
}
