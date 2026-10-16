import { useState, useEffect, useRef, memo } from "react";
import { useChat } from "../hooks/useChat";
import { BotMessageContent } from "./BotMessageContent";
import { LOGO_CHAT_LOCAL, CHAT_AVATAR } from "../constants/brand";

// ── AE logo mark (header + bot avatar) ───────────────────────────────────────
function ChatLogoMark({ variant = "avatar" }) {
  const isHeader = variant === "header";
  return (
    <span className={isHeader ? "ae-chat-header-logo" : "ae-chat-avatar"} aria-hidden="true">
      <img
        src={isHeader ? LOGO_CHAT_LOCAL : CHAT_AVATAR}
        alt=""
        className={isHeader ? "ae-chat-header-logo-img" : "ae-chat-avatar-img"}
      />
    </span>
  );
}

// ── Typing indicator ─────────────────────────────────────────────────────────
function TypingDots() {
  return (
    <div className="ae-chat-typing">
      <span /><span /><span />
    </div>
  );
}

// ── Talk to a Human ───────────────────────────────────────────────────────────
function TalkToHuman({ onRaiseTicket }) {
  return (
    <div className="ae-talk-human">
      <span className="ae-talk-human-label">Need more help?</span>
      <button
        type="button"
        onClick={onRaiseTicket}
        className="ae-talk-human-btn"
      >
        <span className="ae-talk-human-icon" aria-hidden="true">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M20 21v-2a4 4 0 00-4-4H8a4 4 0 00-4 4v2" strokeLinecap="round" strokeLinejoin="round" />
            <circle cx="12" cy="7" r="4" />
          </svg>
        </span>
        <span className="ae-talk-human-text">Talk to a Human</span>
        <span className="ae-talk-human-arrow" aria-hidden="true">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
            <path d="M7 17L17 7M17 7H9M17 7v8" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </span>
      </button>
    </div>
  );
}

// ── Single message bubble ─────────────────────────────────────────────────────
const ChatMessage = memo(function ChatMessage({ msg, onRaiseTicket }) {
  const isUser = msg.role === "user";
  const showHumanLink =
    !isUser &&
    !msg.streaming &&
    !msg.isError &&
    Boolean((msg.text ?? "").trim());

  return (
    <div className={`ae-chat-msg ${isUser ? "ae-chat-msg-user" : "ae-chat-msg-bot"}`}>
      {!isUser && <ChatLogoMark variant="avatar" />}
      <div className={`ae-chat-msg-col ${isUser ? "ae-chat-msg-col-user" : ""}`}>
        <div className={`ae-chat-bubble ${isUser ? "ae-bubble-user" : "ae-bubble-bot ae-bubble-bot-rich"} ${msg.isError ? "ae-bubble-error" : ""}`}>
          {isUser || msg.isError
            ? msg.text || (msg.streaming ? null : "…")
            : <BotMessageContent msg={msg} />
          }
        </div>
        {showHumanLink && <TalkToHuman onRaiseTicket={onRaiseTicket} />}
      </div>
    </div>
  );
}, (prev, next) =>
  prev.msg.id === next.msg.id &&
  prev.msg.text === next.msg.text &&
  prev.msg.streaming === next.msg.streaming &&
  prev.msg.streamPhase === next.msg.streamPhase &&
  prev.msg.statusLabel === next.msg.statusLabel &&
  prev.msg.isError === next.msg.isError &&
  prev.onRaiseTicket === next.onRaiseTicket
);

// ── Main ChatWidget ───────────────────────────────────────────────────────────
export default function ChatWidget() {
  const [open, setOpen] = useState(false);
  const [minimized, setMinimized] = useState(false);
  const [input, setInput] = useState("");
  const [ticketOpen, setTicketOpen] = useState(false);
  const [ticketSubject, setTicketSubject] = useState("");
  const [ticketEmail, setTicketEmail] = useState("");
  const [ticketDescription, setTicketDescription] = useState("");
  const [ticketState, setTicketState] = useState({ loading: false, error: "", success: "" });
  const messagesRef = useRef(null);
  const inputRef = useRef(null);

  const { messages, status, error, connect, send, reset } = useChat({
    getAccessToken: null,
    isPublic: true,
  });

  // Auto-connect when widget first opens
  useEffect(() => {
    if (open && !minimized && status === "idle") {
      connect();
    }
  }, [open, minimized, status, connect]);

  // Keep scroll pinned to bottom
  useEffect(() => {
    const el = messagesRef.current;
    if (!el) return;
    requestAnimationFrame(() => {
      el.scrollTop = el.scrollHeight;
    });
  }, [messages]);

  // Focus input when opened
  useEffect(() => {
    if (open && !minimized) {
      setTimeout(() => inputRef.current?.focus(), 50);
    }
  }, [open, minimized]);

  const handleSend = async () => {
    const text = input.trim();
    if (!text || status === "thinking") return;
    setInput("");
    await send(text);
  };

  const handleKey = (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const handleClose = () => {
    setOpen(false);
    setMinimized(false);
    reset();
  };

  const handleMinimize = () => setMinimized((m) => !m);

  const openTicketForm = () => {
    const lastUserMessage = [...messages].reverse().find((message) => message.role === "user")?.text || "";
    setTicketSubject(lastUserMessage.slice(0, 160));
    setTicketDescription(lastUserMessage);
    setTicketState({ loading: false, error: "", success: "" });
    setTicketOpen(true);
  };

  const submitTicket = async (event) => {
    event.preventDefault();
    setTicketState({ loading: true, error: "", success: "" });
    try {
      const response = await fetch("/api/tickets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          subject: ticketSubject || "Support request",
          contactEmail: ticketEmail,
          description: ticketDescription,
          source: "chat_widget_ticket_form",
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "Could not create support ticket.");
      setTicketState({ loading: false, error: "", success: `Ticket ${data.ticket?.ticketId} is open. Our support team will contact you at ${ticketEmail}.` });
      setTicketDescription("");
    } catch (error) {
      setTicketState({ loading: false, error: error.message, success: "" });
    }
  };

  return (
    <>
      {/* ── Floating chat button (when closed) ── */}
      {!open && (
        <button
          className="ae-chat-fab ae-chat-fab-icon"
          onClick={() => { setOpen(true); setMinimized(false); }}
          aria-label="Open chat"
        >
          <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      )}

      {/* ── Chat window ── */}
      {open && (
        <div className={`ae-chat-window ${minimized ? "ae-chat-minimized" : ""}`}>
          {/* Header */}
          <div className="ae-chat-header">
            <div className="ae-chat-header-left">
              <ChatLogoMark variant="header" />
              <span className="ae-chat-header-title">Chat</span>
            </div>
            <div className="ae-chat-header-actions">
              <button
                className="ae-chat-hdr-btn"
                onClick={handleMinimize}
                aria-label={minimized ? "Expand" : "Minimize"}
                title={minimized ? "Expand" : "Minimize"}
              >
                {minimized ? (
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                    <path d="M18 15l-6-6-6 6" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                ) : (
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                    <path d="M6 9l6 6 6-6" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                )}
              </button>
              <button
                className="ae-chat-hdr-btn"
                onClick={handleClose}
                aria-label="Close chat"
                title="Close"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                  <path d="M18 6L6 18M6 6l12 12" strokeLinecap="round" />
                </svg>
              </button>
            </div>
          </div>

          {/* Body (hidden when minimized) */}
          {!minimized && (
            <>
              {/* Messages */}
              <div className="ae-chat-messages" ref={messagesRef}>
                {status === "connecting" && messages.length === 0 && (
                  <div className="ae-chat-connecting">
                    <TypingDots />
                    <span>Connecting…</span>
                  </div>
                )}

                {messages.map((msg) => (
                  <ChatMessage key={msg.id} msg={msg} onRaiseTicket={openTicketForm} />
                ))}

                {status === "thinking" && messages.at(-1)?.role !== "assistant" && (
                  <div className="ae-chat-msg ae-chat-msg-bot">
                    <ChatLogoMark variant="avatar" />
                    <div className="ae-chat-bubble ae-bubble-bot">
                      <TypingDots />
                    </div>
                  </div>
                )}

                {error && status === "error" && (
                  <div className="ae-chat-error-bar">
                    {error} —{" "}
                    <button onClick={connect}>Retry</button>
                  </div>
                )}
              </div>

              {ticketOpen && (
                <div className="ae-ticket-form-wrap">
                  <div className="ae-ticket-form-head">
                    <div><strong>Raise a support ticket</strong><span>Our human support team will follow up.</span></div>
                    <button type="button" onClick={() => setTicketOpen(false)} aria-label="Close ticket form">×</button>
                  </div>
                  {ticketState.success ? (
                    <div className="ae-ticket-success">✓ {ticketState.success}</div>
                  ) : (
                    <form className="ae-ticket-form" onSubmit={submitTicket}>
                      <input value={ticketSubject} onChange={(event) => setTicketSubject(event.target.value)} placeholder="Subject" maxLength="160" />
                      <input type="email" value={ticketEmail} onChange={(event) => setTicketEmail(event.target.value)} placeholder="Your work email" required />
                      <textarea value={ticketDescription} onChange={(event) => setTicketDescription(event.target.value)} placeholder="Describe the issue, order number, or technical requirement" minLength="10" maxLength="5000" required />
                      {ticketState.error && <div className="ae-ticket-form-error">{ticketState.error}</div>}
                      <button type="submit" disabled={ticketState.loading}>{ticketState.loading ? "Creating ticket…" : "Create ticket"}</button>
                    </form>
                  )}
                </div>
              )}

              {/* Input bar */}
              <div className="ae-chat-input-bar">
                <textarea
                  ref={inputRef}
                  className="ae-chat-input"
                  rows={1}
                  placeholder={status === "ready" ? "Type a message…" : "Connecting…"}
                  disabled={status !== "ready"}
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={handleKey}
                />
                <button
                  className="ae-chat-send-btn"
                  onClick={handleSend}
                  disabled={!input.trim() || status !== "ready"}
                  aria-label="Send"
                >
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M22 2L11 13M22 2L15 22l-4-9-9-4 20-7z" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </button>
              </div>

              {/* Powered-by */}
              <div className="ae-chat-footer">
                Powered by Advanced Energy AI Agent
              </div>
            </>
          )}
        </div>
      )}
    </>
  );
}
