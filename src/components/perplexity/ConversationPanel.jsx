import React, { useState, useEffect, useRef } from "react";
import AeIcon from "../AeIcon";
import Tooltip from "../Tooltip";
import { StreamingMarkdown } from "../StreamingMarkdown";
import SearchModelPicker from "./SearchModelPicker";
import MoveToProjectModal from "./MoveToProjectModal";

export default function ConversationPanel({
  activeSession,
  activeSessionId,
  loading,
  error,
  onSubmitQuery,
  onClearError,
  onFeedback,
  getShareUrl,
  onOpenSourcesPanel,
  searchMode = "sonar",
  userPlan = "free",
  isLoggedIn = false,
  onSearchModeChange,
  onRequestUpgrade,
  onMoveTurnToProject,
}) {
  const [inputText, setInputText] = useState("");
  const [copiedTurnId, setCopiedTurnId] = useState(null);
  const [sharedTurnId, setSharedTurnId] = useState(null);
  const [toast, setToast] = useState(null); // { message, isError }
  const [moveTarget, setMoveTarget] = useState(null);
  const [moveSaving, setMoveSaving] = useState(false);
  const messagesEndRef = useRef(null);
  const inputRef = useRef(null);
  const toastTimerRef = useRef(null);

  const showToast = (message, isError = false) => {
    setToast({ message, isError });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 2200);
  };

  useEffect(() => () => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
  }, []);

  // navigator.clipboard requires a secure context (HTTPS) and isn't always
  // available (older Safari, some embedded/iframe contexts) — fall back to
  // the legacy execCommand approach so Copy/Share still work there instead
  // of silently failing.
  const copyToClipboard = async (text) => {
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (err) {
        console.error("[ConversationPanel] navigator.clipboard.writeText failed:", err);
      }
    }
    try {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.focus();
      textarea.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(textarea);
      return ok;
    } catch (err) {
      console.error("[ConversationPanel] execCommand copy fallback failed:", err);
      return false;
    }
  };

  const messages = activeSession?.messages || [];
  const effectiveSearchMode =
    messages.length > 0 && messages[messages.length - 1]?.streaming
      ? messages[messages.length - 1]?.searchMode || searchMode
      : searchMode;
  const loadingLabel =
    effectiveSearchMode === "agent"
      ? "Deep research in progress…"
      : "Searching Advanced Energy docs…";
  const isBlankState = !loading && (!activeSession || messages.length === 0);

  const prevLenRef = useRef(messages.length);

  // Auto scroll to bottom only when a new turn is actually added (not on
  // every streamed token, and not on the loading->idle transition — both of
  // those used to double-fire scrollIntoView and cause a visible jump).
  useEffect(() => {
    if (messages.length > 0 && messages.length !== prevLenRef.current) {
      messagesEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    }
    prevLenRef.current = messages.length;
  }, [messages.length]);

  const handleSubmit = (e) => {
    e.preventDefault();
    const trimmed = inputText.trim();
    if (trimmed && !loading) {
      onSubmitQuery(trimmed, { isHeaderSearch: false });
      setInputText("");
    }
  };

  const handleKeyDown = (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSubmit(e);
    }
  };

  // Blank-state "Suggested searches" chips run immediately — they're the entry point.
  const handleChipClick = (questionText) => {
    if (!loading) {
      onSubmitQuery(questionText, { isHeaderSearch: false });
    }
  };

  const handleCopyAnswer = async (turn) => {
    const ok = await copyToClipboard(turn.answer || "");
    if (ok) {
      setCopiedTurnId(turn.id);
      setTimeout(() => setCopiedTurnId((id) => (id === turn.id ? null : id)), 1500);
      showToast("Answer copied to clipboard");
    } else {
      showToast("Couldn't copy — try selecting and copying the text manually", true);
    }
  };

  const handleShare = async (turnIndex, turn) => {
    if (!getShareUrl || !activeSessionId) return;
    const url = getShareUrl(activeSessionId, turnIndex);
    const ok = await copyToClipboard(url);
    if (ok) {
      setSharedTurnId(turn.id);
      setTimeout(() => setSharedTurnId((id) => (id === turn.id ? null : id)), 1500);
      showToast("Link copied to clipboard");
    } else {
      showToast("Couldn't copy the link — try again", true);
    }
  };

  const handleDownload = (turn) => {
    const escapeHtml = (str) =>
      String(str || "").replace(/[&<>"']/g, (c) => (
        { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
      ));

    const sourcesHtml = (turn.sources || [])
      .map(
        (s, i) =>
          `<li><a href="${escapeHtml(s.url)}" target="_blank" rel="noopener noreferrer">[${i + 1}] ${escapeHtml(s.title)}</a></li>`
      )
      .join("\n");

    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escapeHtml(turn.query)} — Advanced Energy AI Search</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; max-width: 760px; margin: 40px auto; padding: 0 24px; color: #1a1a2e; line-height: 1.6; }
  h1 { font-size: 22px; border-bottom: 2px solid #FE5000; padding-bottom: 12px; }
  .answer { white-space: pre-wrap; font-size: 15px; }
  .sources { margin-top: 32px; padding-top: 16px; border-top: 1px solid #e2e8f0; }
  .sources h2 { font-size: 15px; }
  .sources ol { padding-left: 20px; }
  .sources a { color: #FE5000; text-decoration: none; }
  .footer { margin-top: 40px; font-size: 12px; color: #94a3b8; }
</style>
</head>
<body>
  <h1>${escapeHtml(turn.query)}</h1>
  <div class="answer">${escapeHtml(turn.answer)}</div>
  ${sourcesHtml ? `<div class="sources"><h2>Sources</h2><ol>${sourcesHtml}</ol></div>` : ""}
  <div class="footer">Exported from Advanced Energy AI Search Engine</div>
</body>
</html>`;

    const blob = new Blob([html], { type: "text/html" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    const safeName = (turn.query || "answer").slice(0, 60).replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-") || "answer";
    a.download = `${safeName}.html`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  // Re-runs the same query as a fresh follow-up turn to regenerate the answer.
  const handleRewrite = (turn) => {
    if (loading || !turn.query) return;
    onSubmitQuery(turn.query, { isHeaderSearch: false });
  };

  const openMoveToProject = (turn) => {
    if (!turn?.answer?.trim()) return;
    setMoveTarget(turn);
  };

  const closeMoveToProject = () => {
    if (moveSaving) return;
    setMoveTarget(null);
  };

  const handleMoveToProjectConfirm = async (projectName) => {
    if (!moveTarget || !onMoveTurnToProject) return;
    setMoveSaving(true);
    try {
      const result = await onMoveTurnToProject(moveTarget, projectName, activeSessionId);
      if (!result?.ok) {
        showToast(result?.error || "Could not save to project.", true);
        return;
      }
      if (result.alreadySaved) {
        showToast(`Project is already named “${result.title}”`);
      } else {
        showToast(`Project renamed to “${result.title}”`);
      }
      setMoveTarget(null);
    } catch (err) {
      console.error("[ConversationPanel] Move to project failed:", err);
      showToast("Could not save to project.", true);
    } finally {
      setMoveSaving(false);
    }
  };

  // Related-question chips (shown after an answer) fill the follow-up box
  // instead of auto-submitting, so the user can review/edit before sending.
  const handleRelatedChipClick = (questionText) => {
    if (loading) return;
    setInputText(questionText);
    inputRef.current?.focus();
  };

  return (
    <section className="ae-perplexity-center-panel">
      {/* Top Header */}
      <header className="ae-center-header">
        <div className="ae-center-header-title-wrap">
          <h2 className="ae-center-header-title">
            {activeSession?.title || "AI Search Engine"}
          </h2>
        </div>
      </header>

      {/* Main Conversation Stream / Blank State */}
      <div className="ae-conversation-stream">
        {isBlankState ? (
          <div className="ae-blank-search-hero">
            <div className="ae-blank-hero-icon-wrap">
              <AeIcon name="sparkles" size={32} />
            </div>
            <h1 className="ae-blank-hero-title">Where knowledge meets power</h1>
            <p className="ae-blank-hero-subtitle">
              Search official Advanced Energy products, technical datasheets, schematics, and high-voltage documentation.
            </p>

            <div className="ae-suggested-prompts-grid">
              <div className="ae-suggested-prompt-heading">Suggested searches:</div>
              <div className="ae-suggested-chips">
                <button
                  type="button"
                  onClick={() => handleChipClick("What are the specifications of the LPP300 power supply?")}
                  className="ae-suggested-chip"
                >
                  <AeIcon name="search" size={13} />
                  <span>LPP300 power supply specs</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleChipClick("Tell me about Advanced Energy RF generators for semiconductor manufacturing")}
                  className="ae-suggested-chip"
                >
                  <AeIcon name="cpu" size={13} />
                  <span>RF generators for semiconductor manufacturing</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleChipClick("What high voltage DC power supplies does Advanced Energy offer?")}
                  className="ae-suggested-chip"
                >
                  <AeIcon name="config" size={13} />
                  <span>High voltage DC power supplies</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleChipClick("What optical pyrometry and thermal monitoring sensors are available?")}
                  className="ae-suggested-chip"
                >
                  <AeIcon name="datasheet" size={13} />
                  <span>Thermal monitoring & optical sensors</span>
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div className="ae-messages-container">
            {messages.length === 0 && loading && (
              <div className="ae-conversation-turn">
                <div className="ae-turn-ai">
                  <div className="ae-turn-ai-content-wrap">
                    <div className="ae-turn-avatar ae-avatar-ai ae-turn-avatar-inline">
                      <AeIcon name="sparkles" size={16} />
                    </div>
                    <div className="ae-turn-ai-body">
                      <div className="ae-turn-ai-header ae-stream-status">
                        <span className="ae-stream-dots" aria-hidden="true">
                          <span /><span /><span />
                        </span>
                        <span className="ae-turn-ai-author">{loadingLabel}</span>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            )}
            {messages.map((turn, index) => {
              const isLatestTurn = index === messages.length - 1;
              const hasSources = turn.sources && turn.sources.length > 0;
              const hasRelated = turn.relatedQuestions && turn.relatedQuestions.length > 0;
              const turnKey = turn.id || index;

              return (
                <div key={turnKey} className="ae-conversation-turn">
                  {/* User Query Turn (Right Aligned) */}
                  <div className="ae-turn-user">
                    <div className="ae-turn-query-text">{turn.query}</div>
                    <div className="ae-turn-avatar ae-avatar-user">
                      <AeIcon name="user" size={16} />
                    </div>
                  </div>

                  {/* AI Answer Turn */}
                  <div className="ae-turn-ai">
                    <div className="ae-turn-ai-content-wrap">
                      <div className="ae-turn-avatar ae-avatar-ai ae-turn-avatar-inline">
                        <AeIcon name="sparkles" size={16} />
                      </div>
                      <div className="ae-turn-ai-body">
                        {turn.streaming && !turn.answer?.trim() ? (
                          <div className="ae-turn-ai-header ae-stream-status">
                            <span className="ae-stream-dots" aria-hidden="true">
                              <span /><span /><span />
                            </span>
                            <span className="ae-turn-ai-author">{loadingLabel}</span>
                          </div>
                        ) : (
                          <StreamingMarkdown text={turn.answer} />
                        )}
                        {turn.streaming && turn.answer?.trim() && (
                          <span className="ae-stream-cursor" aria-hidden="true" />
                        )}

                        {/* Sources (shown after answer; clicking redirects to Sources Panel) */}
                        {hasSources && (
                          <div className="ae-inline-sources-wrap">
                            <button
                              type="button"
                              className="ae-sources-pill"
                              onClick={() => {
                                if (onOpenSourcesPanel) onOpenSourcesPanel();
                              }}
                              title="View sources in Sources Panel"
                            >
                              <AeIcon name="datasheet" size={13} />
                              <span>Sources</span>
                              <span className="ae-sources-pill-count">{turn.sources.length}</span>
                            </button>
                          </div>
                        )}

                        {turn.responseTimeMs != null && !turn.streaming && (
                          <div className="ae-turn-response-metrics">
                            {turn.searchMode === "agent" ? (
                              <span className="ae-metric-pill ae-metric-mode">Deep Research</span>
                            ) : (
                              <span className="ae-metric-pill ae-metric-mode">Basic</span>
                            )}
                            <span className="ae-metric-pill ae-metric-time">
                              {(turn.responseTimeMs / 1000).toFixed(2)}s
                            </span>
                          </div>
                        )}

                        {/* Answer action row: copy, rewrite, share/download/thumbs (cosmetic) */}
                        {!turn.streaming && (
                          <div className="ae-answer-actions">
                            <Tooltip label={sharedTurnId === turnKey ? "Link copied!" : "Copy shareable link"}>
                              <button
                                type="button"
                                className="ae-answer-action-btn"
                                aria-label="Share"
                                onClick={() => handleShare(index, turn)}
                              >
                                <AeIcon name={sharedTurnId === turnKey ? "check" : "button-arrow"} size={15} />
                              </button>
                            </Tooltip>
                            <Tooltip label="Download as HTML">
                              <button
                                type="button"
                                className="ae-answer-action-btn"
                                aria-label="Download"
                                onClick={() => handleDownload(turn)}
                              >
                                <AeIcon name="datasheet" size={15} />
                              </button>
                            </Tooltip>
                            <Tooltip label={copiedTurnId === turnKey ? "Copied!" : "Copy answer"}>
                              <button
                                type="button"
                                className="ae-answer-action-btn"
                                aria-label="Copy answer"
                                onClick={() => handleCopyAnswer(turn)}
                              >
                                <AeIcon name={copiedTurnId === turnKey ? "check" : "copy"} size={15} />
                              </button>
                            </Tooltip>
                            <Tooltip label="Rewrite response">
                              <button
                                type="button"
                                className="ae-answer-action-btn"
                                aria-label="Rewrite response"
                                disabled={loading}
                                onClick={() => handleRewrite(turn)}
                              >
                                <AeIcon name="refresh" size={15} />
                              </button>
                            </Tooltip>
                            <button
                              type="button"
                              className="ae-move-project-btn"
                              disabled={loading || !onMoveTurnToProject}
                              onClick={() => openMoveToProject(turn)}
                            >
                              <AeIcon name="chat" size={14} />
                              <span>Move to Project</span>
                            </button>
                            <span className="ae-answer-actions-spacer" />
                            {turn.feedback === "liked" && (
                              <span className="ae-feedback-badge ae-feedback-badge-liked">
                                <AeIcon name="thumbs-up" size={11} />
                                Liked
                              </span>
                            )}
                            {turn.feedback === "disliked" && (
                              <span className="ae-feedback-badge ae-feedback-badge-disliked">
                                <AeIcon name="thumbs-down" size={11} />
                                Disliked
                              </span>
                            )}
                            <Tooltip label="Good response">
                              <button
                                type="button"
                                className={`ae-answer-action-btn ${turn.feedback === "liked" ? "ae-answer-action-btn-active" : ""}`}
                                aria-label="Good response"
                                aria-pressed={turn.feedback === "liked"}
                                onClick={() => onFeedback(turn, turn.feedback === "liked" ? null : "liked")}
                              >
                                <AeIcon name="thumbs-up" size={15} />
                              </button>
                            </Tooltip>
                            <Tooltip label="Bad response">
                              <button
                                type="button"
                                className={`ae-answer-action-btn ${turn.feedback === "disliked" ? "ae-answer-action-btn-active" : ""}`}
                                aria-label="Bad response"
                                aria-pressed={turn.feedback === "disliked"}
                                onClick={() => onFeedback(turn, turn.feedback === "disliked" ? null : "disliked")}
                              >
                                <AeIcon name="thumbs-down" size={15} />
                              </button>
                            </Tooltip>
                          </div>
                        )}

                        {/* Related / Follow-up Questions Chips (shown below sources) */}
                        {hasRelated && isLatestTurn && !loading && (
                          <div className="ae-related-questions-wrapper">
                            <div className="ae-related-title">
                              <AeIcon name="sparkles" size={14} />
                              <span>Related Questions</span>
                            </div>
                            <div className="ae-related-chips">
                              {turn.relatedQuestions.map((question, qIdx) => (
                                <button
                                  key={qIdx}
                                  type="button"
                                  onClick={() => handleRelatedChipClick(question)}
                                  className="ae-related-chip"
                                >
                                  <span>{question}</span>
                                  <AeIcon name="plus" size={13} className="ae-chip-add-icon" />
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Error State */}
        {error && (
          <div className="ae-error-banner">
            <div className="ae-error-icon">⚠️</div>
            <div className="ae-error-content">
              {error.isConfigError ? (
                <>
                  <h4 className="ae-error-heading">API Key Configuration Needed</h4>
                  <p className="ae-error-desc">
                    {error.message || "PERPLEXITY_API_KEY is not set in `.env`."}
                  </p>
                  <div className="ae-error-code-box">
                    <code>PERPLEXITY_API_KEY=pplx-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx</code>
                  </div>
                  <p className="ae-error-subdesc">
                    Open your <code>.env</code> file in the project root, paste your Perplexity API key, and retry your search.
                  </p>
                </>
              ) : (
                <>
                  <h4 className="ae-error-heading">Search Error</h4>
                  <p className="ae-error-desc">
                    {error.message || "An unexpected error occurred while processing your search."}
                  </p>
                </>
              )}
            </div>
            <button
              type="button"
              onClick={onClearError}
              className="ae-error-dismiss-btn"
              title="Dismiss error"
            >
              ✕
            </button>
          </div>
        )}

        <div ref={messagesEndRef} />
      </div>

      {/* Bottom Composer / Search Input */}
      <footer className="ae-composer-container">
        <form onSubmit={handleSubmit} className="ae-composer-form">
          <div className="ae-composer-bar">
            <input
              ref={inputRef}
              type="text"
              className="ae-composer-input"
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={
                isBlankState
                  ? "Ask anything about Advanced Energy products, specs, manuals..."
                  : "Ask a follow-up question..."
              }
              disabled={loading}
            />
            <div className="ae-composer-toolbar">
              <div className="ae-composer-toolbar-right">
                {inputText && (
                  <button
                    type="button"
                    className="ae-composer-clear-btn"
                    onClick={() => setInputText("")}
                    aria-label="Clear text input"
                  >
                    ✕
                  </button>
                )}
                <SearchModelPicker
                  searchMode={searchMode}
                  userPlan={userPlan}
                  isLoggedIn={isLoggedIn}
                  disabled={loading}
                  onChange={onSearchModeChange}
                  onRequestUpgrade={onRequestUpgrade}
                  align="right"
                />
                <button
                  type="submit"
                  disabled={!inputText.trim() || loading}
                  className="ae-composer-send-btn"
                  aria-label="Submit query"
                >
                  <AeIcon name="send" size={16} />
                </button>
              </div>
            </div>
          </div>
        </form>
        <div className="ae-composer-footer-note">
          {searchMode === "agent"
            ? "Deep Research mode — Agent API with Advanced Energy domain scope"
            : "Basic mode — Sonar search on advancedenergy.com"}
        </div>
      </footer>

      {toast && (
        <div
          className={`ae-toast ${toast.isError ? "ae-toast-error" : ""}`}
          role="status"
          aria-live="polite"
        >
          <AeIcon name={toast.isError ? "alert-circle" : "check"} size={14} />
          <span>{toast.message}</span>
        </div>
      )}

      <MoveToProjectModal
        isOpen={Boolean(moveTarget)}
        turnQuery={moveTarget?.query || ""}
        onClose={closeMoveToProject}
        onConfirm={handleMoveToProjectConfirm}
        saving={moveSaving}
      />
    </section>
  );
}
