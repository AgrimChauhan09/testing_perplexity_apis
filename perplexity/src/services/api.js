// api.js — public Direct Line endpoints only (no auth required)

const BASE_URL = import.meta.env.VITE_BACKEND_URL ?? "";

async function readSSEStream(res, onChunk) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop();

    for (const line of lines) {
      if (!line.startsWith("data: ")) continue;
      const raw = line.slice(6).trim();
      if (raw === "[DONE]") return;
      try {
        const chunk = JSON.parse(raw);
        if (chunk.type === "ping") continue;
        onChunk(chunk);
      } catch {
        // ignore malformed lines
      }
    }
  }
}

export async function startConversation() {
  throw new Error("Auth mode not supported in simulator.");
}

export async function askQuestion() {
  throw new Error("Auth mode not supported in simulator.");
}

export async function endConversation() {}

export async function startPublicConversation() {
  const res = await fetch(`${BASE_URL}/api/public/conversation/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
  });
  if (!res.ok) throw new Error(`Chat start failed: ${res.status} ${await res.text()}`);
  return res.json();
}

export async function askPublicQuestion(sessionId, message, onChunk) {
  const res = await fetch(`${BASE_URL}/api/public/conversation/ask`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify({ session_id: sessionId, message }),
  });
  if (!res.ok) throw new Error(`Message failed: ${res.status} ${await res.text()}`);
  return readSSEStream(res, onChunk);
}

export async function endPublicConversation(sessionId) {
  await fetch(`${BASE_URL}/api/public/conversation/${sessionId}`, {
    method: "DELETE",
  }).catch(() => {});
}
