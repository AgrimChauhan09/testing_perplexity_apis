import { memo } from "react";
import { StreamMD } from "stream-md";
import "stream-md/styles.css";
import { stripCopilotStatusText } from "../utils/streamDisplay";
import { cleanAiResponseText, promoteFactLinesToLists } from "../utils/cleanAiResponseText";

export const StreamingMarkdown = memo(function StreamingMarkdown({ text }) {
  const stripped = stripCopilotStatusText(text ?? "");
  const body = promoteFactLinesToLists(cleanAiResponseText(stripped));
  if (!body.trim()) return null;
  return (
    <StreamMD
      text={body}
      theme="light"
      showCursor={false}
      className="ae-stream-md"
    />
  );
});
