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
  onToggleExpand,
  onSelectTurn,
  onDeleteSession,
}) {
  const turns = session.messages || [];
  const lastTurn = turns[turns.length - 1];
  const lastTimestamp = lastTurn?.timestamp || session.createdAt;

  return (
    <div className={`ae-project-group ${isActiveProject ? "ae-project-group-active" : ""}`}>
      <div
        className="ae-project-header"
        onClick={onToggleExpand}
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onToggleExpand();
          }
        }}
      >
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
        <div className="ae-project-header-content">
          <div className="ae-project-title" title={session.title}>
            {session.title || "Untitled project"}
          </div>
          <div className="ae-session-meta">
            <span className="ae-session-time">{formatRelativeTime(lastTimestamp)}</span>
            <span className="ae-project-turn-count">
              {turns.length} question{turns.length === 1 ? "" : "s"}
            </span>
          </div>
        </div>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            if (onDeleteSession) {
              onDeleteSession(session.id, e);
            }
          }}
          className="ae-session-delete-btn"
          title="Delete project"
          aria-label="Delete project"
        >
          <AeIcon name="trash" size={14} />
        </button>
      </div>

      {expanded && (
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
  onCreateSession,
  onDeleteSession,
  collapsed = false,
  onToggleCollapse,
  token,
  userEmail,
  onOpenAuth,
  onLogout,
}) {
  const isExpanded = (sessionId) => !collapsedProjectIds.has(sessionId);

  const [isNaming, setIsNaming] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const nameInputRef = useRef(null);

  useEffect(() => {
    if (isNaming) nameInputRef.current?.focus();
  }, [isNaming]);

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
          sessions.map((session) => (
            <ProjectGroup
              key={session.id}
              session={session}
              isActiveProject={session.id === activeSessionId}
              activeTurnCount={activeTurnCount}
              expanded={isExpanded(session.id)}
              onToggleExpand={() => onToggleProjectCollapsed(session.id)}
              onSelectTurn={onSelectTurn}
              onDeleteSession={onDeleteSession}
            />
          ))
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
