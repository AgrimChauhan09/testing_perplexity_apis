const MARKDOWN_HEADING = /^#{1,4}\s+(.+)$/;
const BOLD_HEADING = /^\*\*(.+?)\*\*\s*$/;

/**
 * Split assistant markdown into scannable sections (## headings or **bold** lines).
 * @param {string} body
 * @returns {Array<{ title: string|null, content: string, badges: Array<{type:string,label:string}>, defaultOpen: boolean }>}
 */
export function parseMessageSections(body) {
  if (!body?.trim()) return [];

  const lines = body.split("\n");
  const sections = [];
  let preamble = [];
  let current = null;

  const flushPreamble = () => {
    const text = preamble.join("\n").trim();
    if (text) {
      sections.push({
        title: null,
        content: text,
        badges: [],
        defaultOpen: true,
      });
    }
    preamble = [];
  };

  const flushCurrent = () => {
    if (!current) return;
    const content = current.contentLines.join("\n").trim();
    if (content || current.title) {
      sections.push({
        title: current.title,
        content,
        badges: current.badges,
        defaultOpen: current.defaultOpen,
      });
    }
    current = null;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const mdHeading = trimmed.match(MARKDOWN_HEADING);
    const boldHeading = !mdHeading && trimmed.match(BOLD_HEADING);

    if (mdHeading || boldHeading) {
      if (current) flushCurrent();
      else flushPreamble();

      const rawTitle = (mdHeading?.[1] ?? boldHeading?.[1]).trim();
      const { title, badges } = parseTitleBadges(rawTitle);
      const titledCount = sections.filter((s) => s.title).length;

      current = {
        title,
        badges,
        contentLines: [],
        defaultOpen: shouldDefaultOpen(title, titledCount),
      };
      continue;
    }

    if (current) current.contentLines.push(line);
    else preamble.push(line);
  }

  if (current) flushCurrent();
  else flushPreamble();

  const merged = [];
  for (const section of sections) {
    const last = merged[merged.length - 1];
    if (
      last?.title &&
      section.title &&
      last.title.toLowerCase() === section.title.toLowerCase()
    ) {
      const a = String(last.content || "").trim();
      const b = String(section.content || "").trim();
      last.content = [a, b].filter(Boolean).join("\n\n");
      last.defaultOpen = last.defaultOpen || section.defaultOpen;
      continue;
    }
    merged.push(section);
  }

  return merged.filter((s) => s.title || s.content?.trim());
}

/** Use card layout when there are multiple titled sections or intro + titled blocks. */
export function shouldUseSectionedLayout(sections) {
  const titled = sections.filter((s) => s.title);
  if (
    titled.length === 1 &&
    titled[0].title?.toLowerCase() === "datasheet" &&
    !sections.some((s) => !s.title)
  ) {
    return false;
  }
  return titled.length >= 2 || (titled.length === 1 && sections.some((s) => !s.title));
}

function parseTitleBadges(rawTitle) {
  const badges = [];
  let title = rawTitle;

  if (/\[(VERIFIED|verified)\]/i.test(title)) {
    badges.push({ type: "verified", label: "Verified" });
    title = title.replace(/\[(VERIFIED|verified)\]/gi, "").trim();
  }

  title = title.replace(/\s{2,}/g, " ").replace(/[.:]+$/, "").trim();
  return { title, badges };
}

function shouldDefaultOpen(title, titledIndexBefore) {
  if (titledIndexBefore === 0) return true;
  if (/specification|overview|summary|availability|pricing|orderable|part number/i.test(title)) {
    return true;
  }
  return false;
}
