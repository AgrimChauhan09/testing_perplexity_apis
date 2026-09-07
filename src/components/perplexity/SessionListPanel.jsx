import React, { useState, useRef, useEffect } from "react";
import AeIcon from "../AeIcon";

function formatRelativeTime(timestamp) {
  if (!timestamp) return "";
  const now = Date.now();
  const diffSec = Math.floor((now - timestamp) / 1000);

  if (diffSec < 60) return "Just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) return `${diffDays}d ago`;

  return new Date(timestamp).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
}

function ProjectGroup({
  session,
  isActiveProject,
  activeTurnCount,
  expanded,
  showTurns = true,
  menuId,
  menuOpen,
  onToggleMenu,
  onToggleExpand,
  onSelectTurn,
  onSelectSession,
  onPinSession,
  onRenameSession,
  onDeleteSession,
}) {
  const turns = session.messages || [];
  const lastTurn = turns[turns.length - 1];
  const lastTimestamp = lastTurn?.timestamp || session.createdAt;

  const handleHeaderClick = () => {
    if (showTurns) onToggleExpand();
    else if (onSelectSession) onSelectSession(session.id);
  };

  return (
    <div className={`ae-project-group ${isActiveProject ? "ae-project-group-active" : ""} ${menuOpen ? "ae-menu-open" : ""} ${session.pinned ? "ae-project-pinned" : ""}`}>
      <div
        className="ae-project-header"
        onClick={handleHeaderClick}
        role="button"
        tabIndex={0}
        aria-expanded={showTurns ? expanded : undefined}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            handleHeaderClick();
          }
        }}
      >
        {showTurns ? (
          <svg
            className={`ae-project-chevron ${expanded ? "ae-project-chevron-open" : ""}`}
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            aria-hidden="true"
          >
            <path d="M9 6l6 6-6 6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        ) : (
          <AeIcon name="pin" size={12} className="ae-project-pin-icon" />
        )}
        <div className="ae-project-header-content">
          <div className="ae-project-title" title={session.title}>
            {session.pinned && showTurns ? <AeIcon name="pin" size={11} className="ae-project-pin-mark" /> : null}
            {session.title || "Untitled project"}
          </div>
          <div className="ae-session-meta">
            <span className="ae-session-time">{formatRelativeTime(lastTimestamp)}</span>
            <span className="ae-project-turn-count">
              {turns.length} question{turns.length === 1 ? "" : "s"}
            </span>
          </div>
        </div>
        <div className="ae-project-menu">
          <button
            type="button"
            className="ae-session-menu-btn"
            title="More options"
            aria-label="More options"
            aria-expanded={menuOpen}
            onClick={(e) => {
              e.stopPropagation();
              onToggleMenu(menuId);
            }}
          >
            <AeIcon name="more-horizontal" size={14} />
          </button>
          {menuOpen && (
            <div className="ae-session-menu-pop" role="menu">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleMenu(null);
                  onPinSession(session.id);
                }}
              >
                {session.pinned ? "Unpin" : "Pin"}
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleMenu(null);
                  onRenameSession(session.id);
                }}
              >
                Rename
              </button>
              <button
                type="button"
                className="ae-session-menu-danger"
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleMenu(null);
                  onDeleteSession(session.id, e);
                }}
              >
                Delete
              </button>
            </div>
          )}
        </div>
      </div>

      {showTurns && expanded && (
        <div className="ae-project-turns">
          {turns.map((turn, turnIndex) => {
            const isActiveTurn =
              isActiveProject &&
              (activeTurnCount == null
                ? turnIndex === turns.length - 1
                : activeTurnCount === turnIndex + 1);

            return (
              <div
                key={turn.id || turnIndex}
                onClick={() => onSelectTurn(session.id, turnIndex)}
                className={`ae-project-turn-item ${isActiveTurn ? "ae-project-turn-item-active" : ""}`}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    onSelectTurn(session.id, turnIndex);
                  }
                }}
              >
                <span className="ae-project-turn-text" title={turn.query}>
                  {turn.query || "Untitled question"}
                </span>
                {turn.feedback === "liked" && (
                  <span className="ae-session-feedback-tag ae-session-feedback-liked">
                    <AeIcon name="thumbs-up" size={10} />
                  </span>
                )}
                {turn.feedback === "disliked" && (
                  <span className="ae-session-feedback-tag ae-session-feedback-disliked">
                    <AeIcon name="thumbs-down" size={10} />
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export default function SessionListPanel({
  sessions = [],
  activeSessionId,
  activeTurnCount,
  collapsedProjectIds,
  onToggleProjectCollapsed,
  onSelectTurn,
  onSelectSession,
  onCreateSession,
  onDeleteSession,
  onRenameSession,
  onTogglePinSession,
  collapsed = false,
  onToggleCollapse,
  token,
  userEmail,
  userPlan = "free",
  onOpenAuth,
  onRequestUpgrade,
  onLogout,
}) {
  const isExpanded = (sessionId) => !collapsedProjectIds.has(sessionId);

  const [isNaming, setIsNaming] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const nameInputRef = useRef(null);
  const [openMenuId, setOpenMenuId] = useState(null);
  const [renameTarget, setRenameTarget] = useState(null);
  const [renameDraft, setRenameDraft] = useState("");
  const renameInputRef = useRef(null);

  useEffect(() => {
    if (isNaming) nameInputRef.current?.focus();
  }, [isNaming]);

  useEffect(() => {
    if (renameTarget) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [renameTarget]);

  useEffect(() => {
    if (!openMenuId) return undefined;
    const close = (event) => {
      if (event.target.closest?.(".ae-project-menu")) return;
      setOpenMenuId(null);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [openMenuId]);

  const startNaming = () => {
    setNameDraft("");
    setIsNaming(true);
  };

  const confirmNaming = () => {
    onCreateSession(nameDraft.trim());
    setIsNaming(false);
    setNameDraft("");
  };

  const cancelNaming = () => {
    setIsNaming(false);
    setNameDraft("");
  };

  const handleNameKeyDown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      confirmNaming();
    } else if (e.key === "Escape") {
      e.preventDefault();
      cancelNaming();
    }
  };

  const openRenameModal = (sessionId) => {
    const session = sessions.find((s) => s.id === sessionId);
    if (!session) return;
    setRenameTarget(session);
    setRenameDraft(session.title || "");
  };

  const closeRenameModal = () => {
    setRenameTarget(null);
    setRenameDraft("");
  };

  const saveRename = () => {
    const title = renameDraft.trim();
    if (renameTarget && title) onRenameSession?.(renameTarget.id, title);
    closeRenameModal();
  };

  const sortedSessions = [...sessions].sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
    return (b.createdAt || 0) - (a.createdAt || 0);
  });
  const pinnedSessions = sessions.filter((s) => s.pinned);

  const renderProject = (session, menuId, showTurns) => (
    <ProjectGroup
      key={menuId}
      session={session}
      isActiveProject={session.id === activeSessionId}
      activeTurnCount={activeTurnCount}
      expanded={isExpanded(session.id)}
      showTurns={showTurns}
      menuId={menuId}
      menuOpen={openMenuId === menuId}
      onToggleMenu={(id) => setOpenMenuId((curr) => (curr === id ? null : id))}
      onToggleExpand={() => onToggleProjectCollapsed(session.id)}
      onSelectTurn={onSelectTurn}
      onSelectSession={onSelectSession}
      onPinSession={onTogglePinSession}
      onRenameSession={openRenameModal}
      onDeleteSession={onDeleteSession}
    />
  );

  if (collapsed) {
    return (
      <aside className="ae-perplexity-sessions-panel ae-panel-collapsed">
        <button
          type="button"
          onClick={onToggleCollapse}
          className="ae-sidebar-toggle-btn"
          title="Expand Projects Sidebar"
          aria-label="Expand Projects Sidebar"
        >
          <span className="ae-toggle-arrow">»</span>
        </button>

        <button
          type="button"
          onClick={() => {
            onToggleCollapse();
            startNaming();
          }}
          className="ae-collapsed-icon-btn"
          title="New Project"
        >
          <AeIcon name="plus" size={16} />
        </button>

        <div
          onClick={onToggleCollapse}
          className="ae-collapsed-icon-btn"
          title={`Projects (${sessions.length})`}
        >
          <AeIcon name="chat" size={16} />
          {sessions.length > 0 && (
            <span className="ae-collapsed-badge">{sessions.length}</span>
          )}
        </div>
      </aside>
    );
  }

  return (
    <aside className="ae-perplexity-sessions-panel">
      <div className="ae-sessions-header">
        {isNaming ? (
          <div className="ae-project-name-form">
            <input
              ref={nameInputRef}
              type="text"
              className="ae-project-name-input"
              placeholder="Project name…"
              value={nameDraft}
              onChange={(e) => setNameDraft(e.target.value)}
              onKeyDown={handleNameKeyDown}
              onBlur={cancelNaming}
            />
            <button
              type="button"
              className="ae-project-name-confirm"
              onMouseDown={(e) => e.preventDefault()}
              onClick={confirmNaming}
              aria-label="Create project"
            >
              <AeIcon name="check" size={14} />
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={startNaming}
            className="ae-btn-new-search"
            aria-label="Start new project"
          >
            <AeIcon name="plus" size={16} />
            <span>New project</span>
          </button>
        )}

        <button
          type="button"
          onClick={onToggleCollapse}
          className="ae-sidebar-toggle-btn"
          title="Collapse Projects Sidebar"
          aria-label="Collapse Projects Sidebar"
        >
          <span className="ae-toggle-arrow">«</span>
        </button>
      </div>

      {pinnedSessions.length > 0 && (
        <div className="ae-pinned-wrap">
          <div className="ae-sessions-section-label">
            <div className="ae-sessions-title-wrap">
              <AeIcon name="pin" size={14} className="ae-sessions-title-icon" />
              <span>Pinned</span>
            </div>
            <span className="ae-sessions-count-badge">{pinnedSessions.length}</span>
          </div>
          <div className="ae-pinned-list">
            {pinnedSessions.map((session) => renderProject(session, `pin-${session.id}`, false))}
          </div>
        </div>
      )}

      <div className="ae-sessions-section-label">
        <div className="ae-sessions-title-wrap">
          <AeIcon name="chat" size={14} className="ae-sessions-title-icon" />
          <span>Projects</span>
        </div>
        {sessions.length > 0 && (
          <span className="ae-sessions-count-badge">{sessions.length}</span>
        )}
      </div>

      <div className="ae-sessions-list">
        {sessions.length === 0 ? (
          <div className="ae-sessions-empty-state">
            <p className="ae-empty-text">No projects yet.</p>
            <p className="ae-empty-subtext">Click "New project" or ask a question to start.</p>
          </div>
        ) : (
          sortedSessions.map((session) => renderProject(session, session.id, true))
        )}
      </div>

      {renameTarget && (
        <div
          className="ae-rename-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget) closeRenameModal();
          }}
        >
          <div className="ae-rename-modal-card" role="dialog" aria-labelledby="ae-rename-title">
            <h3 id="ae-rename-title">Rename session</h3>
            <input
              ref={renameInputRef}
              type="text"
              maxLength={80}
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  saveRename();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  closeRenameModal();
                }
              }}
            />
            <div className="ae-rename-modal-actions">
              <button type="button" onClick={closeRenameModal}>Cancel</button>
              <button type="button" className="ae-rename-modal-save" onClick={saveRename}>Save</button>
            </div>
          </div>
        </div>
      )}

      {/* Premium / Upgrade banner */}
      <div className="ae-sidebar-upgrade-wrap">
        {userPlan === "premium" ? (
          <div className="ae-premium-status-banner">
            <div className="ae-premium-status-head">
              <span className="ae-premium-badge">Premium</span>
              <span className="ae-premium-status-title">Deep Research unlocked</span>
            </div>
          </div>
        ) : (
          <button
            type="button"
            className="ae-upgrade-sidebar-btn"
            onClick={() => (token ? onRequestUpgrade?.(false) : onOpenAuth?.())}
          >
            <AeIcon name="sparkles" size={16} />
            <span>Upgrade to Premium</span>
          </button>
        )}
      </div>

      {/* User Auth Footer Banner */}
      <div className="ae-sidebar-auth-footer">
        {token ? (
          <div className="ae-auth-user-info">
            <div className="ae-auth-user-details">
              <AeIcon name="user" size={14} />
              <span className="ae-user-email-text" title={userEmail}>
                {userEmail || "Logged In"}
              </span>
            </div>
            <button
              type="button"
              className="ae-logout-btn"
              onClick={onLogout}
              title="Sign Out"
            >
              Sign Out
            </button>
          </div>
        ) : (
          <div className="ae-auth-guest-banner">
            <span className="ae-guest-badge">Guest Mode</span>
            <button
              type="button"
              className="ae-sign-in-btn"
              onClick={onOpenAuth}
            >
              Sign In
            </button>
          </div>
        )}
      </div>
    </aside>
  );
}
