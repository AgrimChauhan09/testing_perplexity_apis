import { useState, memo } from "react";
import { parseMessageSources } from "../utils/parseMessageSources";
import { parseMessageSections, shouldUseSectionedLayout } from "../utils/parseMessageSections";
import { StreamingMarkdown } from "./StreamingMarkdown";
import { hasSpecComparisonTable } from "../utils/cleanAiResponseText";

function StreamStatus({ label }) {
  return (
    <div className="ae-stream-status">
      <span className="ae-stream-dots" aria-hidden="true"><span /><span /><span /></span>
      <span className="ae-stream-status-label">{label}</span>
    </div>
  );
}

function VerifiedBadge() {
  return (
    <span className="ae-verified-badge" aria-label="Verified">
      Verified
    </span>
  );
}

function SectionBlock({ title, badges, defaultOpen, children }) {
  const [open, setOpen] = useState(defaultOpen);
  const hasVerified = badges.some((b) => b.type === "verified");

  return (
    <section className={`ae-chat-section ${open ? "ae-chat-section-open" : "ae-chat-section-closed"}`}>
      <button
        type="button"
        className="ae-chat-section-toggle"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        <span className="ae-chat-section-title-wrap">
          <span className="ae-chat-section-title">{title}</span>
          {hasVerified && <VerifiedBadge />}
        </span>
        <svg
          className="ae-chat-section-chevron"
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          aria-hidden="true"
        >
          <path d="M6 9l6 6 6-6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && <div className="ae-chat-section-body">{children}</div>}
    </section>
  );
}

function SourcesList({ sources }) {
  const [open, setOpen] = useState(false);
  if (!sources.length) return null;

  return (
    <div className={`ae-sources ae-sources-collapsible ${open ? "ae-sources-open" : ""}`}>
      <button
        type="button"
        className="ae-sources-toggle"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        <span>Sources ({sources.length})</span>
        <svg
          className="ae-sources-chevron"
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          aria-hidden="true"
        >
          <path d="M6 9l6 6 6-6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && (
        <ol className="ae-sources-list">
          {sources.map((s) => (
            <li key={s.id}>
              <a href={s.url} target="_blank" rel="noopener noreferrer">{s.title}</a>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function SectionedMarkdown({ sections }) {
  return (
    <div className="ae-chat-md ae-chat-md-sectioned">
      {sections.map((section, idx) => {
        if (!section.title) {
          return (
            <div key={`intro-${idx}`} className="ae-chat-section ae-chat-section-intro">
              <StreamingMarkdown text={section.content} />
            </div>
          );
        }

        let sectionBody = section.content;
        if (section.title?.toLowerCase() === "datasheet") {
          sectionBody = String(sectionBody || "")
            .replace(/^#{1,4}\s*Datasheet\s*\n?/im, "")
            .trim();
        }
        return (
          <SectionBlock
            key={`${section.title}-${idx}`}
            title={section.title}
            badges={section.badges}
            defaultOpen={section.defaultOpen}
          >
            <StreamingMarkdown text={sectionBody} />
          </SectionBlock>
        );
      })}
    </div>
  );
}

export const BotMessageContent = memo(function BotMessageContent({ msg }) {
  const parsed = msg.streaming ? null : parseMessageSources(msg.text ?? "");
  const displayText = msg.streaming ? (msg.text ?? "") : (parsed?.body ?? "");

  if (!displayText.trim()) {
    if (!msg.streaming) return <span className="ae-chat-ellipsis">…</span>;
    return <StreamStatus label={msg.statusLabel || "Searching knowledge sources…"} />;
  }

  const sections = msg.streaming || hasSpecComparisonTable(displayText) ? [] : parseMessageSections(displayText);
  const useSections = !msg.streaming && shouldUseSectionedLayout(sections);

  return (
    <>
      {useSections ? (
        <SectionedMarkdown sections={sections} />
      ) : (
        <div className="ae-chat-md">
          <StreamingMarkdown text={displayText} />
        </div>
      )}
      {!msg.streaming && parsed?.sources?.length > 0 && (
        <SourcesList sources={parsed.sources} />
      )}
    </>
  );
});
