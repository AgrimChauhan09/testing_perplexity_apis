import React from "react";
import AeIcon from "../AeIcon";

const isPdfUrl = (url = "") => /\.pdf(?:$|[?#])/i.test(String(url)) || /\/getmedia\//i.test(String(url));

/**
 * Sources of the whole conversation, appended turn by turn (de-duplicated by
 * URL, first turn that cited it wins). With `focusTurn` set — the user clicked
 * a turn's "Sources" pill — only that turn's sources are shown, with a
 * "Show all" link back to the conversation list.
 */
export default function SourcesListPanel({
  messages = [],
  focusTurn = null,
  onClearFocus,
  collapsed = false,
  onToggleCollapse,
}) {
  const allSources = [];
  const seen = new Set();
  messages.forEach((turn, turnIdx) => {
    (turn.sources || []).forEach((s) => {
      if (!s?.url || seen.has(s.url)) return;
      seen.add(s.url);
      allSources.push({ ...s, turnIndex: turnIdx, query: turn.query });
    });
  });

  const focused =
    focusTurn != null && messages[focusTurn]
      ? (messages[focusTurn].sources || []).map((s) => ({ ...s, turnIndex: focusTurn, query: messages[focusTurn].query }))
      : null;
  const displaySources = focused || allSources;
  const totalCount = displaySources.length;

  if (collapsed) {
    return (
      <aside className="ae-perplexity-sources-panel ae-panel-collapsed">
        <button
          type="button"
          className="ae-sidebar-toggle-btn"
          onClick={onToggleCollapse}
          title="Expand Sources panel"
          aria-label="Expand Sources panel"
        >
          ‹
        </button>
        <button
          type="button"
          className="ae-collapsed-icon-btn"
          onClick={onToggleCollapse}
          title={`Sources (${allSources.length})`}
        >
          <AeIcon name="datasheet" size={18} />
          {allSources.length > 0 && <span className="ae-collapsed-badge">{allSources.length}</span>}
        </button>
      </aside>
    );
  }

  return (
    <aside className="ae-perplexity-sources-panel">
      {/* Panel Header */}
      <div className="ae-sources-panel-header">
        <div className="ae-sources-title-wrap">
          <AeIcon name="datasheet" size={16} className="ae-sources-title-icon" />
          <h3 className="ae-sources-panel-title">Sources</h3>
          <span className="ae-sources-count-badge">{totalCount}</span>
        </div>
        <button
          type="button"
          className="ae-sidebar-toggle-btn"
          onClick={onToggleCollapse}
          title="Collapse Sources panel"
          aria-label="Collapse Sources panel"
        >
          ›
        </button>
      </div>

      {focused && (
        <div className="ae-sources-focus-bar">
          <span title={messages[focusTurn]?.query || ""}>
            Sources for Q{focusTurn + 1}
          </span>
          <button type="button" onClick={onClearFocus}>
            Show all ({allSources.length})
          </button>
        </div>
      )}

      {/* Sources List */}
      <div className="ae-sources-list">
        {displaySources.length === 0 ? (
          <div className="ae-sources-empty-state">
            <div className="ae-empty-icon-wrap">
              <AeIcon name="search" size={24} />
            </div>
            <div className="ae-empty-text">No sources yet</div>
            <div className="ae-empty-subtext">
              Sources referenced in your search results will appear here.
            </div>
          </div>
        ) : (
          displaySources.map((source, idx) => {
            const domain = (() => {
              try {
                return new URL(source.url).hostname.replace("www.", "");
              } catch {
                return "advancedenergy.com";
              }
            })();
            const pdf = isPdfUrl(source.url);

            return (
              <a
                key={`${source.url}-${idx}`}
                href={source.url}
                target="_blank"
                rel="noopener noreferrer"
                className="ae-source-card"
                title={`Open ${source.title} in a new tab`}
              >
                <div className="ae-source-card-top">
                  <span className="ae-source-card-index">[{idx + 1}]</span>
                  <span className="ae-source-card-domain">{domain}</span>
                  {source.query && (
                    <span className="ae-source-card-turn-tag" title={source.query}>
                      Q{source.turnIndex + 1}
                    </span>
                  )}
                </div>

                <span className="ae-source-card-kind">{pdf ? "PDF document" : "Product page"}</span>
                <div className="ae-source-card-title">{source.title}</div>

                {source.snippet && (
                  <div className="ae-source-card-snippet">{source.snippet}</div>
                )}

                <div className="ae-source-card-actions">
                  <span className="ae-source-card-open-btn">
                    <AeIcon name="external-link" size={12} />
                    <span>{pdf ? "Open PDF" : "Open product page"}</span>
                  </span>
                </div>
              </a>
            );
          })
        )}
      </div>
    </aside>
  );
}
