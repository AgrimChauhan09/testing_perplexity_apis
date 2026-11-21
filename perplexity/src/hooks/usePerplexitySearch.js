import { useState, useEffect, useCallback, useRef } from "react";
import { askPerplexityApi } from "../services/perplexityApi";
import { parseProductResults } from "../utils/parseProductResults";
import { canAccessSearchMode, normalizeSearchMode } from "../constants/searchModes";
import { effectiveSearchMode } from "../constants/aeDeepResearch";
import { normalizeUserPlan, planIncludesMax, planIncludesPro } from "../constants/userPlan";
import { createSmoothReveal } from "../utils/streamDisplay";

/** Brief pause before text appears so instant replies still feel “generated”. */
const MIN_THINKING_MS = 720;

function waitUntilThinkingDone(startedAt) {
  const wait = Math.max(0, MIN_THINKING_MS - (Date.now() - startedAt));
  if (!wait) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, wait));
}

const STORAGE_KEY = "ae_deep_search_sessions_v1";
const PROJECTS_STORAGE_KEY = "ae_projects_v1";
const SHARE_SESSION_PARAM = "s";
const SHARE_TURN_PARAM = "t";

// Guest limit configuration
export const GUEST_QUESTION_LIMIT = 100;
const GUEST_COUNT_KEY = "ae_guest_question_count";
const AUTH_TOKEN_KEY = "ae_auth_token";
const USER_EMAIL_KEY = "ae_user_email";
const USER_FIRST_NAME_KEY = "ae_user_first_name";
const USER_LAST_NAME_KEY = "ae_user_last_name";
const USER_PLAN_KEY = "ae_user_plan";
const SEARCH_MODE_KEY = "ae_search_mode";

function storageScopeSuffix() {
  const token = localStorage.getItem(AUTH_TOKEN_KEY);
  const email = localStorage.getItem(USER_EMAIL_KEY);
  if (!token || !email) return "guest";
  return String(email).trim().toLowerCase().replace(/[^\w@.-]/g, "_");
}

function sessionsStorageKey() {
  return `${STORAGE_KEY}_${storageScopeSuffix()}`;
}

function dedupeSessionTurns(messages = []) {
  if (!Array.isArray(messages) || messages.length < 2) return Array.isArray(messages) ? messages : [];
  const out = [];
  const seenIds = new Set();
  for (const m of messages) {
    if (!m) continue;
    const id = String(m.id || "");
    if (id && seenIds.has(id)) continue;
    const q = String(m.query || "").trim().toLowerCase();
    const prev = out[out.length - 1];
    const pq = prev ? String(prev.query || "").trim().toLowerCase() : "";
    if (prev && q && q === pq) {
      out[out.length - 1] = { ...prev, ...m, id: prev.id || m.id };
      continue;
    }
    if (id) seenIds.add(id);
    out.push(m);
  }
  return out;
}

const LEGACY_TRUNCATION_MARK = /…\s*\[truncated\]\s*$/;

/**
 * Remote copies written by the old session compaction could hold a cut answer
 * ("… [truncated]"). When the same turn exists locally with the full text,
 * keep the local answer instead of overwriting it with the shorter copy.
 */
function keepFullerLocalAnswers(remoteMsgs = [], localMsgs = []) {
  if (!localMsgs.length) return remoteMsgs;
  const localById = new Map(localMsgs.filter((m) => m?.id).map((m) => [String(m.id), m]));
  return remoteMsgs.map((r) => {
    const l = r?.id ? localById.get(String(r.id)) : null;
    if (!l) return r;
    const ra = String(r.answer || "");
    const la = String(l.answer || "");
    if (la.length > ra.length || (LEGACY_TRUNCATION_MARK.test(ra) && la && !LEGACY_TRUNCATION_MARK.test(la))) {
      return { ...r, answer: l.answer, sources: l.sources?.length ? l.sources : r.sources };
    }
    return r;
  });
}

function normalizeSessionMessages(session) {
  if (!session || !Array.isArray(session.messages)) return session;
  return { ...session, messages: dedupeSessionTurns(session.messages) };
}

function projectsStorageKey() {
  return `${PROJECTS_STORAGE_KEY}_${storageScopeSuffix()}`;
}

function loadSavedSessions() {
  try {
    const key = sessionsStorageKey();
    let raw = localStorage.getItem(key);
    if (!raw && key.endsWith("_guest")) {
      raw = localStorage.getItem(STORAGE_KEY);
    }
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(normalizeSessionMessages) : [];
  } catch (e) {
    console.error("[useDeepSearch] Error loading sessions from localStorage:", e);
    return [];
  }
}

function saveSessionsToStorage(sessions, activeSessionId = null) {
  const key = sessionsStorageKey();
  try {
    localStorage.setItem(key, JSON.stringify(sessions));
    return;
  } catch (e) {
    /* quota exceeded: retry with a slimmer local copy below */
  }
  // Long sessions (30-40+ questions with sources) can pass the ~5 MB quota.
  // Answers are never cut: drop sources from inactive sessions first, then keep
  // only the newest sessions locally (signed-in users have the full copy on the server).
  const list = Array.isArray(sessions) ? sessions : [];
  const activeId = activeSessionId || list[0]?.id;
  const slim = list.map((s) =>
    s.id === activeId
      ? s
      : { ...s, messages: (s.messages || []).map((m) => ({ ...m, sources: [], relatedQuestions: [] })) }
  );
  for (let keep = slim.length; keep >= 1; keep = Math.floor(keep / 2)) {
    try {
      const newest = [...slim].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, keep);
      if (keep < slim.length && !newest.some((s) => s.id === activeId)) {
        const active = slim.find((s) => s.id === activeId);
        if (active) newest[newest.length - 1] = active;
      }
      localStorage.setItem(key, JSON.stringify(newest));
      console.warn(`[useDeepSearch] localStorage full: cached ${keep}/${slim.length} sessions locally (answers intact).`);
      return;
    } catch (e) {
      if (keep === 1) break;
    }
  }
  console.error("[useDeepSearch] localStorage full: could not cache sessions locally.");
}

function loadSavedProjects() {
  try {
    const key = projectsStorageKey();
    let raw = localStorage.getItem(key);
    if (!raw && key.endsWith("_guest")) {
      raw = localStorage.getItem(PROJECTS_STORAGE_KEY);
    }
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    console.error("[useDeepSearch] Error loading projects from localStorage:", e);
    return [];
  }
}

function saveProjectsToStorage(projects) {
  try {
    localStorage.setItem(projectsStorageKey(), JSON.stringify(projects));
  } catch (e) {
    console.error("[useDeepSearch] Error saving projects to localStorage:", e);
  }
}

function clearScopedChatStorage() {
  try {
    const keys = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (
        k &&
        (k.startsWith(`${STORAGE_KEY}_`) ||
          k.startsWith(`${PROJECTS_STORAGE_KEY}_`) ||
          k === STORAGE_KEY ||
          k === PROJECTS_STORAGE_KEY)
      ) {
        keys.push(k);
      }
    }
    keys.forEach((k) => localStorage.removeItem(k));
  } catch (e) {
    console.error("[useDeepSearch] Error clearing chat storage:", e);
  }
}

function truncateTitle(queryText, maxLength = 120) {
  if (!queryText) return "New Search";
  const trimmed = queryText.trim();
  if (trimmed.length <= maxLength) return trimmed;
  return trimmed.substring(0, maxLength).trim() + "…";
}

function buildProjectSessionIds(projects, sessions) {
  return projects.map((project) => {
    const linkedIds = sessions
      .filter((s) => s.projectId === project.id)
      .map((s) => s.id);
    const sessionIds = [...new Set([...(project.sessionIds || []), ...linkedIds])];
    return sessionIds.length ? { ...project, sessionIds } : project;
  });
}

function reconcileSessionProjects(projects, sessions) {
  const sessionToProject = new Map();
  projects.forEach((project) => {
    (project.sessionIds || []).forEach((sessionId) => {
      sessionToProject.set(sessionId, project.id);
    });
  });

  return sessions.map((session) => {
    const projectId = session.projectId || sessionToProject.get(session.id);
    if (!projectId) return session;
    return { ...session, projectId };
  });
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
  const [projects, setProjects] = useState(() => {
    const savedProjects = loadSavedProjects();
    const savedSessions = loadSavedSessions();
    return buildProjectSessionIds(savedProjects, savedSessions);
  });
  const [collapsedProjectIds, setCollapsedProjectIds] = useState(() => new Set());
  const [token, setToken] = useState(() => localStorage.getItem(AUTH_TOKEN_KEY) || "");
  const [userEmail, setUserEmail] = useState(() => localStorage.getItem(USER_EMAIL_KEY) || "");
  const [userFirstName, setUserFirstName] = useState(
    () => localStorage.getItem(USER_FIRST_NAME_KEY) || ""
  );
  const [userLastName, setUserLastName] = useState(
    () => localStorage.getItem(USER_LAST_NAME_KEY) || ""
  );
  const [userPlan, setUserPlan] = useState(() => {
    const storedToken = localStorage.getItem(AUTH_TOKEN_KEY);
    if (!storedToken) return "free";
    return normalizeUserPlan(localStorage.getItem(USER_PLAN_KEY) || "free");
  });
  const [searchMode, setSearchModeState] = useState(() =>
    normalizeSearchMode(localStorage.getItem(SEARCH_MODE_KEY) || "standard")
  );
  const [toolMode, setToolMode] = useState(null);
  const [showAuthModal, setShowAuthModal] = useState(false);
  const [showUpgradeModal, setShowUpgradeModal] = useState(false);
  const [upgradeGuestHint, setUpgradeGuestHint] = useState(false);
  const [upgrading, setUpgrading] = useState(false);
  const [upgradingPlan, setUpgradingPlan] = useState(null);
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
  const [activeProjectId, setActiveProjectId] = useState(null);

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
  const projectsRef = useRef(projects);
  const sessionsRef = useRef(sessions);
  projectsRef.current = projects;
  sessionsRef.current = sessions;

  // Sync sessions to localStorage whenever they change
  useEffect(() => {
    saveSessionsToStorage(sessions, activeSessionId);
  }, [sessions, activeSessionId]);

  useEffect(() => {
    saveProjectsToStorage(projects);
  }, [projects]);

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
            const remoteMsgs = Array.isArray(s.messages) ? s.messages : [];
            const localMsgs = Array.isArray(local?.messages) ? local.messages : [];
            const messages = dedupeSessionTurns(
              remoteMsgs.length >= localMsgs.length
                ? keepFullerLocalAnswers(remoteMsgs, localMsgs)
                : localMsgs
            );
            map.set(s.id, {
              ...local,
              ...s,
              messages,
              pinned: Boolean(s.pinned ?? local?.pinned),
              projectId: s.projectId ?? local?.projectId,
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

  const applyUserProfile = useCallback((user) => {
    if (!user) return;
    const plan = normalizeUserPlan(user.plan);
    const email = user.email || "";
    const firstName = user.firstName || "";
    const lastName = user.lastName || "";
    setUserPlan(plan);
    setUserEmail(email);
    setUserFirstName(firstName);
    setUserLastName(lastName);
    localStorage.setItem(USER_PLAN_KEY, plan);
    localStorage.setItem(USER_EMAIL_KEY, email);
    localStorage.setItem(USER_FIRST_NAME_KEY, firstName);
    localStorage.setItem(USER_LAST_NAME_KEY, lastName);
  }, []);

  const refreshUserPlan = useCallback(async (authToken) => {
    const currentToken = authToken || localStorage.getItem(AUTH_TOKEN_KEY);
    if (!currentToken) {
      setUserPlan("free");
      setUserFirstName("");
      setUserLastName("");
      localStorage.setItem(USER_PLAN_KEY, "free");
      localStorage.removeItem(USER_FIRST_NAME_KEY);
      localStorage.removeItem(USER_LAST_NAME_KEY);
      return "free";
    }

    try {
      const res = await fetch("/api/auth/me", {
        headers: { Authorization: `Bearer ${currentToken}` },
      });
      if (!res.ok) {
        setUserPlan("free");
        localStorage.setItem(USER_PLAN_KEY, "free");
        return "free";
      }
      const data = await res.json();
      applyUserProfile(data.user);
      return normalizeUserPlan(data.user?.plan);
    } catch (err) {
      console.error("[usePerplexitySearch] Failed to refresh user plan:", err);
      return normalizeUserPlan(userPlan);
    }
  }, [applyUserProfile, userPlan]);

  useEffect(() => {
    if (token) refreshUserPlan(token);
    else {
      setUserPlan("free");
      localStorage.setItem(USER_PLAN_KEY, "free");
    }
  }, [token, refreshUserPlan]);

  useEffect(() => {
    if (!canAccessSearchMode(searchMode, userPlan)) {
      const fallback = planIncludesMax(userPlan)
        ? "agent"
        : planIncludesPro(userPlan)
          ? "pro"
          : "standard";
      setSearchModeState(fallback);
      localStorage.setItem(SEARCH_MODE_KEY, fallback);
    }
  }, [userPlan, searchMode]);

  const setSearchMode = useCallback(
    (mode) => {
      const nextMode = normalizeSearchMode(mode);
      if (!canAccessSearchMode(nextMode, userPlan)) {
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

  const demoUpgradePlan = useCallback(async (targetPlan = "pro") => {
    const currentToken = localStorage.getItem(AUTH_TOKEN_KEY);
    if (!currentToken) {
      setUpgradeGuestHint(true);
      setShowAuthModal(true);
      setShowUpgradeModal(false);
      return;
    }

    const planKey = targetPlan === "max" ? "max" : "pro";
    setUpgrading(true);
    setUpgradingPlan(planKey);
    try {
      const res = await fetch("/api/billing/demo-upgrade", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${currentToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ plan: planKey }),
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
      const nextMode = plan === "max" ? "agent" : "pro";
      setSearchModeState(nextMode);
      localStorage.setItem(SEARCH_MODE_KEY, nextMode);
    } catch (err) {
      console.error("[usePerplexitySearch] Demo upgrade failed:", err);
      setError(err);
    } finally {
      setUpgrading(false);
      setUpgradingPlan(null);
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

  const saveProjectToBackend = useCallback(async (projectToSave) => {
    const currentToken = localStorage.getItem(AUTH_TOKEN_KEY);
    if (!currentToken || !projectToSave) return;
    try {
      await fetch("/api/workspace-projects/save", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${currentToken}`,
        },
        body: JSON.stringify({ project: projectToSave }),
      });
    } catch (e) {
      console.error("[usePerplexitySearch] Failed to save project to backend:", e);
    }
  }, []);

  const deleteProjectFromBackend = useCallback(async (projectId) => {
    const currentToken = localStorage.getItem(AUTH_TOKEN_KEY);
    if (!currentToken || !projectId) return;
    try {
      await fetch(`/api/workspace-projects/${projectId}`, {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${currentToken}`,
        },
      });
    } catch (e) {
      console.error("[usePerplexitySearch] Failed to delete project from backend:", e);
    }
  }, []);

  const fetchBackendProjects = useCallback(async (authToken) => {
    const currentToken = authToken || localStorage.getItem(AUTH_TOKEN_KEY);
    if (!currentToken) return;

    try {
      const [sessionsRes, projectsRes] = await Promise.all([
        fetch("/api/sessions", {
          headers: { Authorization: `Bearer ${currentToken}` },
        }),
        fetch("/api/workspace-projects", {
          headers: { Authorization: `Bearer ${currentToken}` },
        }),
      ]);

      let backendSessions = [];
      let backendProjects = [];

      if (sessionsRes.ok) {
        const sessionsData = await sessionsRes.json();
        backendSessions = Array.isArray(sessionsData.sessions) ? sessionsData.sessions : [];
      }
      if (projectsRes.ok) {
        const projectsData = await projectsRes.json();
        backendProjects = Array.isArray(projectsData.projects) ? projectsData.projects : [];
      }

      const projectMap = new Map();
      projectsRef.current.forEach((p) => projectMap.set(p.id, p));
      backendProjects.forEach((p) => {
        const local = projectMap.get(p.id);
        const sessionIds = Array.isArray(p.sessionIds) && p.sessionIds.length
          ? p.sessionIds
          : local?.sessionIds || [];
        projectMap.set(p.id, {
          ...local,
          ...p,
          description: p.description ?? local?.description ?? "",
          summary: p.summary ?? local?.summary ?? "",
          instructions: p.instructions ?? local?.instructions ?? "",
          sessionIds,
        });
      });

      const sessionMap = new Map();
      sessionsRef.current.forEach((s) => sessionMap.set(s.id, s));
      backendSessions.forEach((s) => {
        const local = sessionMap.get(s.id);
        const remoteMsgs = Array.isArray(s.messages) ? s.messages : [];
        const localMsgs = Array.isArray(local?.messages) ? local.messages : [];
        const messages = remoteMsgs.length >= localMsgs.length ? remoteMsgs : localMsgs;
        sessionMap.set(s.id, {
          ...local,
          ...s,
          messages,
          pinned: Boolean(s.pinned ?? local?.pinned),
          projectId: s.projectId ?? local?.projectId,
        });
      });

      let mergedProjects = Array.from(projectMap.values());
      let mergedSessions = Array.from(sessionMap.values());
      mergedSessions = reconcileSessionProjects(mergedProjects, mergedSessions);
      mergedProjects = buildProjectSessionIds(mergedProjects, mergedSessions);

      mergedProjects.sort(
        (a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0)
      );
      mergedSessions.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

      setProjects(mergedProjects);
      setSessions(mergedSessions);

      // Backfill missing links in ChromaDB for older records
      for (const project of mergedProjects) {
        const backendProject = backendProjects.find((p) => p.id === project.id);
        const backendSessionIds = backendProject?.sessionIds || [];
        if ((project.sessionIds || []).length > backendSessionIds.length) {
          saveProjectToBackend(project);
        }
      }
      for (const session of mergedSessions) {
        const backendSession = backendSessions.find((s) => s.id === session.id);
        if (session.projectId && session.projectId !== backendSession?.projectId) {
          saveSessionToBackend(session);
        }
      }
    } catch (err) {
      console.error("[usePerplexitySearch] Error syncing workspace from backend:", err);
    }
  }, [saveProjectToBackend, saveSessionToBackend]);

  useEffect(() => {
    if (token) {
      fetchBackendProjects(token);
    }
  }, [token, fetchBackendProjects]);

  const registerSessionWithProject = useCallback(
    async (projectId, sessionId) => {
      if (!projectId || !sessionId) return;
      const project = projectsRef.current.find((p) => p.id === projectId);
      if (!project) return;
      const sessionIds = [...new Set([...(project.sessionIds || []), sessionId])];
      const updatedProject = { ...project, sessionIds, updatedAt: Date.now() };
      setProjects((prev) => prev.map((p) => (p.id === projectId ? updatedProject : p)));
      await saveProjectToBackend(updatedProject);
    },
    [saveProjectToBackend]
  );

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
      toolMode: streamingTurn.toolMode || null,
    };
    if (activeSession) {
      const hasPersistedTurn = (activeSession.messages || []).some(
        (message) => message.id === streamingTurn.id
      );
      activeSession = {
        ...activeSession,
        messages: hasPersistedTurn
          ? activeSession.messages || []
          : [...(activeSession.messages || []), streamMsg],
      };
    } else {
      // First query: session is not in state yet - still show the live turn.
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
    (title, options = {}) => {
      const projectId = options.projectId || null;

      const unused = sessions.find(
        (s) => !(s.messages || []).length && (projectId ? s.projectId === projectId : !s.projectId)
      );
      if (unused) {
        const nextTitle = title?.trim();
        const renamed = {
          ...unused,
          title: nextTitle && nextTitle !== unused.title ? nextTitle : unused.title,
          projectId: projectId || unused.projectId,
        };
        if (nextTitle && nextTitle !== unused.title) {
          setSessions((prev) => prev.map((s) => (s.id === unused.id ? renamed : s)));
          saveSessionToBackend(renamed);
        } else if (projectId && unused.projectId !== projectId) {
          setSessions((prev) => prev.map((s) => (s.id === unused.id ? renamed : s)));
          saveSessionToBackend(renamed);
        }
        setActiveProjectId(projectId);
        setActiveSessionId(unused.id);
        setActiveTurnCount(null);
        setError(null);
        return unused.id;
      }

      const newSessionId = `sess_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const newSession = {
        id: newSessionId,
        title: title?.trim() || "New session",
        createdAt: Date.now(),
        directLineSession: null,
        messages: [],
        pinned: false,
        ...(projectId ? { projectId } : {}),
      };
      setSessions((prev) => [newSession, ...prev]);
      setActiveProjectId(projectId);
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
    setActiveProjectId(null);
    setActiveTurnCount(null);
    setError(null);
  }, []);

  const selectSession = useCallback((sessionId, options = {}) => {
    setActiveSessionId(sessionId);
    setActiveTurnCount(null);
    setError(null);
    if (!options.fromProject) {
      setActiveProjectId(null);
    }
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
      // Deep Research toggle ON → this query runs on Max (Agent API).
      const activeSearchMode = normalizeSearchMode(options.searchMode || effectiveSearchMode(searchMode));

      if (!canAccessSearchMode(activeSearchMode, userPlan)) {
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
      const projectIdForSession =
        options.projectId || activeProjectId || existingSession?.projectId || null;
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
          ...(projectIdForSession ? { projectId: projectIdForSession } : {}),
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
        toolMode: options.toolMode ?? toolMode,
      });

      let reveal = null;
      const latestPartialRef = { current: "" };

      try {
        console.log(
          `[usePerplexitySearch] Querying Perplexity API (${activeSearchMode}, streaming)...`
        );

        reveal = createSmoothReveal({
          onUpdate: (cleaned, stillStreaming) => {
            setStreamingTurn((prev) =>
              prev && prev.id === turnId
                ? { ...prev, text: cleaned, streaming: stillStreaming }
                : prev
            );
          },
        });

        const pushPartialToReveal = (partialText) => {
          latestPartialRef.current = partialText || "";
          if (Date.now() - startedAt >= MIN_THINKING_MS) {
            reveal.push(latestPartialRef.current);
          }
        };

        const res = await askPerplexityApi(
          existingSession.messages || [],
          trimmed,
          pushPartialToReveal,
          {
            searchMode: activeSearchMode,
            toolMode: options.toolMode ?? toolMode,
            userToken: token || "",
            sessionId: targetSessionId,
          }
        );

        await waitUntilThinkingDone(startedAt);
        const finalRaw = (res.text || latestPartialRef.current || "").trim();
        if (finalRaw) {
          reveal.push(finalRaw);
        }
        await reveal.finish();

        const durationMs = Date.now() - startedAt;
        const newTurn = {
          id: turnId,
          query: trimmed,
          answer: res.text,
          sources: res.sources || [],
          relatedQuestions: res.relatedQuestions || [],
          timestamp: startedAt,
          responseTimeMs: durationMs,
          fromCache: Boolean(res.fromCache),
          similarityScore: res.similarityScore || (res.fromCache ? 0.95 : 0),
          searchMode: res.searchMode || activeSearchMode,
          toolMode: options.toolMode ?? toolMode,
        };

        let sessionToSave = null;

        setSessions((prev) => {
          const idx = prev.findIndex((s) => s.id === targetSessionId);
          if (idx !== -1) {
            const updated = [...prev];
            const current = updated[idx];
            const shouldRetitle = current.messages.length === 0 && /^New (Project|session)$/i.test(current.title || "");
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
          const shouldRetitle = current.messages?.length === 0 && /^New (Project|session)$/i.test(current.title || "");
          sessionToSave = {
            ...current,
            title: shouldRetitle ? truncateTitle(trimmed) : current.title,
            messages: [...(current.messages || []), newTurn],
          };
        }

        setStreamingTurn(null);

        // Logged-in user: save to ChromaDB immediately after getting answer
        if (isLoggedIn && sessionToSave) {
          await saveSessionToBackend(sessionToSave);
          if (sessionToSave.projectId) {
            await registerSessionWithProject(sessionToSave.projectId, sessionToSave.id);
          }
        }
      } catch (err) {
        console.error("[usePerplexitySearch] Search failed:", err);
        reveal?.cancel();
        setError(err);
        setStreamingTurn(null);
      } finally {
        setLoading(false);
      }
    },
    [activeProjectId, activeSessionId, loading, registerSessionWithProject, saveSessionToBackend, searchMode, sessions, toolMode, userPlan]
  );

  const reloadLocalWorkspaceFromStorage = useCallback(() => {
    const savedSessions = loadSavedSessions();
    const savedProjects = buildProjectSessionIds(loadSavedProjects(), savedSessions);
    setSessions(savedSessions);
    setProjects(savedProjects);
    if (savedSessions.length) {
      setActiveSessionId((prev) =>
        prev && savedSessions.some((s) => s.id === prev) ? prev : savedSessions[0].id
      );
    }
  }, []);

  const handleAuthSuccess = useCallback(
    async (authData) => {
      const newToken = authData.token;
      const guestSessionsKey = `${STORAGE_KEY}_guest`;
      const guestProjectsKey = `${PROJECTS_STORAGE_KEY}_guest`;
      const guestSessionsRaw =
        localStorage.getItem(guestSessionsKey) || localStorage.getItem(STORAGE_KEY);
      const guestProjectsRaw =
        localStorage.getItem(guestProjectsKey) || localStorage.getItem(PROJECTS_STORAGE_KEY);

      setToken(newToken);
      localStorage.setItem(AUTH_TOKEN_KEY, newToken);
      applyUserProfile(authData.user);

      if (guestSessionsRaw && !localStorage.getItem(sessionsStorageKey())) {
        localStorage.setItem(sessionsStorageKey(), guestSessionsRaw);
      }
      if (guestProjectsRaw && !localStorage.getItem(projectsStorageKey())) {
        localStorage.setItem(projectsStorageKey(), guestProjectsRaw);
      }

      // Migrate guest chat history (only non-empty sessions)
      const allLocalSessions = loadSavedSessions();
      const localSessions = allLocalSessions.filter((s) => s.messages && s.messages.length > 0);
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

      // Migrate guest projects (with linked session ids)
      const localProjects = buildProjectSessionIds(loadSavedProjects(), allLocalSessions);
      if (localProjects.length > 0) {
        for (const proj of localProjects) {
          try {
            await fetch("/api/workspace-projects/save", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${newToken}`,
              },
              body: JSON.stringify({ project: proj }),
            });
          } catch (e) {
            console.error("[usePerplexitySearch] Migration error for project:", proj.id, e);
          }
        }
      }

      // Clear guest question count
      localStorage.removeItem(GUEST_COUNT_KEY);

      // Fetch fresh sessions and projects from backend
      await fetchBackendProjects(newToken);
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
    [applyUserProfile, fetchBackendProjects, pendingQuery, refreshUserPlan, reloadLocalWorkspaceFromStorage, submitQuery]
  );

  useEffect(() => {
    if (token && userEmail) {
      reloadLocalWorkspaceFromStorage();
    }
  }, [token, userEmail, reloadLocalWorkspaceFromStorage]);

  const logout = useCallback(() => {
    localStorage.removeItem(AUTH_TOKEN_KEY);
    localStorage.removeItem(USER_EMAIL_KEY);
    clearScopedChatStorage();
    localStorage.removeItem(GUEST_COUNT_KEY);
    localStorage.removeItem(USER_PLAN_KEY);
    localStorage.removeItem(USER_FIRST_NAME_KEY);
    localStorage.removeItem(USER_LAST_NAME_KEY);
    localStorage.removeItem(SEARCH_MODE_KEY);
    setToken("");
    setUserEmail("");
    setUserFirstName("");
    setUserLastName("");
    setUserPlan("free");
    setSearchModeState("standard");

    setSessions([]);
    setProjects([]);
    setActiveSessionId(null);
    setActiveProjectId(null);
    setActiveTurnCount(null);
    setError(null);
  }, []);

  const linkSessionToProject = useCallback(
    async (sessionId, projectId) => {
      const session = sessions.find((s) => s.id === sessionId);
      const project = projects.find((p) => p.id === projectId);
      if (!session || !project) {
        return { ok: false, error: "Session or project not found." };
      }
      if (session.projectId === projectId) {
        return { ok: true, project, alreadyLinked: true };
      }

      const updatedSession = { ...session, projectId };
      setSessions((prev) =>
        prev.map((s) => (s.id === sessionId ? updatedSession : s))
      );
      await saveSessionToBackend(updatedSession);
      await registerSessionWithProject(projectId, sessionId);
      return { ok: true, project, alreadyLinked: false };
    },
    [projects, registerSessionWithProject, saveSessionToBackend, sessions]
  );

  const createProject = useCallback(
    async (projectData) => {
      const title = (projectData?.title || "").trim();
      if (!title) {
        return { ok: false, error: "Project title is required." };
      }

      const duplicate = projects.some(
        (p) => p.title.trim().toLowerCase() === title.toLowerCase()
      );
      if (duplicate) {
        return { ok: false, error: "A project with this name already exists." };
      }

      const newProject = {
        id: `proj_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        title,
        description: (projectData.description || "").trim(),
        instructions: (projectData.instructions || "").trim(),
        summary: (projectData.summary || "").trim(),
        createdAt: Date.now(),
      };

      setProjects((prev) => [newProject, ...prev]);
      await saveProjectToBackend(newProject);
      return { ok: true, project: newProject };
    },
    [projects, saveProjectToBackend]
  );

  const createProjectAndAddSession = useCallback(
    async (sessionId, projectData) => {
      const title = (projectData?.title || "").trim();
      if (!title) {
        return { ok: false, error: "Project title is required." };
      }
      const session = sessions.find((s) => s.id === sessionId);
      if (!session) {
        return { ok: false, error: "Session not found." };
      }

      const duplicate = projects.some(
        (p) => p.title.trim().toLowerCase() === title.toLowerCase()
      );
      if (duplicate) {
        return { ok: false, error: "A project with this name already exists." };
      }

      const newProject = {
        id: `proj_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        title,
        description: (projectData.description || "").trim(),
        instructions: (projectData.instructions || "").trim(),
        summary: (projectData.summary || "").trim(),
        sessionIds: [sessionId],
        createdAt: Date.now(),
      };

      setProjects((prev) => [newProject, ...prev]);
      await saveProjectToBackend(newProject);

      const updatedSession = { ...session, projectId: newProject.id };
      setSessions((prev) =>
        prev.map((s) => (s.id === sessionId ? updatedSession : s))
      );
      await saveSessionToBackend(updatedSession);

      return { ok: true, project: newProject };
    },
    [projects, saveProjectToBackend, saveSessionToBackend, sessions]
  );

  const openProject = useCallback((projectId) => {
    setActiveProjectId(projectId);
    setActiveSessionId(null);
    setActiveTurnCount(null);
    setError(null);
  }, []);

  const closeProjectView = useCallback(() => {
    setActiveProjectId(null);
    setActiveSessionId(null);
    setActiveTurnCount(null);
    setError(null);
  }, []);

  const updateProject = useCallback(
    (projectId, patch) => {
      setProjects((prev) => {
        const next = prev.map((p) => {
          if (p.id !== projectId) return p;
          return {
            ...p,
            ...patch,
            sessionIds: patch.sessionIds ?? p.sessionIds ?? [],
            updatedAt: Date.now(),
          };
        });
        const updated = next.find((p) => p.id === projectId);
        if (updated) saveProjectToBackend(updated);
        return next;
      });
    },
    [saveProjectToBackend]
  );

  const deleteProject = useCallback(
    (projectId, e) => {
      if (e && e.stopPropagation) e.stopPropagation();

      setProjects((prev) => prev.filter((p) => p.id !== projectId));
      setActiveProjectId((current) => (current === projectId ? null : current));
      deleteProjectFromBackend(projectId);

      setSessions((prev) =>
        prev.map((session) => {
          if (session.projectId !== projectId) return session;
          const { projectId: _removed, ...unlinked } = session;
          saveSessionToBackend(unlinked);
          return unlinked;
        })
      );
    },
    [deleteProjectFromBackend, saveSessionToBackend]
  );

  const activeProject = (() => {
    const projectId = activeProjectId || activeSession?.projectId;
    return projectId ? projects.find((p) => p.id === projectId) || null : null;
  })();

  return {
    sessions,
    projects,
    activeSession,
    activeSessionId,
    activeProjectId,
    activeProject,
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
    linkSessionToProject,
    createProject,
    createProjectAndAddSession,
    openProject,
    closeProjectView,
    updateProject,
    deleteProject,
    submitQuery,
    setTurnFeedback,
    getShareUrl,
    token,
    userEmail,
    userFirstName,
    userLastName,
    userPlan,
    searchMode,
    setSearchMode,
    toolMode,
    setToolMode,
    showAuthModal,
    showUpgradeModal,
    setShowUpgradeModal,
    upgradeGuestHint,
    upgrading,
    upgradingPlan,
    requestUpgrade,
    demoUpgradePlan,
    setShowAuthModal,
    handleAuthSuccess,
    logout,
    clearError: () => setError(null),
  };
}
