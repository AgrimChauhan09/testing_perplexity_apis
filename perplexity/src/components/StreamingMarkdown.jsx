import { memo } from "react";
import { StreamMD } from "stream-md";
import "stream-md/styles.css";
import { stripCopilotStatusText } from "../utils/streamDisplay";
import { cleanAiResponseText, hasSpecComparisonTable, promoteFactLinesToLists } from "../utils/cleanAiResponseText";

export const StreamingMarkdown = memo(function StreamingMarkdown({ text }) {
  const stripped = stripCopilotStatusText(text ?? "");
  const cleaned = promoteFactLinesToLists(cleanAiResponseText(stripped))
    .replace(/\\([\[\]\(\)])/g, "$1");
  const body = cleaned.replace(
    /\]\(\/api\/datasheet\/view\?url=([^\s)]+)\)/g,
    (_, url) => "](" + window.location.origin + "/api/datasheet/view?url=" + url + ")"
  );
  if (!body.trim()) return null;
  return (
    <StreamMD
      text={body}
      theme="light"
      showCursor={false}
      className={hasSpecComparisonTable(body) ? "ae-stream-md ae-spec-comparison" : "ae-stream-md"}
    />
  );
});
