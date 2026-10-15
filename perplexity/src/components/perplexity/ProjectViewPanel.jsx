import React, { useState } from "react";
import AeIcon from "../AeIcon";
import SearchModelPicker from "./SearchModelPicker";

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
  return new Date(timestamp).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function sessionPreview(session) {
  const firstQuery = session.messages?.[0]?.query;
  if (firstQuery) return firstQuery;
  return session.title || "Untitled session";
}

export default function ProjectViewPanel({
  project,
  sessions = [],
  loading = false,
  searchMode = "standard",
  userPlan = "free",
  isLoggedIn = false,
  onSelectSession,
  onSubmitQuery,
  onSearchModeChange,
  onRequestUpgrade,
  toolMode = null,
  onToolModeChange,
}) {
  const [inputText, setInputText] = useState("");
  const [sessionFilter, setSessionFilter] = useState("all");

  if (!project) return null;

  const projectSessions = sessions
    .filter((s) => s.projectId === project.id)
    .sort((a, b) => {
      const aTime = a.messages?.[a.messages.length - 1]?.timestamp || a.createdAt || 0;
      const bTime = b.messages?.[b.messages.length - 1]?.timestamp || b.createdAt || 0;
      return bTime - aTime;
    });

  const handleComposerSubmit = (e) => {
    e.preventDefault();
    const trimmed = inputText.trim();
    if (!trimmed || loading) return;
    onSubmitQuery(trimmed, { projectId: project.id });
    setInputText("");
  };

  return (
    <section className="ae-project-view-panel">
      <header className="ae-project-view-header">
        <div className="ae-project-view-title-row">
          <div className="ae-project-view-folder">
            <AeIcon name="folder" size={28} />
          </div>
          <div>
            <h2 className="ae-project-view-title">{project.title}</h2>
            <p className="ae-project-view-subtitle">
              {projectSessions.length} session{projectSessions.length === 1 ? "" : "s"} in this project
            </p>
          </div>
        </div>
      </header>

      <div className="ae-project-view-body">
        <div className="ae-project-view-filters">
          <button
            type="button"
            className={`ae-project-filter-pill ${sessionFilter === "all" ? "ae-project-filter-pill-active" : ""}`}
            onClick={() => setSessionFilter("all")}
          >
            All
          </button>
          <button
            type="button"
            className={`ae-project-filter-pill ${sessionFilter === "yours" ? "ae-project-filter-pill-active" : ""}`}
            onClick={() => setSessionFilter("yours")}
          >
            Your sessions
          </button>
        </div>

        <div className="ae-project-session-list">
          {projectSessions.length === 0 ? (
            <div className="ae-project-session-empty">
              <p>No sessions in this project yet.</p>
              <p className="ae-project-session-empty-sub">Start one using the search bar below.</p>
            </div>
          ) : (
            projectSessions.map((session) => {
              const lastTurn = session.messages?.[session.messages.length - 1];
              const lastTime = lastTurn?.timestamp || session.createdAt;
              return (
                <button
                  key={session.id}
                  type="button"
                  className="ae-project-session-row"
                  onClick={() => onSelectSession?.(session.id)}
                >
                  <div className="ae-project-session-row-main">
                    <span className="ae-project-session-row-title">
                      {sessionPreview(session)}
                    </span>
                    <span className="ae-project-session-row-meta">
                      {(session.messages || []).length} question
                      {(session.messages || []).length === 1 ? "" : "s"} · {formatRelativeTime(lastTime)}
                    </span>
                  </div>
                  <AeIcon name="chevron-down" size={14} className="ae-project-session-row-chevron" />
                </button>
              );
            })
          )}
        </div>
      </div>

      <footer className="ae-project-view-composer">
        <div className="ae-project-view-composer-note">
          Anyone in this project can view sessions linked here
        </div>
        <form onSubmit={handleComposerSubmit} className="ae-project-view-composer-form">
          <div className="ae-composer-bar ae-project-view-composer-bar">
            <input
              type="text"
              className="ae-composer-input"
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              placeholder={`Start a session in ${project.title}`}
              disabled={loading}
            />
            <div className="ae-composer-toolbar">
              <SearchModelPicker
                searchMode={searchMode}
                userPlan={userPlan}
                isLoggedIn={isLoggedIn}
                disabled={loading}
                onChange={onSearchModeChange}
                onRequestUpgrade={onRequestUpgrade}
                toolMode={toolMode}
                onToolModeChange={onToolModeChange}
                align="right"
              />
              <div className="ae-composer-toolbar-right">
                <button
                  type="submit"
                  disabled={!inputText.trim() || loading}
                  className="ae-composer-send-btn"
                  aria-label="Start session"
                >
                  <AeIcon name="send" size={16} />
                </button>
              </div>
            </div>
          </div>
        </form>
      </footer>
    </section>
  );
}
