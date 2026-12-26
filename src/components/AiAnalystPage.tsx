import React, { useEffect, useRef, useState } from "react";
import {
  Check,
  Copy,
  Cpu,
  Eye,
  Loader2,
  MessageSquarePlus,
  Send,
  ShieldCheck,
  ShieldOff,
  Trash2,
  X,
} from "lucide-react";
import {
  askAi,
  deleteAiChat,
  getAiChatMessages,
  getAiSettings,
  listAiChats,
  previewAiMask,
} from "../api";
import type {
  AiProvider,
  ChatMessage,
  ChatSession,
  MaskPreviewResult,
} from "../types";
import { formatDateTime } from "../utils/format";
import { MarkdownReport } from "./MarkdownReport";

interface AiAnalystPageProps {
  onOpenDocument: (docId: number, page?: number) => void;
}

const STARTER_PROMPTS = [
  "Summarize my lipid panel and Hemoglobin A1c trends with a table and source citations.",
  "Which lab results are currently flagged abnormal or borderline, and how have they changed?",
  "Summarize my recent Apple Health blood pressure, resting heart rate, HRV, and sleep trends.",
  "List my recent clinical procedures, imaging findings, and ECG classifications.",
  "Prepare a concise 1-page briefing of questions to ask my doctor at my next visit.",
];

export const AiAnalystPage: React.FC<AiAnalystPageProps> = ({ onOpenDocument }) => {
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<number | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [question, setQuestion] = useState("");
  const [yearScope, setYearScope] = useState("");
  const [catScope, setCatScope] = useState("");
  const [phiMasking, setPhiMasking] = useState(true);
  const [phiStrict, setPhiStrict] = useState(true);
  const [activeProvider, setActiveProvider] = useState<AiProvider | null>(null);
  const [activeModel, setActiveModel] = useState("");
  const [sending, setSending] = useState(false);
  const [pendingQuestion, setPendingQuestion] = useState<string | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [previewData, setPreviewData] = useState<MaskPreviewResult | null>(null);
  const [showPreview, setShowPreview] = useState(false);
  const [copiedMsgId, setCopiedMsgId] = useState<number | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);

  const loadSessions = async () => {
    try {
      const list = await listAiChats();
      setSessions(list);
    } catch {
      // ignore if DB unavailable
    }
  };

  useEffect(() => {
    void loadSessions();
    void getAiSettings()
      .then((s) => {
        setPhiMasking(s.piiMaskingEnabled);
        setPhiStrict(s.piiStrictMode);
        setActiveProvider(s.provider);
        setActiveModel(
          s.provider === "ollama"
            ? s.ollamaModel
            : s.provider === "openai"
              ? s.openaiModel
              : s.provider === "anthropic"
                ? s.anthropicModel
                : s.geminiModel
        );
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!activeSessionId) {
      setMessages([]);
      return;
    }
    void getAiChatMessages(activeSessionId)
      .then((msgs) => {
        setMessages(msgs);
        setTimeout(() => endRef.current?.scrollIntoView({ behavior: "smooth" }), 50);
      })
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, [activeSessionId]);

  useEffect(() => {
    if (!sending) {
      setElapsedSec(0);
      return;
    }
    const started = Date.now();
    const timer = setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - started) / 1000));
    }, 1000);
    return () => clearInterval(timer);
  }, [sending]);

  const buildScope = () => {
    const years = yearScope
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n >= 1980 && n <= 2040);
    return {
      years: years.length > 0 ? years : undefined,
      category: catScope || undefined,
    };
  };

  const handlePreviewMask = async () => {
    setError(null);
    const q = question.trim() || "Summarize my recent health records and labs";
    try {
      const res = await previewAiMask({
        sessionId: activeSessionId,
        question: q,
        scope: buildScope(),
        piiMaskingEnabled: phiMasking,
        piiStrictMode: phiStrict,
      });
      setPreviewData(res);
      setShowPreview(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSend = async (promptOverride?: string) => {
    const text = (promptOverride ?? question).trim();
    if (!text || sending) return;
    setSending(true);
    setPendingQuestion(text);
    if (!promptOverride) setQuestion("");
    setError(null);
    setTimeout(() => endRef.current?.scrollIntoView({ behavior: "smooth" }), 30);
    try {
      const res = await askAi({
        sessionId: activeSessionId,
        question: text,
        scope: buildScope(),
        piiMaskingEnabled: phiMasking,
        piiStrictMode: phiStrict,
      });
      setActiveSessionId(res.sessionId);
      setPendingQuestion(null);
      setMessages((prev) => [...prev, res.userMessage, res.assistantMessage]);
      await loadSessions();
      setTimeout(() => endRef.current?.scrollIntoView({ behavior: "smooth" }), 50);
    } catch (err) {
      if (!promptOverride) setQuestion(text);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPendingQuestion(null);
      setSending(false);
    }
  };

  const handleDeleteSession = async (id: number) => {
    try {
      await deleteAiChat(id);
      if (activeSessionId === id) {
        setActiveSessionId(null);
        setMessages([]);
      }
      await loadSessions();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCopyMessage = async (msg: ChatMessage) => {
    try {
      await navigator.clipboard.writeText(msg.content);
      setCopiedMsgId(msg.id);
      setTimeout(() => {
        setCopiedMsgId((cur) => (cur === msg.id ? null : cur));
      }, 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div className="ai-shell card">
      <aside className="ai-sidebar">
        <button
          type="button"
          className="btn btn-primary"
          style={{ width: "100%", justifyContent: "center" }}
          onClick={() => {
            setActiveSessionId(null);
            setMessages([]);
            setError(null);
          }}
        >
          <MessageSquarePlus size={14} />
          New Health Analysis
        </button>

        <div className="ai-sessions-list">
          {sessions.length === 0 ? (
            <div className="empty-state" style={{ padding: "18px 8px", fontSize: 12 }}>
              Saved conversations are stored inside your local <code>health.db</code>.
            </div>
          ) : (
            sessions.map((s) => (
              <div
                key={s.id}
                className={`ai-session-item ${activeSessionId === s.id ? "active" : ""}`}
                onClick={() => setActiveSessionId(s.id)}
              >
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="ai-session-title">{s.title}</div>
                  <div className="ai-session-meta">{s.messageCount} msgs</div>
                </div>
                <button
                  type="button"
                  className="pdf-icon-btn"
                  title="Delete chat"
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleDeleteSession(s.id);
                  }}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            ))
          )}
        </div>
      </aside>

      <div className="ai-main">
        <div className="ai-scope-bar">
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span style={{ fontSize: 12, fontWeight: 600, color: "#64748b" }}>Scope:</span>
            <input
              className="input"
              style={{ width: 140, padding: "4px 8px", fontSize: 12 }}
              value={yearScope}
              onChange={(e) => setYearScope(e.target.value)}
              placeholder="Years (e.g. 2024, 2025)"
            />
            <select
              className="select"
              style={{ padding: "4px 8px", fontSize: 12 }}
              value={catScope}
              onChange={(e) => setCatScope(e.target.value)}
            >
              <option value="">All Categories</option>
              <option value="clinical">clinical</option>
              <option value="imaging">imaging</option>
              <option value="prep">prep</option>
              <option value="admin">admin</option>
            </select>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            {activeProvider === "ollama" ? (
              <span className="badge ai-badge-local" title={`Local Ollama model: ${activeModel}`}>
                <Cpu size={12} style={{ marginRight: 4 }} />
                100% Local Ollama
              </span>
            ) : activeProvider ? (
              <span className="badge" style={{ textTransform: "capitalize" }} title={activeModel}>
                {activeProvider}
              </span>
            ) : null}

            <button
              type="button"
              className={`badge ai-mask-toggle ${phiMasking ? "on" : "off"}`}
              onClick={() => setPhiMasking((v) => !v)}
            >
              {phiMasking ? <ShieldCheck size={12} /> : <ShieldOff size={12} />}
              {phiMasking ? "PHI Masking ON" : "PHI Masking OFF"}
            </button>

            {phiMasking ? (
              <label style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11, color: "#475569" }}>
                <input
                  type="checkbox"
                  checked={phiStrict}
                  onChange={(e) => setPhiStrict(e.target.checked)}
                />
                Strict
              </label>
            ) : null}

            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void handlePreviewMask()}
            >
              <Eye size={13} />
              Inspect Payload
            </button>
          </div>
        </div>

        <div className="ai-messages">
          {messages.length === 0 && !sending ? (
            <div className="ai-empty">
              <div className="badge badge-teal" style={{ marginBottom: 10 }}>
                <ShieldCheck size={12} style={{ marginRight: 4 }} />
                Hybrid AI with Local PHI Shield
              </div>
              <h2 style={{ margin: "0 0 6px", fontSize: 20 }}>
                Ask anything about your health vault
              </h2>
              <p style={{ margin: "0 0 18px", fontSize: 13, color: "#475569" }}>
                Labs, vitals, medications, clinical events, and document excerpts are retrieved
                locally from your encrypted vault, scrubbed of patient names, DOBs, SSNs, MRNs,
                member IDs, and contact details (Strict mode), then answered with clickable
                document &amp; page citations.
              </p>
              <div className="ai-starter-list">
                {STARTER_PROMPTS.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    className="ai-starter-btn"
                    onClick={() => void handleSend(prompt)}
                    disabled={sending}
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="ai-thread">
              {messages.map((m) => (
                <div
                  key={m.id}
                  className={`ai-msg-row ${m.role === "user" ? "user" : "assistant"}`}
                >
                  <div className={m.role === "user" ? "ai-bubble-user" : "ai-bubble-assistant"}>
                    {m.role === "user" ? (
                      <div style={{ whiteSpace: "pre-wrap" }}>{m.content}</div>
                    ) : (
                      <MarkdownReport content={m.content} onOpenDocument={onOpenDocument} />
                    )}
                    <div className={`ai-msg-meta ${m.role}`}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <span>{formatDateTime(m.createdAt)}</span>
                        {m.piiRedactionCount > 0 ? (
                          <span className="md-phi-pill">{m.piiRedactionCount} PHI masked</span>
                        ) : null}
                        {m.model ? <span className="mono">{m.model}</span> : null}
                      </div>
                      {m.role === "assistant" ? (
                        <button
                          type="button"
                          className="btn btn-sm"
                          style={{ padding: "2px 6px", fontSize: 11 }}
                          onClick={() => void handleCopyMessage(m)}
                        >
                          {copiedMsgId === m.id ? <Check size={11} color="#059669" /> : <Copy size={11} />}
                          {copiedMsgId === m.id ? "Copied" : "Copy"}
                        </button>
                      ) : null}
                    </div>
                  </div>
                </div>
              ))}
              {sending && pendingQuestion ? (
                <div className="ai-msg-row user">
                  <div className="ai-bubble-user">
                    <div style={{ whiteSpace: "pre-wrap" }}>{pendingQuestion}</div>
                  </div>
                </div>
              ) : null}
              {sending ? (
                <div className="ai-msg-row assistant">
                  <div className="ai-bubble-assistant" style={{ minWidth: 280 }}>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, fontSize: 13 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <Loader2 size={15} className="spin" color="#0f766e" />
                        <span>
                          {phiMasking
                            ? phiStrict
                              ? "Scrubbing PHI (Strict) & querying "
                              : "Masking PHI & querying "
                            : "Querying "}
                          <strong>{activeProvider || "AI"}</strong>
                          {activeModel ? ` (${activeModel})` : ""}…
                        </span>
                      </div>
                      <span className="mono" style={{ fontSize: 11, color: "#64748b", flexShrink: 0 }}>
                        {elapsedSec}s
                      </span>
                    </div>
                    <div className="ai-progress-track" style={{ marginTop: 8 }}>
                      <div className="ai-progress-indeterminate" />
                    </div>
                  </div>
                </div>
              ) : null}
              <div ref={endRef} />
            </div>
          )}
        </div>

        {error ? (
          <div className="error-banner" style={{ margin: "0 16px 8px" }}>
            {error}
          </div>
        ) : null}

        <div className="ai-composer">
          <input
            className="input"
            style={{ flex: 1, padding: "10px 14px" }}
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void handleSend();
              }
            }}
            placeholder="Ask about labs, BP/HRV/sleep trends, medications, imaging, or doctor prep..."
          />
          <button
            type="button"
            className="btn btn-primary"
            disabled={sending || !question.trim()}
            onClick={() => void handleSend()}
          >
            {sending ? <Loader2 size={14} className="spin" /> : <Send size={14} />}
            {sending ? "Thinking..." : "Ask"}
          </button>
        </div>
      </div>

      {showPreview && previewData ? (
        <div className="ai-modal-backdrop" onClick={() => setShowPreview(false)}>
          <div className="ai-modal" onClick={(e) => e.stopPropagation()}>
            <div className="ai-modal-header">
              <div>
                <h3 className="section-title">Exact Outbound AI Payload Preview</h3>
                <div style={{ fontSize: 12, color: "#64748b", marginTop: 2 }}>
                  {previewData.contextDocCount} docs · {previewData.contextLabCount} labs ·{" "}
                  {previewData.contextEventCount} events ·{" "}
                  <strong style={{ color: "#059669" }}>
                    {previewData.redactionCount} sensitive tokens redacted
                  </strong>
                  {Object.keys(previewData.tokenTypes).length > 0
                    ? ` (${Object.entries(previewData.tokenTypes)
                        .map(([k, v]) => `${k}: ${v}`)
                        .join(", ")})`
                    : ""}
                </div>
              </div>
              <button
                type="button"
                className="pdf-icon-btn"
                onClick={() => setShowPreview(false)}
                title="Close preview"
              >
                <X size={16} />
              </button>
            </div>
            <pre className="ai-modal-body">{previewData.promptPreview}</pre>
          </div>
        </div>
      ) : null}
    </div>
  );
};
