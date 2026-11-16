import React, { useEffect, useState } from "react";
import SessionListPanel from "./SessionListPanel";
import ConversationPanel from "./ConversationPanel";
import SourcesListPanel from "./SourcesListPanel";
import ProjectViewPanel from "./ProjectViewPanel";
import ProjectDetailsPanel from "./ProjectDetailsPanel";
import AuthModal from "./AuthModal";
import UpgradeModal from "./UpgradeModal";
import AeIcon from "../AeIcon";

export default function PerplexitySearchLayout({ searchState }) {
  if (!searchState) {
    throw new Error("PerplexitySearchLayout requires searchState from App");
  }

  const {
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
    selectSession,
    selectTurn,
    deleteSession,
    renameSession,
    togglePinSession,
    linkSessionToProject,
    createProject,
    createProjectAndAddSession,
    openProject,
    updateProject,
    deleteProject,
    submitQuery,
    setTurnFeedback,
    getShareUrl,
    clearError,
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
  } = searchState;

  const [mobileTab, setMobileTab] = useState("chat");
  const [leftCollapsed, setLeftCollapsed] = useState(false);
  const [rightCollapsed, setRightCollapsed] = useState(false);
  // Turn whose "Sources" pill was clicked (null = whole conversation).
  const [sourcesFocusTurn, setSourcesFocusTurn] = useState(null);

  const showProjectView = Boolean(activeProjectId) && !activeSessionId;
  const centerMobileLabel = showProjectView ? "Project" : "Conversation";
  const centerMobileIcon = showProjectView ? "folder" : "sparkles";

  const gridClasses = [
    "ae-perplexity-grid",
    `ae-mobile-show-${mobileTab}`,
    leftCollapsed ? "ae-left-collapsed" : "",
    rightCollapsed ? "ae-right-collapsed" : "",
  ].filter(Boolean).join(" ");

  const activeMessages = activeSession?.messages || [];
  const conversationSourceCount = new Set(
    activeMessages.flatMap((t) => (t.sources || []).map((src) => src.url)).filter(Boolean)
  ).size;
  // A new question or another session shows the whole conversation again.
  useEffect(() => {
    setSourcesFocusTurn(null);
  }, [activeSessionId, activeMessages.length]);

  return (
    <div className="ae-perplexity-container">
      {/* Auth Wall Modal */}
      <AuthModal
        isOpen={showAuthModal}
        onClose={() => setShowAuthModal(false)}
        onAuthSuccess={handleAuthSuccess}
      />

      <UpgradeModal
        isOpen={showUpgradeModal}
        onClose={() => setShowUpgradeModal(false)}
        onUpgrade={demoUpgradePlan}
        onSignIn={() => {
          setShowUpgradeModal(false);
          setShowAuthModal(true);
        }}
        loading={upgrading}
        upgradingPlan={upgradingPlan}
        isGuest={upgradeGuestHint || !token}
        userPlan={userPlan}
      />

      {/* Mobile Panel Tabs */}
      <div className="ae-mobile-panel-tabs">
        <button
          type="button"
          className={`ae-mobile-tab ${mobileTab === "sessions" ? "ae-mobile-tab-active" : ""}`}
          onClick={() => setMobileTab("sessions")}
        >
          <AeIcon name="chat" size={14} />
          <span>Sessions ({sessions.length})</span>
        </button>
        <button
          type="button"
          className={`ae-mobile-tab ${mobileTab === "chat" ? "ae-mobile-tab-active" : ""}`}
          onClick={() => setMobileTab("chat")}
        >
          <AeIcon name={centerMobileIcon} size={14} />
          <span>{centerMobileLabel}</span>
        </button>
        {!showProjectView && (
        <button
          type="button"
          className={`ae-mobile-tab ${mobileTab === "sources" ? "ae-mobile-tab-active" : ""}`}
          onClick={() => setMobileTab("sources")}
        >
          <AeIcon name="datasheet" size={14} />
          <span>Sources ({conversationSourceCount})</span>
        </button>
        )}
      </div>

      {/* Main 3-Panel Grid */}
      <div className={gridClasses}>
        <SessionListPanel
          sessions={sessions}
          projects={projects}
          activeSessionId={activeSessionId}
          activeProjectId={activeProjectId}
          activeTurnCount={activeTurnCount}
          collapsedProjectIds={collapsedProjectIds}
          onToggleProjectCollapsed={toggleProjectCollapsed}
          onSelectTurn={(sessionId, turnIndex) => {
            selectTurn(sessionId, turnIndex);
            setMobileTab("chat");
          }}
          onCreateSession={() => {
            createSession();
            setMobileTab("chat");
          }}
          onSelectSession={(sessionId) => {
            selectSession(sessionId);
            setMobileTab("chat");
          }}
          onDeleteSession={deleteSession}
          onRenameSession={renameSession}
          onTogglePinSession={togglePinSession}
          onLinkSessionToProject={linkSessionToProject}
          onCreateProjectAndAddSession={createProjectAndAddSession}
          onCreateProject={createProject}
          onOpenProject={(projectId) => {
            openProject(projectId);
            setMobileTab("chat");
          }}
          onDeleteProject={deleteProject}
          collapsed={leftCollapsed}
          onToggleCollapse={() => setLeftCollapsed((v) => !v)}
          token={token}
          userEmail={userEmail}
          userFirstName={userFirstName}
          userLastName={userLastName}
          userPlan={userPlan}
          onOpenAuth={() => setShowAuthModal(true)}
          onRequestUpgrade={requestUpgrade}
          onLogout={logout}
        />

        {showProjectView ? (
          <ProjectViewPanel
            project={activeProject}
            sessions={sessions}
            loading={loading}
            searchMode={searchMode}
            userPlan={userPlan}
            isLoggedIn={Boolean(token)}
            onSelectSession={(sessionId) => {
              selectSession(sessionId, { fromProject: true });
              setMobileTab("chat");
            }}
            onSubmitQuery={(query, options) => {
              submitQuery(query, options);
              setMobileTab("chat");
            }}
            onSearchModeChange={setSearchMode}
            toolMode={toolMode}
            onToolModeChange={setToolMode}
            onRequestUpgrade={requestUpgrade}
          />
        ) : (
        <ConversationPanel
          activeSession={activeSession}
          activeSessionId={activeSessionId}
          loading={loading}
          error={error}
          searchMode={searchMode}
          userPlan={userPlan}
          isLoggedIn={Boolean(token)}
          onSearchModeChange={setSearchMode}
          toolMode={toolMode}
          onToolModeChange={setToolMode}
          onRequestUpgrade={requestUpgrade}
          onSubmitQuery={(query) => {
            submitQuery(query);
            setMobileTab("chat");
          }}
          onClearError={clearError}
          onFeedback={setTurnFeedback}
          getShareUrl={getShareUrl}
          onOpenSourcesPanel={(turnIndex) => {
            setSourcesFocusTurn(Number.isInteger(turnIndex) ? turnIndex : null);
            setRightCollapsed(false);
            setMobileTab("sources");
          }}
        />
        )}

        {showProjectView ? (
          <ProjectDetailsPanel
            project={activeProject}
            collapsed={rightCollapsed}
            onToggleCollapse={() => setRightCollapsed((v) => !v)}
            onUpdateProject={updateProject}
          />
        ) : (
        <SourcesListPanel
          messages={activeMessages}
          focusTurn={sourcesFocusTurn}
          onClearFocus={() => setSourcesFocusTurn(null)}
          collapsed={rightCollapsed}
          onToggleCollapse={() => setRightCollapsed((v) => !v)}
        />
        )}
      </div>
    </div>
  );
}

