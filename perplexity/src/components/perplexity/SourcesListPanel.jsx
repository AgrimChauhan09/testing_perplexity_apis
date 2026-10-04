import React from "react";
import AeIcon from "../AeIcon";

export default function SourcesListPanel({
  sources = [],
  messages = [],
  collapsed = false,
  onToggleCollapse,
}) {
  // Aggregate sources from all turns if needed or use passed sources
  const turnSources = [];
  messages.forEach((turn, turnIdx) => {
    if (turn.sources && turn.sources.length > 0) {
      turn.sources.forEach((s) => {
        turnSources.push({
          ...s,
          turnIndex: turnIdx,
          query: turn.query,
        });
      });
    }
  });

  const displaySources = sources.length > 0 ? sources : turnSources;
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
          title={`Sources (${totalCount})`}
        >
          <AeIcon name="datasheet" size={18} />
          {totalCount > 0 && <span className="ae-collapsed-badge">{totalCount}</span>}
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

            return (
              <a
                key={idx}
                href={source.url}
                target="_self"
                className="ae-source-card"
                title={`Open ${source.title} in this tab`}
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

                <div className="ae-source-card-title">{source.title}</div>

                {source.snippet && (
                  <div className="ae-source-card-snippet">{source.snippet}</div>
                )}

                <div className="ae-source-card-actions">
                  <span className="ae-source-card-open-btn">
                    <AeIcon name="external-link" size={12} />
                    <span>Open Source</span>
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
