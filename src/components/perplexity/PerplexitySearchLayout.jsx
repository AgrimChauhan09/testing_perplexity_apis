import React, { useState } from "react";
import { usePerplexitySearch } from "../../hooks/usePerplexitySearch";
import SessionListPanel from "./SessionListPanel";
import ConversationPanel from "./ConversationPanel";
import SourcesListPanel from "./SourcesListPanel";
import AuthModal from "./AuthModal";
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
    selectSession,
    selectTurn,
    deleteSession,
    renameSession,
    togglePinSession,
    submitQuery,
    setTurnFeedback,
    getShareUrl,
    clearError,
    token,
    userEmail,
    showAuthModal,
    setShowAuthModal,
    handleAuthSuccess,
    logout,
  } = searchState || internalSearchState;

  const [mobileTab, setMobileTab] = useState("chat");
  const [leftCollapsed, setLeftCollapsed] = useState(false);
  const [rightCollapsed, setRightCollapsed] = useState(false);

  const gridClasses = [
    "ae-perplexity-grid",
    `ae-mobile-show-${mobileTab}`,
    leftCollapsed ? "ae-left-collapsed" : "",
    rightCollapsed ? "ae-right-collapsed" : "",
  ].filter(Boolean).join(" ");

  const activeMessages = activeSession?.messages || [];
  const latestSources = activeMessages.length > 0
    ? activeMessages[activeMessages.length - 1]?.sources || []
    : [];

  return (
    <div className="ae-perplexity-container">
      {/* Auth Wall Modal */}
      <AuthModal
        isOpen={showAuthModal}
        onClose={() => setShowAuthModal(false)}
        onAuthSuccess={handleAuthSuccess}
      />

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
        <button
          type="button"
          className={`ae-mobile-tab ${mobileTab === "sources" ? "ae-mobile-tab-active" : ""}`}
          onClick={() => setMobileTab("sources")}
        >
          <AeIcon name="datasheet" size={14} />
          <span>Sources ({latestSources.length})</span>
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
          onSelectSession={(sessionId) => {
            selectSession(sessionId);
            setMobileTab("chat");
          }}
          onDeleteSession={deleteSession}
          onRenameSession={renameSession}
          onTogglePinSession={togglePinSession}
          collapsed={leftCollapsed}
          onToggleCollapse={() => setLeftCollapsed((v) => !v)}
          token={token}
          userEmail={userEmail}
          onOpenAuth={() => setShowAuthModal(true)}
          onLogout={logout}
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
          onOpenSourcesPanel={() => {
            setRightCollapsed(false);
            setMobileTab("sources");
          }}
        />

        <SourcesListPanel
          sources={latestSources}
          messages={activeMessages}
          collapsed={rightCollapsed}
          onToggleCollapse={() => setRightCollapsed((v) => !v)}
        />
      </div>
    </div>
  );
}

