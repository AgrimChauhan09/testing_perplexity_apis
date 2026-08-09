import React, { useState } from "react";
import { usePerplexitySearch } from "../../hooks/usePerplexitySearch";
import SessionListPanel from "./SessionListPanel";
import ConversationPanel from "./ConversationPanel";
import AeIcon from "../AeIcon";

export default function PerplexitySearchLayout({ searchState }) {
  const internalSearchState = usePerplexitySearch();
  const {
    sessions,
    activeSession,
    activeSessionId,
    activeTurnCount,
    collapsedProjectIds,
    toggleProjectCollapsed,
    loading,
    error,
    createSession,
    selectTurn,
    deleteSession,
    submitQuery,
    setTurnFeedback,
    getShareUrl,
    clearError,
  } = searchState || internalSearchState;

  // Mobile active panel tab ("sessions" | "chat")
  const [mobileTab, setMobileTab] = useState("chat");

  // Sidebar collapsible state
  const [leftCollapsed, setLeftCollapsed] = useState(false);

  const gridClasses = [
    "ae-perplexity-grid",
    `ae-mobile-show-${mobileTab}`,
    leftCollapsed ? "ae-left-collapsed" : "",
  ].filter(Boolean).join(" ");

  return (
    <div className="ae-perplexity-container">

      {/* Mobile Panel Tabs */}
      <div className="ae-mobile-panel-tabs">
        <button
          type="button"
          className={`ae-mobile-tab ${mobileTab === "sessions" ? "ae-mobile-tab-active" : ""}`}
          onClick={() => setMobileTab("sessions")}
        >
          <AeIcon name="chat" size={14} />
          <span>Projects ({sessions.length})</span>
        </button>
        <button
          type="button"
          className={`ae-mobile-tab ${mobileTab === "chat" ? "ae-mobile-tab-active" : ""}`}
          onClick={() => setMobileTab("chat")}
        >
          <AeIcon name="sparkles" size={14} />
          <span>Conversation</span>
        </button>
      </div>

      {/* Main 3-Panel Grid */}
      <div className={gridClasses}>
        <SessionListPanel
          sessions={sessions}
          activeSessionId={activeSessionId}
          activeTurnCount={activeTurnCount}
          collapsedProjectIds={collapsedProjectIds}
          onToggleProjectCollapsed={toggleProjectCollapsed}
          onSelectTurn={(sessionId, turnIndex) => {
            selectTurn(sessionId, turnIndex);
            setMobileTab("chat");
          }}
          onCreateSession={(title) => {
            createSession(title);
            setMobileTab("chat");
          }}
          onDeleteSession={deleteSession}
          collapsed={leftCollapsed}
          onToggleCollapse={() => setLeftCollapsed((v) => !v)}
        />

        <ConversationPanel
          activeSession={activeSession}
          activeSessionId={activeSessionId}
          loading={loading}
          error={error}
          onSubmitQuery={(query) => {
            submitQuery(query);
            setMobileTab("chat");
          }}
          onClearError={clearError}
          onFeedback={setTurnFeedback}
          getShareUrl={getShareUrl}
        />
      </div>
    </div>
  );
}
