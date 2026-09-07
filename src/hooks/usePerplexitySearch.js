import { useState, useEffect, useCallback } from "react";
import { askPerplexityApi } from "../services/perplexityApi";
import { parseProductResults } from "../utils/parseProductResults";

const STORAGE_KEY = "ae_deep_search_sessions_v1";
const SHARE_SESSION_PARAM = "s";
const SHARE_TURN_PARAM = "t";

// Guest limit configuration
export const GUEST_QUESTION_LIMIT = 100; 
const GUEST_COUNT_KEY = "ae_guest_question_count";
const AUTH_TOKEN_KEY = "ae_auth_token";
const USER_EMAIL_KEY = "ae_user_email";
const USER_PLAN_KEY = "ae_user_plan";
const SEARCH_MODE_KEY = "ae_search_mode";

function normalizeSearchMode(mode) {
  return mode === "agent" ? "agent" : "sonar";
}

function normalizeUserPlan(plan) {
  return plan === "premium" ? "premium" : "free";
}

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

function truncateTitle(queryText, maxLength = 120) {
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
  const [collapsedProjectIds, setCollapsedProjectIds] = useState(() => new Set());
  const [token, setToken] = useState(() => localStorage.getItem(AUTH_TOKEN_KEY) || "");
  const [userEmail, setUserEmail] = useState(() => localStorage.getItem(USER_EMAIL_KEY) || "");
  const [userPlan, setUserPlan] = useState(() =>
    normalizeUserPlan(localStorage.getItem(USER_PLAN_KEY) || "free")
  );
  const [searchMode, setSearchModeState] = useState(() =>
    normalizeSearchMode(localStorage.getItem(SEARCH_MODE_KEY) || "sonar")
  );
  const [showAuthModal, setShowAuthModal] = useState(false);
  const [showUpgradeModal, setShowUpgradeModal] = useState(false);
  const [upgradeGuestHint, setUpgradeGuestHint] = useState(false);
  const [upgrading, setUpgrading] = useState(false);
  const [pendingQuery, setPendingQuery] = useState(null);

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
  const [streamingTurn, setStreamingTurn] = useState(null);

  // Sync sessions to localStorage whenever they change
  useEffect(() => {
    saveSessionsToStorage(sessions);
  }, [sessions]);

  // Fetch backend sessions when logged in
  const fetchBackendSessions = useCallback(async (authToken) => {
    const currentToken = authToken || localStorage.getItem(AUTH_TOKEN_KEY);
    if (!currentToken) return;

    try {
      const res = await fetch("/api/sessions", {
        headers: {
          Authorization: `Bearer ${currentToken}`,
        },
      });
      if (!res.ok) return;
      const data = await res.json();
      if (Array.isArray(data.sessions)) {
        setSessions((prevLocal) => {
          const map = new Map();
          prevLocal.forEach((s) => map.set(s.id, s));
          data.sessions.forEach((s) => {
            const local = map.get(s.id);
            map.set(s.id, {
              ...s,
              pinned: Boolean(s.pinned ?? local?.pinned),
            });
          });
          const merged = Array.from(map.values());
          merged.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
          return merged;
        });
      }
    } catch (err) {
      console.error("[usePerplexitySearch] Error fetching backend sessions:", err);
    }
  }, []);

  useEffect(() => {
    if (token) {
      fetchBackendSessions(token);
    }
  }, [token, fetchBackendSessions]);

  const refreshUserPlan = useCallback(async (authToken) => {
    const currentToken = authToken || localStorage.getItem(AUTH_TOKEN_KEY);
    if (!currentToken) {
      setUserPlan("free");
      localStorage.setItem(USER_PLAN_KEY, "free");
      return "free";
    }

    try {
      const res = await fetch("/api/auth/me", {
        headers: { Authorization: `Bearer ${currentToken}` },
      });
      if (!res.ok) return normalizeUserPlan(userPlan);
      const data = await res.json();
      const plan = normalizeUserPlan(data.user?.plan);
      setUserPlan(plan);
      localStorage.setItem(USER_PLAN_KEY, plan);
      return plan;
    } catch (err) {
      console.error("[usePerplexitySearch] Failed to refresh user plan:", err);
      return normalizeUserPlan(userPlan);
    }
  }, [userPlan]);

  useEffect(() => {
    if (token) refreshUserPlan(token);
    else {
      setUserPlan("free");
      localStorage.setItem(USER_PLAN_KEY, "free");
    }
  }, [token, refreshUserPlan]);

  useEffect(() => {
    if (userPlan !== "premium" && searchMode === "agent") {
      setSearchModeState("sonar");
      localStorage.setItem(SEARCH_MODE_KEY, "sonar");
    }
  }, [userPlan, searchMode]);

  const setSearchMode = useCallback(
    (mode) => {
      const nextMode = normalizeSearchMode(mode);
      if (nextMode === "agent" && userPlan !== "premium") {
        setUpgradeGuestHint(!token);
        setShowUpgradeModal(true);
        return;
      }
      setSearchModeState(nextMode);
      localStorage.setItem(SEARCH_MODE_KEY, nextMode);
    },
    [token, userPlan]
  );

  const requestUpgrade = useCallback(
    (guestHint = false) => {
      if (guestHint || !token) {
        setUpgradeGuestHint(true);
        setShowUpgradeModal(true);
        return;
      }
      setUpgradeGuestHint(false);
      setShowUpgradeModal(true);
    },
    [token]
  );

  const demoUpgradeToPremium = useCallback(async () => {
    const currentToken = localStorage.getItem(AUTH_TOKEN_KEY);
    if (!currentToken) {
      setUpgradeGuestHint(true);
      setShowAuthModal(true);
      setShowUpgradeModal(false);
      return;
    }

    setUpgrading(true);
    try {
      const res = await fetch("/api/billing/demo-upgrade", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${currentToken}`,
        },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || "Upgrade failed");
      }
      if (data.token) {
        localStorage.setItem(AUTH_TOKEN_KEY, data.token);
        setToken(data.token);
      }
      const plan = normalizeUserPlan(data.user?.plan);
      setUserPlan(plan);
      localStorage.setItem(USER_PLAN_KEY, plan);
      setShowUpgradeModal(false);
      setSearchModeState("agent");
      localStorage.setItem(SEARCH_MODE_KEY, "agent");
    } catch (err) {
      console.error("[usePerplexitySearch] Demo upgrade failed:", err);
      setError(err);
    } finally {
      setUpgrading(false);
    }
  }, []);

  const saveSessionToBackend = useCallback(async (sessionToSave) => {
    const currentToken = localStorage.getItem(AUTH_TOKEN_KEY);
    if (!currentToken || !sessionToSave) return;
    try {
      console.log(
        "[usePerplexitySearch] Saving session to backend ChromaDB:",
        sessionToSave.id,
        "messages:",
        sessionToSave.messages?.length
      );
      await fetch("/api/sessions/save", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${currentToken}`,
        },
        body: JSON.stringify({ session: sessionToSave }),
      });
    } catch (e) {
      console.error("[usePerplexitySearch] Failed to save session to backend:", e);
    }
  }, []);

  const deleteSessionFromBackend = useCallback(async (sessionId) => {
    const currentToken = localStorage.getItem(AUTH_TOKEN_KEY);
    if (!currentToken || !sessionId) return;
    try {
      await fetch(`/api/sessions/${sessionId}`, {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${currentToken}`,
        },
      });
    } catch (e) {
      console.error("[usePerplexitySearch] Failed to delete session from backend:", e);
    }
  }, []);

  const activeSessionFull = sessions.find((s) => s.id === activeSessionId) || null;
  let activeSession = activeSessionFull
    ? {
        ...activeSessionFull,
        messages:
          activeTurnCount == null
            ? activeSessionFull.messages
            : activeSessionFull.messages.slice(0, activeTurnCount),
      }
    : null;

  if (streamingTurn && streamingTurn.sessionId === activeSessionId && activeTurnCount == null) {
    const streamMsg = {
      id: streamingTurn.id,
      query: streamingTurn.query,
      answer: streamingTurn.text,
      sources: [],
      relatedQuestions: [],
      streaming: true,
      timestamp: streamingTurn.timestamp,
      searchMode: streamingTurn.searchMode || searchMode,
    };
    if (activeSession) {
      activeSession = {
        ...activeSession,
        messages: [...(activeSession.messages || []), streamMsg],
      };
    } else {
      // First query: session is not in state yet — still show the live turn.
      activeSession = {
        id: streamingTurn.sessionId,
        title: truncateTitle(streamingTurn.query),
        createdAt: streamingTurn.timestamp,
        messages: [streamMsg],
        pinned: false,
      };
    }
  }

  const createSession = useCallback(
    (title) => {
      const unused = sessions.find((s) => !(s.messages || []).length);
      if (unused) {
        const nextTitle = title?.trim();
        if (nextTitle && nextTitle !== unused.title) {
          const renamed = { ...unused, title: nextTitle };
          setSessions((prev) => prev.map((s) => (s.id === unused.id ? renamed : s)));
          saveSessionToBackend(renamed);
        }
        setActiveSessionId(unused.id);
        setActiveTurnCount(null);
        setError(null);
        return unused.id;
      }

      const newSessionId = `sess_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const newSession = {
        id: newSessionId,
        title: title?.trim() || "New Project",
        createdAt: Date.now(),
        directLineSession: null,
        messages: [],
        pinned: false,
      };
      setSessions((prev) => [newSession, ...prev]);
      setActiveSessionId(newSessionId);
      setActiveTurnCount(null);
      setError(null);
      saveSessionToBackend(newSession);
      return newSessionId;
    },
    [saveSessionToBackend, sessions]
  );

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

  const selectTurn = useCallback((sessionId, turnIndex) => {
    setActiveSessionId(sessionId);
    setActiveTurnCount(turnIndex + 1);
    setError(null);
  }, []);

  const deleteSession = useCallback(
    (sessionId, e) => {
      if (e && e.stopPropagation) e.stopPropagation();
      setSessions((prevSessions) => {
        const remaining = prevSessions.filter((s) => s.id !== sessionId);
        setActiveSessionId((currentActiveId) => {
          if (currentActiveId === sessionId) {
            return remaining.length > 0 ? remaining[0].id : null;
          }
          return currentActiveId;
        });
        return remaining;
      });
      deleteSessionFromBackend(sessionId);
    },
    [deleteSessionFromBackend]
  );

  const renameSession = useCallback(
    (sessionId, title) => {
      const nextTitle = (title || "").trim();
      if (!sessionId || !nextTitle) return;
      setSessions((prev) => {
        const updated = prev.map((session) => {
          if (session.id !== sessionId) return session;
          const next = { ...session, title: nextTitle };
          saveSessionToBackend(next);
          return next;
        });
        return updated;
      });
    },
    [saveSessionToBackend]
  );

  const togglePinSession = useCallback(
    (sessionId) => {
      if (!sessionId) return;
      setSessions((prev) => {
        const updated = prev.map((session) => {
          if (session.id !== sessionId) return session;
          const next = { ...session, pinned: !session.pinned };
          saveSessionToBackend(next);
          return next;
        });
        return updated;
      });
    },
    [saveSessionToBackend]
  );

  const getShareUrl = useCallback((sessionId, turnIndex) => {
    const url = new URL(window.location.href);
    url.search = "";
    url.searchParams.set(SHARE_SESSION_PARAM, sessionId);
    url.searchParams.set(SHARE_TURN_PARAM, String(turnIndex));
    return url.toString();
  }, []);

  const setTurnFeedback = useCallback(
    (turn, feedback) => {
      setSessions((prev) => {
        const updated = prev.map((session) => {
          const idx = (session.messages || []).findIndex((m) => m.id === turn.id);
          if (idx === -1) return session;
          const updatedMessages = [...session.messages];
          updatedMessages[idx] = { ...updatedMessages[idx], feedback };
          const newSess = { ...session, messages: updatedMessages };
          saveSessionToBackend(newSess);
          return newSess;
        });
        return updated;
      });
    },
    [saveSessionToBackend]
  );

  const submitQuery = useCallback(
    async (queryText, options = {}) => {
      const trimmed = queryText?.trim();
      if (!trimmed || loading) return;

      const token = localStorage.getItem(AUTH_TOKEN_KEY);
      const isLoggedIn = !!token;
      const activeSearchMode = normalizeSearchMode(options.searchMode || searchMode);

      if (activeSearchMode === "agent" && userPlan !== "premium") {
        setUpgradeGuestHint(!isLoggedIn);
        setShowUpgradeModal(true);
        return;
      }

      // Guest user limit check (completely skipped for logged-in users)
      if (!isLoggedIn) {
        const rawCount = localStorage.getItem(GUEST_COUNT_KEY);
        const currentCount = rawCount ? parseInt(rawCount, 10) : 0;

        if (currentCount >= GUEST_QUESTION_LIMIT) {
          setPendingQuery({ queryText, options });
          setShowAuthModal(true);
          return;
        }
        localStorage.setItem(GUEST_COUNT_KEY, String(currentCount + 1));
      }

      setLoading(true);
      setError(null);

      let targetSessionId = activeSessionId;
      let existingSession = sessions.find((s) => s.id === targetSessionId);
      const isExistingEmpty = existingSession && (!existingSession.messages || existingSession.messages.length === 0);

      if (!targetSessionId || !existingSession) {
        targetSessionId = `sess_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
        existingSession = {
          id: targetSessionId,
          title: truncateTitle(trimmed),
          createdAt: Date.now(),
          directLineSession: null,
          messages: [],
          pinned: false,
        };
        // Insert immediately so the first query can stream instead of freezing.
        setSessions((prev) => [existingSession, ...prev.filter((s) => s.id !== targetSessionId)]);
      } else if (isExistingEmpty) {
        existingSession = {
          ...existingSession,
          title: truncateTitle(trimmed),
        };
        setSessions((prev) =>
          prev.map((s) => (s.id === targetSessionId ? existingSession : s))
        );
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
        searchMode: activeSearchMode,
      });

      try {
        console.log(
          `[usePerplexitySearch] Querying Perplexity API (${activeSearchMode}, streaming)...`
        );
        const res = await askPerplexityApi(
          existingSession.messages || [],
          trimmed,
          (partialText) => {
            setStreamingTurn((prev) =>
              prev && prev.id === turnId ? { ...prev, text: partialText } : prev
            );
          },
          {
            searchMode: activeSearchMode,
            userToken: token || "",
          }
        );

        const durationMs = Date.now() - startedAt;
        const newTurn = {
          id: turnId,
          query: trimmed,
          answer: res.text,
          sources: res.sources || [],
          relatedQuestions: res.relatedQuestions || [],
          timestamp: startedAt,
          responseTimeMs: res.responseTimeMs || durationMs,
          fromCache: Boolean(res.fromCache),
          similarityScore: res.similarityScore || (res.fromCache ? 0.95 : 0),
          searchMode: res.searchMode || activeSearchMode,
        };

        let sessionToSave = null;

        setSessions((prev) => {
          const idx = prev.findIndex((s) => s.id === targetSessionId);
          if (idx !== -1) {
            const updated = [...prev];
            const current = updated[idx];
            const shouldRetitle = current.messages.length === 0 && current.title === "New Project";
            const sessionToUpdate = {
              ...current,
              title: shouldRetitle ? truncateTitle(trimmed) : current.title,
              messages: [...current.messages, newTurn],
            };
            updated[idx] = sessionToUpdate;
            sessionToSave = sessionToUpdate;
            return updated;
          } else {
            const newSess = {
              ...existingSession,
              messages: [newTurn],
            };
            sessionToSave = newSess;
            return [newSess, ...prev];
          }
        });

        if (!sessionToSave) {
          const current = sessions.find((s) => s.id === targetSessionId) || existingSession;
          const shouldRetitle = current.messages?.length === 0 && current.title === "New Project";
          sessionToSave = {
            ...current,
            title: shouldRetitle ? truncateTitle(trimmed) : current.title,
            messages: [...(current.messages || []), newTurn],
          };
        }

        // Logged-in user: save to ChromaDB immediately after getting answer
        if (isLoggedIn && sessionToSave) {
          await saveSessionToBackend(sessionToSave);
        }

        setStreamingTurn(null);
      } catch (err) {
        console.error("[usePerplexitySearch] Search failed:", err);
        setError(err);
        setStreamingTurn(null);
      } finally {
        setLoading(false);
      }
    },
    [activeSessionId, loading, saveSessionToBackend, searchMode, sessions, userPlan]
  );

  const handleAuthSuccess = useCallback(
    async (authData) => {
      const newToken = authData.token;
      const newEmail = authData.user?.email || "";
      const newPlan = normalizeUserPlan(authData.user?.plan);
      setToken(newToken);
      setUserEmail(newEmail);
      setUserPlan(newPlan);
      localStorage.setItem(USER_PLAN_KEY, newPlan);

      // Migrate guest chat history (only non-empty sessions)
      const localSessions = loadSavedSessions().filter((s) => s.messages && s.messages.length > 0);
      if (localSessions.length > 0) {
        for (const sess of localSessions) {
          try {
            await fetch("/api/sessions/save", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${newToken}`,
              },
              body: JSON.stringify({ session: sess }),
            });
          } catch (e) {
            console.error("[usePerplexitySearch] Migration error for session:", sess.id, e);
          }
        }
      }

      // Clear guest question count
      localStorage.removeItem(GUEST_COUNT_KEY);

      // Fetch fresh sessions from backend
      await fetchBackendSessions(newToken);
      await refreshUserPlan(newToken);

      // Close modal
      setShowAuthModal(false);

      // Auto-submit pending query if guest limit was hit
      if (pendingQuery?.queryText) {
        const { queryText, options } = pendingQuery;
        setPendingQuery(null);
        setTimeout(() => {
          submitQuery(queryText, options);
        }, 100);
      }
    },
    [fetchBackendSessions, pendingQuery, refreshUserPlan, submitQuery]
  );

  const logout = useCallback(() => {
    localStorage.removeItem(AUTH_TOKEN_KEY);
    localStorage.removeItem(USER_EMAIL_KEY);
    localStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(GUEST_COUNT_KEY);
    localStorage.removeItem(USER_PLAN_KEY);
    localStorage.removeItem(SEARCH_MODE_KEY);
    setToken("");
    setUserEmail("");
    setUserPlan("free");
    setSearchModeState("sonar");

    setSessions([]);
    setActiveSessionId(null);
    setActiveTurnCount(null);
    setError(null);
  }, []);

  const moveTurnToProject = useCallback(
    async (_turn, projectName, sourceSessionId) => {
      const title = (projectName || "").trim();
      if (!title) {
        return { ok: false, error: "Project name is required." };
      }
      if (!sourceSessionId) {
        return { ok: false, error: "No active session to rename." };
      }

      const sourceSession = sessions.find((s) => s.id === sourceSessionId);
      if (!sourceSession) {
        return { ok: false, error: "Session not found." };
      }

      if (sourceSession.title.trim().toLowerCase() === title.toLowerCase()) {
        return {
          ok: true,
          sessionId: sourceSessionId,
          title: sourceSession.title,
          alreadySaved: true,
        };
      }

      const nameTaken = sessions.some(
        (s) => s.id !== sourceSessionId && s.title.trim().toLowerCase() === title.toLowerCase()
      );
      if (nameTaken) {
        return { ok: false, error: "A project with this name already exists." };
      }

      const updatedSession = { ...sourceSession, title };
      setSessions((prev) =>
        prev.map((s) => (s.id === sourceSessionId ? updatedSession : s))
      );
      await saveSessionToBackend(updatedSession);

      return {
        ok: true,
        sessionId: sourceSessionId,
        title,
        alreadySaved: false,
      };
    },
    [saveSessionToBackend, sessions]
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
    renameSession,
    togglePinSession,
    moveTurnToProject,
    submitQuery,
    setTurnFeedback,
    getShareUrl,
    token,
    userEmail,
    userPlan,
    searchMode,
    setSearchMode,
    showAuthModal,
    showUpgradeModal,
    setShowUpgradeModal,
    upgradeGuestHint,
    upgrading,
    requestUpgrade,
    demoUpgradeToPremium,
    setShowAuthModal,
    handleAuthSuccess,
    logout,
    clearError: () => setError(null),
  };
}