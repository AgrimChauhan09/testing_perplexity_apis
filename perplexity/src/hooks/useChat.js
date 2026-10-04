// src/hooks/useChat.js
import { useState, useCallback, useRef } from "react";
import {
  startConversation,
  askQuestion,
  endConversation,
  startPublicConversation,
  askPublicQuestion,
  endPublicConversation,
} from "../services/api";
import {
  appendStreamingChunk,
  extractCopilotStatusLine,
  STREAM_STATUS_LABELS,
} from "../utils/streamDisplay";

const STATUS_ROTATE_MS = 2800;

/** Batch React updates to one frame — pairs with stream-md incremental DOM. */
function createFrameBatcher(patchFn) {
  let pending = null;
  let rafId = null;

  return {
    push(patch) {
      pending = { ...pending, ...patch };
      if (rafId == null) {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          if (pending) {
            patchFn(pending);
            pending = null;
          }
        });
      }
    },
    flush(finalPatch) {
      if (rafId != null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      pending = null;
      patchFn(finalPatch);
    },
    cancel() {
      if (rafId != null) cancelAnimationFrame(rafId);
      rafId = null;
      pending = null;
    },
  };
}

export function useChat({ getAccessToken, isPublic = false }) {
  const [messages, setMessages] = useState([]);
  const [sessionId, setSessionId] = useState(null);
  const [status, setStatus] = useState("idle");
  const [error, setError] = useState(null);
  const streamingIdRef = useRef(null);
  const connectRunIdRef = useRef(0);

  const addMessage = (role, text, extra = {}) => {
    const id = crypto.randomUUID();
    setMessages((prev) => [...prev, { id, role, text, ...extra }]);
    return id;
  };

  const patchMessage = (id, patch) =>
    setMessages((prev) =>
      prev.map((m) => (m.id === id ? { ...m, ...patch } : m))
    );

  const connect = useCallback(async () => {
    const runId = ++connectRunIdRef.current;
    setStatus("connecting");
    setError(null);
    try {
      const payload = isPublic
        ? await startPublicConversation()
        : await startConversation(await getAccessToken());
      const { session_id, greeting } = payload;
      if (runId !== connectRunIdRef.current) return;
      setSessionId(session_id);
      if (greeting?.trim()) {
        addMessage("assistant", greeting.trim());
      }
      setStatus("ready");
    } catch (err) {
      if (runId !== connectRunIdRef.current) return;
      setError(err.message);
      setStatus("error");
    }
  }, [getAccessToken, isPublic]);

  const send = useCallback(
    async (text) => {
      if (!sessionId || status === "thinking") return;
      if (!text.trim()) return;

      addMessage("user", text);
      setStatus("thinking");

      const botId = addMessage("assistant", "", {
        streaming: true,
        streamPhase: "waiting",
        statusLabel: STREAM_STATUS_LABELS[0],
      });
      streamingIdRef.current = botId;

      let accumulated = "";
      let statusIdx = 0;
      let statusTimer = null;

      const clearStatusTimer = () => {
        if (statusTimer) {
          clearInterval(statusTimer);
          statusTimer = null;
        }
      };

      const batcher = createFrameBatcher((patch) => patchMessage(botId, patch));

      const pushStreamState = (raw, stillStreaming) => {
        const hasContent = Boolean(raw?.trim());
        const copilotStatus = extractCopilotStatusLine(raw);
        batcher.push({
          text: raw,
          streaming: stillStreaming,
          streamPhase: hasContent ? "content" : "waiting",
          statusLabel: hasContent
            ? undefined
            : copilotStatus || STREAM_STATUS_LABELS[statusIdx],
        });
      };

      statusTimer = setInterval(() => {
        statusIdx = (statusIdx + 1) % STREAM_STATUS_LABELS.length;
        if (!accumulated.trim()) {
          batcher.push({
            statusLabel:
              extractCopilotStatusLine(accumulated) ||
              STREAM_STATUS_LABELS[statusIdx],
          });
        }
      }, STATUS_ROTATE_MS);

      // Track whether we received incremental typing chunks (Agents SDK)
      // or a single complete message (Direct Line / public mode).
      let hadTypingChunks = false;
      // Track whether an error chunk was received — prevents the message from
      // being silently deleted after askFn resolves with empty accumulated text.
      let hadError = false;

      try {
        const askFn = isPublic
          ? (cb) => askPublicQuestion(sessionId, text, cb)
          : async (cb) => {
              const token = await getAccessToken();
              return askQuestion(token, sessionId, text, cb);
            };

        await askFn((chunk) => {
          if (chunk.type === "ping") return;

          if (chunk.type === "error") {
            hadError = true;
            clearStatusTimer();
            batcher.cancel();
            patchMessage(botId, {
              text: `⚠️ ${chunk.text}`,
              streaming: false,
              streamPhase: undefined,
              isError: true,
            });
            return;
          }

          if (chunk.type === "typing" && chunk.text) {
            hadTypingChunks = true;
            accumulated = appendStreamingChunk(accumulated, chunk.text);
            pushStreamState(accumulated, true);
            return;
          }

          if (chunk.text) {
            // Direct Line sends the full message at once — store it,
            // simulation loop below will reveal it word-by-word.
            accumulated = chunk.text;
          }
        });

        clearStatusTimer();

        if (hadError) {
          // Error already patched into the bot bubble — leave it visible.
        } else if (!accumulated.trim()) {
          batcher.cancel();
          setMessages((prev) => prev.filter((m) => m.id !== botId));
        } else if (!hadTypingChunks) {
          // Direct Line: simulate incremental reveal so stream-md animates.
          // Target ~4 s total for a typical response.
          const fullText = accumulated;
          const STEP_MS = 16; // ~60fps
          const CHARS_PER_STEP = Math.max(
            2,
            Math.ceil(fullText.length / (4000 / STEP_MS)) // ~4 s total
          );
          await new Promise((resolve) => {
            let pos = 0;
            const step = () => {
              pos = Math.min(pos + CHARS_PER_STEP, fullText.length);
              batcher.push({
                text: fullText.slice(0, pos),
                streaming: pos < fullText.length,
                streamPhase: "content",
              });
              if (pos < fullText.length) {
                setTimeout(step, STEP_MS);
              } else {
                resolve();
              }
            };
            step();
          });
          batcher.flush({
            text: accumulated,
            streaming: false,
            streamPhase: undefined,
          });
        } else {
          batcher.flush({
            text: accumulated,
            streaming: false,
            streamPhase: undefined,
          });
        }
      } catch (err) {
        clearStatusTimer();
        batcher.cancel();
        patchMessage(botId, {
          text: `⚠️ ${err.message}`,
          streaming: false,
          streamPhase: undefined,
          isError: true,
        });
        setError(err.message);
      } finally {
        setStatus("ready");
        streamingIdRef.current = null;
      }
    },
    [sessionId, status, getAccessToken, isPublic]
  );

  const reset = useCallback(async () => {
    connectRunIdRef.current += 1;
    if (sessionId) {
      if (isPublic) {
        endPublicConversation(sessionId);
      } else {
        const token = await getAccessToken().catch(() => null);
        if (token) endConversation(token, sessionId);
      }
    }
    setMessages([]);
    setSessionId(null);
    setStatus("idle");
    setError(null);
  }, [sessionId, getAccessToken, isPublic]);

  return { messages, status, error, connect, send, reset };
}
