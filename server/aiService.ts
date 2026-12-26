import fs from "node:fs";
import path from "node:path";
import type { SqlDbLike } from "./db.js";
import { readAiSettings, type AiProvider, type AiSettings } from "./aiSettings.js";
import { getDbPath, withDb, withWriteDb } from "./db.js";
import { detectPatientNamesFromText, maskPhi, unmaskPhi } from "./phiMasker.js";

export interface OllamaModelInfo {
  name: string;
  sizeBytes: number;
  parameterSize: string | null;
}

export interface OpenAiModelInfo {
  id: string;
  created: number;
}

export interface ChatSession {
  id: number;
  title: string;
  messageCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface ChatMessage {
  id: number;
  sessionId: number;
  role: "user" | "assistant";
  content: string;
  model: string | null;
  piiRedactionCount: number;
  createdAt: string;
}

export interface AiAskScope {
  years?: number[];
  category?: string;
}

export interface AiAskRequest {
  sessionId?: number | null;
  question: string;
  scope?: AiAskScope;
  piiMaskingEnabled?: boolean;
  piiStrictMode?: boolean;
}

export interface MaskPreviewResult {
  contextDocCount: number;
  contextLabCount: number;
  contextEventCount: number;
  redactionCount: number;
  tokenTypes: Record<string, number>;
  promptPreview: string;
}

export interface AiAskResponse {
  sessionId: number;
  userMessage: ChatMessage;
  assistantMessage: ChatMessage;
  contextDocCount: number;
  redactionCount: number;
}

export interface AiCompletionParams {
  provider: AiProvider;
  apiKey: string;
  model: string;
  baseUrl?: string;
  systemPrompt: string;
  userPrompt: string;
  jsonMode?: boolean;
}

const HEALTH_STOP_WORDS = new Set([
  "a", "an", "the", "and", "or", "but", "in", "on", "at", "to", "for", "of", "with", "by", "from", "as",
  "is", "was", "were", "are", "be", "been", "being", "have", "has", "had", "do", "does", "did",
  "will", "would", "could", "should", "can", "may", "might",
  "what", "which", "who", "whom", "when", "where", "why", "how",
  "my", "me", "i", "we", "our", "us", "you", "your", "it", "its", "this", "that", "these", "those",
  "all", "any", "some", "much", "many", "more", "most", "about", "into", "over", "after", "before",
  "show", "tell", "give", "list", "find", "get", "summarize", "summary", "please", "compare",
  "last", "recent", "latest", "year", "years", "health", "medical", "records", "record", "document",
  "documents", "file", "files", "doc", "docs", "look", "again", "check", "verify", "explain", "source",
]);

const CORE_LABS = [
  "Total Cholesterol",
  "LDL Cholesterol",
  "HDL Cholesterol",
  "Triglycerides",
  "LDL-P",
  "Hemoglobin A1c",
  "Glucose",
  "Myeloperoxidase (MPO)",
  "PSA",
  "TSH",
  "Creatinine",
  "eGFR",
  "Vitamin D, 25-OH",
  "Ferritin",
  "Hemoglobin",
  "Platelets",
];

const SYSTEM_PROMPT = [
  "You are HealthVault AI Analyst, a careful personal health records assistant.",
  "Answer strictly using the provided HealthVault context (labs, vitals, medications, immunizations, clinical events, ECG summaries, and medical document excerpts).",
  "Never invent values, dates, diagnoses, or citations that are not present in the context. If data is missing, state that clearly.",
  "When citing documents or lab results linked to a document, use inline citations exactly like [Doc #12] or [Doc #12, p.2] so the UI can turn them into clickable links.",
  "Present multi-date trends and comparisons as clean GitHub-Flavored Markdown tables.",
  "When masked placeholder tokens such as [PATIENT-1], [SURNAME-1], [DOB-1], [SSN-1], [MRN-1], [MEMBER-ID-1], [ACCT-1], [PHONE-1], [EMAIL-1], [ADDR-1], or [ORDER-1] appear, keep them verbatim so HealthVault can restore display names locally.",
  "End clinical summaries with a brief 1-sentence note to verify findings and medical decisions with your physician.",
].join("\n");

function normalizeOllamaBaseUrl(baseUrl?: string): string {
  const raw = (baseUrl ?? "").trim() || "http://127.0.0.1:11434";
  return raw.replace(/\/+$/, "");
}

function stripThinkingBlocks(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
}

export function getProviderConfig(
  settings: AiSettings,
  purpose: "chat" | "extract" = "chat"
): {
  provider: AiProvider;
  apiKey: string;
  model: string;
  baseUrl?: string;
} {
  switch (settings.provider) {
    case "ollama":
      return {
        provider: "ollama",
        apiKey: "",
        baseUrl: normalizeOllamaBaseUrl(settings.ollamaBaseUrl),
        model: settings.ollamaModel.trim() || "qwen3.5:latest",
      };
    case "openai":
      return {
        provider: "openai",
        apiKey: settings.openaiApiKey.trim(),
        model:
          purpose === "extract"
            ? settings.openaiExtractModel.trim() || settings.openaiModel.trim() || "gpt-4.1-mini"
            : settings.openaiModel.trim() || "gpt-4.1",
      };
    case "anthropic":
      return {
        provider: "anthropic",
        apiKey: settings.anthropicApiKey.trim(),
        model: settings.anthropicModel.trim() || "claude-sonnet-4-6",
      };
    case "gemini":
    default:
      return {
        provider: "gemini",
        apiKey: settings.geminiApiKey.trim(),
        model: settings.geminiModel.trim() || "gemini-2.5-flash",
      };
  }
}

export function filterAndSortOpenAiChatModels(
  raw: Array<{ id?: string; created?: number }>
): OpenAiModelInfo[] {
  const allowRe = /^(?:gpt-(?:4|5|6)|o[1-9]|chatgpt-)/i;
  const denyRe =
    /(?:audio|realtime|tts|transcribe|search|image|embedding|moderation|instruct|codex|whisper|dall-e|sora|diarize)/i;
  const datedSuffixRe = /-20\d\d-\d\d-\d\d$/;

  const seen = new Set<string>();
  const filtered: OpenAiModelInfo[] = [];
  for (const item of raw) {
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id || seen.has(id)) continue;
    if (!allowRe.test(id) || denyRe.test(id)) continue;
    seen.add(id);
    filtered.push({
      id,
      created: typeof item.created === "number" ? item.created : 0,
    });
  }

  filtered.sort((a, b) => {
    const aDated = datedSuffixRe.test(a.id) ? 1 : 0;
    const bDated = datedSuffixRe.test(b.id) ? 1 : 0;
    if (aDated !== bDated) return aDated - bDated;
    if (b.created !== a.created) return b.created - a.created;
    return a.id.localeCompare(b.id);
  });

  return filtered;
}

export async function listOpenAiModels(): Promise<OpenAiModelInfo[]> {
  const settings = readAiSettings();
  const apiKey = settings.openaiApiKey.trim();
  if (!apiKey) {
    throw new Error("No OpenAI API key configured. Save your OpenAI key first.");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch("https://api.openai.com/v1/models", {
      method: "GET",
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: controller.signal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`OpenAI API error (${res.status}): ${errText.slice(0, 200)}`);
    }
    const data = (await res.json()) as {
      data?: Array<{ id?: string; created?: number }>;
    };
    return filterAndSortOpenAiChatModels(data.data ?? []);
  } finally {
    clearTimeout(timer);
  }
}

export async function listOllamaModels(baseUrl?: string): Promise<OllamaModelInfo[]> {
  const url = `${normalizeOllamaBaseUrl(baseUrl)}/api/tags`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(url, { method: "GET", signal: controller.signal });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`Ollama API error (${res.status}): ${errText.slice(0, 200)}`);
    }
    const data = (await res.json()) as {
      models?: Array<{
        name?: string;
        size?: number;
        details?: { parameter_size?: string };
      }>;
    };
    return (data.models ?? [])
      .filter((m) => typeof m.name === "string" && m.name.trim().length > 0)
      .map((m) => ({
        name: String(m.name),
        sizeBytes: typeof m.size === "number" ? m.size : 0,
        parameterSize: typeof m.details?.parameter_size === "string" ? m.details.parameter_size : null,
      }));
  } finally {
    clearTimeout(timer);
  }
}

export async function callAiProvider(params: AiCompletionParams): Promise<string> {
  if (params.provider !== "ollama" && !params.apiKey) {
    throw new Error(`No API key configured for ${params.provider}. Add one in Settings.`);
  }

  if (params.provider === "ollama") {
    const baseUrl = normalizeOllamaBaseUrl(params.baseUrl);
    const body: Record<string, unknown> = {
      model: params.model,
      stream: false,
      messages: [
        { role: "system", content: params.systemPrompt },
        { role: "user", content: params.userPrompt },
      ],
      options: { temperature: 0.2 },
    };
    if (params.jsonMode) {
      body.format = "json";
      body.think = false;
    }
    const res = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`Ollama API error (${res.status}): ${errText.slice(0, 300)}`);
    }
    const data = (await res.json()) as { message?: { content?: string }; error?: string };
    if (data.error) throw new Error(`Ollama error: ${data.error}`);
    return stripThinkingBlocks(data.message?.content ?? "");
  }

  if (params.provider === "openai") {
    const isReasoningModel = /^(?:o\d|gpt-5|gpt-6)/i.test(params.model.trim());
    const body: Record<string, unknown> = {
      model: params.model,
      messages: [
        { role: "system", content: params.systemPrompt },
        { role: "user", content: params.userPrompt },
      ],
    };
    if (!isReasoningModel) body.temperature = 0.2;
    if (params.jsonMode) body.response_format = { type: "json_object" };
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${params.apiKey}`,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`OpenAI API error (${res.status}): ${errText.slice(0, 300)}`);
    }
    const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    return data.choices?.[0]?.message?.content?.trim() ?? "";
  }

  if (params.provider === "anthropic") {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": params.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: params.model,
        max_tokens: 4096,
        system: params.systemPrompt,
        messages: [{ role: "user", content: params.userPrompt }],
        temperature: 0.2,
      }),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`Anthropic API error (${res.status}): ${errText.slice(0, 300)}`);
    }
    const data = (await res.json()) as { content?: Array<{ type?: string; text?: string }> };
    return (data.content ?? [])
      .filter((c) => c.type === "text" && typeof c.text === "string")
      .map((c) => c.text)
      .join("\n")
      .trim();
  }

  // Gemini
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(params.model)}:generateContent?key=${encodeURIComponent(params.apiKey)}`;
  const generationConfig: Record<string, unknown> = { temperature: 0.2 };
  if (params.jsonMode) generationConfig.responseMimeType = "application/json";
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: params.systemPrompt }] },
      contents: [{ role: "user", parts: [{ text: params.userPrompt }] }],
      generationConfig,
    }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Gemini API error (${res.status}): ${errText.slice(0, 300)}`);
  }
  const data = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  return (data.candidates?.[0]?.content?.parts ?? [])
    .map((p) => (typeof p.text === "string" ? p.text : ""))
    .join("\n")
    .trim();
}

export async function testAiConnection(): Promise<{ ok: boolean; message: string }> {
  const settings = readAiSettings();
  const cfg = getProviderConfig(settings);
  try {
    const reply = await callAiProvider({
      ...cfg,
      systemPrompt: "Reply with exactly: OK",
      userPrompt: "Connection check",
    });
    return {
      ok: true,
      message: `Connected to ${cfg.provider} (${cfg.model}): ${reply.slice(0, 60)}`,
    };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

// --- Lazy SQLite Chat Persistence ---

function hasTable(db: SqlDbLike, name: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as { name?: string } | undefined;
  return Boolean(row?.name);
}

function ensureChatTables(db: SqlDbLike): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ai_chat_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ai_chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL REFERENCES ai_chat_sessions(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      model TEXT,
      pii_redaction_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ai_chat_messages_session ON ai_chat_messages(session_id, id);
  `);
}

export function listChatSessions(): ChatSession[] {
  return withDb((db) => {
    if (!hasTable(db, "ai_chat_sessions") || !hasTable(db, "ai_chat_messages")) return [];
    const rows = db
      .prepare(
        `SELECT s.id, s.title, s.created_at, s.updated_at,
                (SELECT COUNT(*) FROM ai_chat_messages m WHERE m.session_id = s.id) AS message_count
         FROM ai_chat_sessions s
         ORDER BY s.updated_at DESC, s.id DESC
         LIMIT 50`
      )
      .all() as Array<{
      id: number;
      title: string;
      created_at: string;
      updated_at: string;
      message_count: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      messageCount: r.message_count,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  });
}

export function getChatMessages(sessionId: number): ChatMessage[] {
  return withDb((db) => {
    if (!hasTable(db, "ai_chat_messages")) return [];
    const rows = db
      .prepare(
        `SELECT id, session_id, role, content, model, pii_redaction_count, created_at
         FROM ai_chat_messages
         WHERE session_id = ?
         ORDER BY id ASC`
      )
      .all(sessionId) as Array<{
      id: number;
      session_id: number;
      role: string;
      content: string;
      model: string | null;
      pii_redaction_count: number;
      created_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      sessionId: r.session_id,
      role: r.role === "assistant" ? "assistant" : "user",
      content: r.content,
      model: r.model,
      piiRedactionCount: r.pii_redaction_count,
      createdAt: r.created_at,
    }));
  });
}

export function deleteChatSession(sessionId: number): boolean {
  return withWriteDb((db) => {
    if (!hasTable(db, "ai_chat_sessions")) return false;
    const res = db.prepare("DELETE FROM ai_chat_sessions WHERE id = ?").run(sessionId);
    return Number(res.changes) > 0;
  });
}

// --- Health Question Parsing & Retrieval ---

export interface HealthQuestionHints {
  years: number[];
  keywords: string[];
  wantsLabs: boolean;
  wantsVitals: boolean;
  wantsMeds: boolean;
  wantsEvents: boolean;
  wantsAbnormal: boolean;
  wantsPrep: boolean;
}

export function parseHealthQuestionHints(question: string): HealthQuestionHints {
  const yearsSet = new Set<number>();
  for (const m of question.matchAll(/\b(19[8-9]\d|20[0-4]\d)\b/g)) {
    const y = Number(m[1]);
    if (y >= 1980 && y <= 2040) yearsSet.add(y);
  }
  const years = Array.from(yearsSet).sort((a, b) => b - a);
  const lower = question.toLowerCase();

  const keywords = Array.from(
    new Set(
      (lower.match(/[a-z][a-z0-9-]{2,}/g) ?? []).filter(
        (w) => !HEALTH_STOP_WORDS.has(w) && !/^\d+$/.test(w)
      )
    )
  ).slice(0, 10);

  const wantsLabs =
    /\b(?:lab|labs|biomarker|cholesterol|ldl|hdl|triglyceride|a1c|hba1c|glucose|psa|tsh|creatinine|egfr|vitamin|ferritin|hemoglobin|platelet|cbc|cmp|lipid|mpo|apob|lp\(a\)|quest|bun)\b/i.test(
      lower
    );
  const wantsVitals =
    /\b(?:vital|vitals|blood\s+pressure|\bbp\b|heart\s+rate|\bhrv\b|resting|weight|mass|vo2|sleep|workout|workouts|steps|apple\s+health|activity|run|cycling|walk)\b/i.test(
      lower
    );
  const wantsMeds =
    /\b(?:med|meds|medication|medications|drug|drugs|prescription|rx|dose|dosage|vaccine|vaccines|immunization|immunizations|shot|booster)\b/i.test(
      lower
    );
  const wantsEvents =
    /\b(?:procedure|procedures|surgery|imaging|mri|ct|x-?ray|ultrasound|colonoscopy|endoscopy|pathology|biopsy|ecg|ekg|visit|appointment|diagnosis|allergy|timeline|event|events)\b/i.test(
      lower
    );
  const wantsAbnormal =
    /\b(?:abnormal|flagged|flag|high|low|out\s+of\s+range|elevated|borderline|concern|concerns|watch)\b/i.test(
      lower
    );
  const wantsPrep =
    /\b(?:doctor|physician|visit|prep|prepare|appointment|brief|summary|overall|overview|questions|discuss|annual|physical)\b/i.test(
      lower
    );

  return {
    years,
    keywords,
    wantsLabs,
    wantsVitals,
    wantsMeds,
    wantsEvents,
    wantsAbnormal,
    wantsPrep,
  };
}

export function buildEffectiveRetrievalQuery(
  question: string,
  priorMessages: ChatMessage[]
): string {
  const priorUsers = priorMessages.filter((m) => m.role === "user").reverse().slice(0, 3);
  if (priorUsers.length === 0) return question;
  const cur = parseHealthQuestionHints(question);
  if (cur.keywords.length <= 2 && !cur.wantsLabs && !cur.wantsVitals && !cur.wantsMeds && !cur.wantsEvents) {
    const prev = priorUsers.find((m) => {
      const h = parseHealthQuestionHints(m.content);
      return h.keywords.length > 0 || h.years.length > 0;
    });
    if (prev) return `${prev.content} ${question}`;
  }
  return question;
}

const PAGE_SPLIT_RE = /^(?:--- Page (\d+)[^\n]*---|\[Page (\d+)\])/gm;

function pickBestExcerpts(text: string, keywords: string[], docId: number, maxChars: number): string {
  if (!text) return "";
  PAGE_SPLIT_RE.lastIndex = 0;
  const markers: Array<{ page: number; start: number; bodyStart: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = PAGE_SPLIT_RE.exec(text)) !== null) {
    const p = Number(m[1] || m[2]);
    if (Number.isInteger(p) && p >= 1) {
      markers.push({ page: p, start: m.index, bodyStart: m.index + m[0].length });
    }
  }

  if (markers.length === 0) {
    return text.slice(0, maxChars).trim();
  }

  const pages = markers.map((mk, idx) => {
    const end = idx + 1 < markers.length ? markers[idx + 1].start : text.length;
    const body = text.slice(mk.bodyStart, end).trim();
    const lower = body.toLowerCase();
    let score = mk.page === 1 ? 5 : 0;
    for (const kw of keywords) {
      if (lower.includes(kw)) score += 12;
    }
    if (/\b(?:impression|conclusion|assessment|plan|summary|abnormal|findings|result)\b/i.test(body)) {
      score += 6;
    }
    return { page: mk.page, body, score };
  });

  const chosen: typeof pages = [];
  let used = 0;
  for (const pg of [...pages].sort((a, b) => b.score - a.score || a.page - b.page)) {
    if (!pg.body) continue;
    const chunk = pg.body.slice(0, 2200);
    if (used + chunk.length > maxChars && chosen.length > 0) continue;
    chosen.push({ ...pg, body: chunk });
    used += chunk.length;
    if (used >= maxChars) break;
  }

  return chosen
    .sort((a, b) => a.page - b.page)
    .map((p) => `[Doc #${docId}, p.${p.page}]\n${p.body}`)
    .join("\n\n");
}

export interface BuiltHealthContext {
  contextText: string;
  contextDocCount: number;
  contextLabCount: number;
  contextEventCount: number;
}

export function buildHealthContext(
  question: string,
  scope: AiAskScope | undefined,
  priorMessages: ChatMessage[]
): BuiltHealthContext {
  const effectiveQuery = buildEffectiveRetrievalQuery(question, priorMessages);
  const hints = parseHealthQuestionHints(effectiveQuery);
  const scopeYears = (scope?.years ?? []).filter((y) => Number.isInteger(y) && y >= 1980 && y <= 2040);
  const effectiveYears = scopeYears.length > 0 ? scopeYears : hints.years;
  const scopeCategory = (scope?.category || "").trim();

  return withDb((db) => {
    const sections: string[] = [];

    // 1. Vault overview counts
    const docCnt = (db.prepare("SELECT COUNT(*) AS c FROM documents").get() as { c: number }).c;
    const labCnt = (db.prepare("SELECT COUNT(*) AS c FROM lab_results").get() as { c: number }).c;
    const evtCnt = (db.prepare("SELECT COUNT(*) AS c FROM events").get() as { c: number }).c;
    const medCnt = (db.prepare("SELECT COUNT(*) AS c FROM medications").get() as { c: number }).c;
    const immCnt = (db.prepare("SELECT COUNT(*) AS c FROM immunizations").get() as { c: number }).c;
    const ecgCnt = (db.prepare("SELECT COUNT(*) AS c FROM events WHERE category = 'ecg'").get() as { c: number }).c;

    sections.push(
      `## Vault Summary\nDocuments: ${docCnt} | Lab results: ${labCnt} | Clinical events: ${evtCnt} (ECGs: ${ecgCnt}) | Medications: ${medCnt} | Immunizations: ${immCnt}`
    );

    // 2. Relevant Lab Results
    const labRows: Array<{
      test_date: string | null;
      canonical_name: string;
      value_text: string | null;
      unit: string | null;
      ref_text: string | null;
      flag: string | null;
      document_id: number | null;
      page_num: number | null;
    }> = [];
    const seenLabKeys = new Set<string>();
    const addLab = (r: (typeof labRows)[number]) => {
      const k = `${r.test_date}|${r.canonical_name}|${r.value_text}|${r.document_id}`;
      if (!seenLabKeys.has(k) && labRows.length < 65) {
        seenLabKeys.add(k);
        labRows.push(r);
      }
    };

    const yearClause =
      effectiveYears.length > 0
        ? ` AND substr(COALESCE(test_date, ''), 1, 4) IN (${effectiveYears.map(() => "?").join(",")})`
        : "";
    const yearParams = effectiveYears.map(String);

    if (hints.keywords.length > 0) {
      const stmt = db.prepare(
        `SELECT test_date, canonical_name, value_text, unit, ref_text, flag, document_id, page_num
         FROM lab_results
         WHERE (LOWER(canonical_name) LIKE ? OR LOWER(raw_name) LIKE ?) ${yearClause}
         ORDER BY COALESCE(test_date, '0000') DESC, id DESC
         LIMIT 15`
      );
      for (const kw of hints.keywords.slice(0, 6)) {
        const like = `%${kw}%`;
        for (const r of stmt.all(like, like, ...yearParams) as typeof labRows) addLab(r);
      }
    }

    if (hints.wantsAbnormal || hints.wantsPrep || hints.wantsLabs || labRows.length === 0) {
      const abn = db
        .prepare(
          `SELECT test_date, canonical_name, value_text, unit, ref_text, flag, document_id, page_num
           FROM lab_results
           WHERE flag IS NOT NULL AND TRIM(flag) != '' ${yearClause}
           ORDER BY COALESCE(test_date, '0000') DESC, id DESC
           LIMIT 25`
        )
        .all(...yearParams) as typeof labRows;
      for (const r of abn) addLab(r);
    }

    if (hints.wantsLabs || hints.wantsPrep) {
      const coreStmt = db.prepare(
        `SELECT test_date, canonical_name, value_text, unit, ref_text, flag, document_id, page_num
         FROM lab_results
         WHERE canonical_name = ? ${yearClause}
         ORDER BY COALESCE(test_date, '0000') DESC, id DESC
         LIMIT 3`
      );
      for (const name of CORE_LABS) {
        for (const r of coreStmt.all(name, ...yearParams) as typeof labRows) addLab(r);
      }
    }

    if (labRows.length > 0) {
      const lines = labRows.map((l) => {
        const cite = l.document_id
          ? l.page_num
            ? ` [Doc #${l.document_id}, p.${l.page_num}]`
            : ` [Doc #${l.document_id}]`
          : "";
        return `- ${l.test_date ?? "Unknown date"} | ${l.canonical_name}: ${l.value_text ?? "—"} ${l.unit ?? ""}${l.ref_text ? ` (ref ${l.ref_text})` : ""}${l.flag ? ` [FLAG: ${l.flag}]` : ""}${cite}`;
      });
      sections.push(`## Lab Results (${labRows.length} rows)\n${lines.join("\n")}`);
    }

    // 3. Vitals & Apple Health Snapshot
    const includeVitals = hints.wantsVitals || hints.wantsPrep || !hints.wantsLabs;
    if (includeVitals) {
      const latest = (metric: string) =>
        db
          .prepare(
            "SELECT day, val_avg, unit FROM apple_health_daily WHERE metric = ? ORDER BY day DESC LIMIT 1"
          )
          .get(metric) as { day: string; val_avg: number | null; unit: string | null } | undefined;

      const bp90 = db
        .prepare(
          `SELECT
             ROUND(AVG(CASE WHEN metric = 'BloodPressureSystolic' THEN val_avg END), 1) AS avg_sys,
             ROUND(AVG(CASE WHEN metric = 'BloodPressureDiastolic' THEN val_avg END), 1) AS avg_dia,
             MIN(CASE WHEN metric = 'BloodPressureSystolic' THEN val_min END) AS min_sys,
             MAX(CASE WHEN metric = 'BloodPressureSystolic' THEN val_max END) AS max_sys,
             COUNT(DISTINCT day) AS days,
             MAX(day) AS last_day
           FROM apple_health_daily
           WHERE metric IN ('BloodPressureSystolic', 'BloodPressureDiastolic')
             AND day >= date((SELECT COALESCE(MAX(day), '2026-01-01') FROM apple_health_daily WHERE metric = 'BloodPressureSystolic'), '-90 days')`
        )
        .get() as {
        avg_sys: number | null;
        avg_dia: number | null;
        min_sys: number | null;
        max_sys: number | null;
        days: number;
        last_day: string | null;
      };

      const sleep30 = db
        .prepare(
          `SELECT ROUND(AVG(val_avg), 2) AS avg_hours, COUNT(*) AS days, MAX(day) AS last_day
           FROM apple_health_daily
           WHERE metric = 'SleepHours'
             AND day >= date((SELECT COALESCE(MAX(day), '2026-01-01') FROM apple_health_daily WHERE metric = 'SleepHours'), '-30 days')`
        )
        .get() as { avg_hours: number | null; days: number; last_day: string | null };

      const rhr = latest("RestingHeartRate");
      const hrv = latest("HeartRateVariabilitySDNN");
      const wt = latest("BodyMass");
      const vo2 = latest("VO2Max");

      const vitalLines: string[] = [];
      if (bp90?.avg_sys != null && bp90?.avg_dia != null) {
        vitalLines.push(
          `- Blood Pressure (90d avg, ${bp90.days} days, latest ${bp90.last_day}): ${bp90.avg_sys}/${bp90.avg_dia} mmHg (systolic range ${bp90.min_sys}–${bp90.max_sys})`
        );
      }
      if (rhr) vitalLines.push(`- Resting Heart Rate (${rhr.day}): ${rhr.val_avg} ${rhr.unit ?? "bpm"}`);
      if (hrv) vitalLines.push(`- HRV SDNN (${hrv.day}): ${hrv.val_avg} ${hrv.unit ?? "ms"}`);
      if (wt) vitalLines.push(`- Weight (${wt.day}): ${wt.val_avg} ${wt.unit ?? "lb"}`);
      if (vo2) vitalLines.push(`- VO2 Max (${vo2.day}): ${vo2.val_avg} ${vo2.unit ?? ""}`);
      if (sleep30?.avg_hours != null) {
        vitalLines.push(
          `- Sleep (30d avg, ${sleep30.days} nights, latest ${sleep30.last_day}): ${sleep30.avg_hours} hrs/night`
        );
      }
      if (vitalLines.length > 0) {
        sections.push(`## Apple Health Vitals Snapshot\n${vitalLines.join("\n")}`);
      }
    }

    // 4. Medications & Immunizations
    if (hints.wantsMeds || hints.wantsPrep) {
      const meds = db
        .prepare(
          `SELECT name, dosage, status, start_date, document_id
           FROM medications
           ORDER BY COALESCE(start_date, '0000') DESC, id DESC
           LIMIT 30`
        )
        .all() as Array<{
        name: string;
        dosage: string | null;
        status: string | null;
        start_date: string | null;
        document_id: number | null;
      }>;
      if (meds.length > 0) {
        sections.push(
          `## Medications\n${meds
            .map(
              (m) =>
                `- ${m.name}${m.dosage ? ` (${m.dosage})` : ""}${m.status ? ` — ${m.status}` : ""}${m.start_date ? `, ${m.start_date}` : ""}${m.document_id ? ` [Doc #${m.document_id}]` : ""}`
            )
            .join("\n")}`
        );
      }

      const imms = db
        .prepare(
          `SELECT vaccine_name, MAX(admin_date) AS admin_date
           FROM immunizations
           GROUP BY vaccine_name
           ORDER BY COALESCE(MAX(admin_date), '0000') DESC
           LIMIT 25`
        )
        .all() as Array<{ vaccine_name: string; admin_date: string | null }>;
      if (imms.length > 0) {
        sections.push(
          `## Immunizations\n${imms.map((im) => `- ${im.vaccine_name}${im.admin_date ? ` (${im.admin_date})` : ""}`).join("\n")}`
        );
      }
    }

    // 5. Clinical Events & ECG Summary
    const eventRows = db
      .prepare(
        `SELECT id, event_date, category, title, provider, findings, document_id
         FROM events
         WHERE category != 'ecg' ${effectiveYears.length > 0 ? ` AND substr(COALESCE(event_date, ''), 1, 4) IN (${effectiveYears.map(() => "?").join(",")})` : ""}
         ORDER BY COALESCE(event_date, '0000') DESC, id DESC
         LIMIT 25`
      )
      .all(...yearParams) as Array<{
      id: number;
      event_date: string | null;
      category: string;
      title: string;
      provider: string | null;
      findings: string | null;
      document_id: number | null;
    }>;

    if (eventRows.length > 0) {
      sections.push(
        `## Clinical Events (${eventRows.length})\n${eventRows
          .map(
            (e) =>
              `- ${e.event_date ?? "Unknown"} | [${e.category}] ${e.title}${e.provider ? ` (${e.provider})` : ""}${e.findings ? `: ${e.findings.slice(0, 220)}` : ""}${e.document_id ? ` [Doc #${e.document_id}]` : ""}`
          )
          .join("\n")}`
      );
    }

    if (hints.wantsEvents || hints.wantsPrep || hints.wantsVitals) {
      const ecgs = db
        .prepare("SELECT title, COUNT(*) AS count FROM events WHERE category = 'ecg' GROUP BY title ORDER BY count DESC")
        .all() as Array<{ title: string; count: number }>;
      if (ecgs.length > 0) {
        sections.push(
          `## Apple Watch ECG Summary\n${ecgs.map((g) => `- ${g.title}: ${g.count}`).join("\n")}`
        );
      }
    }

    // 6. Relevant Document Excerpts via FTS5 + fallback
    const docClauses: string[] = ["1=1"];
    const docParams: Array<string | number> = [];
    if (scopeCategory) {
      docClauses.push("d.category = ?");
      docParams.push(scopeCategory);
    }
    if (effectiveYears.length > 0) {
      docClauses.push(
        `substr(COALESCE(d.doc_date, ''), 1, 4) IN (${effectiveYears.map(() => "?").join(",")})`
      );
      docParams.push(...effectiveYears.map(String));
    }

    type DocRow = {
      id: number;
      title: string | null;
      filename: string;
      doc_date: string | null;
      category: string;
      doc_type: string;
      provider: string | null;
      summary: string | null;
      extracted_text: string | null;
    };

    const docs: DocRow[] = [];
    const seenDocIds = new Set<number>();

    if (hints.keywords.length > 0) {
      const tokens = hints.keywords.map((k) => k.replace(/[^a-z0-9]/gi, "")).filter(Boolean);
      if (tokens.length > 0) {
        const ftsExpr = tokens.map((t) => `"${t}"`).join(" OR ");
        try {
          const matched = db
            .prepare(
              `SELECT d.id, d.title, d.filename, d.doc_date, d.category, d.doc_type,
                      d.provider, d.summary, d.extracted_text
               FROM documents_fts
               JOIN documents d ON d.id = documents_fts.rowid
               WHERE documents_fts MATCH ? AND ${docClauses.join(" AND ")}
               ORDER BY bm25(documents_fts), COALESCE(d.doc_date, '0000') DESC
               LIMIT 8`
            )
            .all(ftsExpr, ...docParams) as DocRow[];
          for (const d of matched) {
            if (!seenDocIds.has(d.id)) {
              seenDocIds.add(d.id);
              docs.push(d);
            }
          }
        } catch {
          // ignore malformed FTS query and fall through to recency fallback
        }
      }
    }

    if (docs.length < 5) {
      const recent = db
        .prepare(
          `SELECT d.id, d.title, d.filename, d.doc_date, d.category, d.doc_type,
                  d.provider, d.summary, d.extracted_text
           FROM documents d
           WHERE ${docClauses.join(" AND ")}
           ORDER BY CASE WHEN d.category = 'clinical' THEN 0 ELSE 1 END,
                    COALESCE(d.doc_date, '0000') DESC,
                    d.id DESC
           LIMIT 8`
        )
        .all(...docParams) as DocRow[];
      for (const d of recent) {
        if (!seenDocIds.has(d.id) && docs.length < 8) {
          seenDocIds.add(d.id);
          docs.push(d);
        }
      }
    }

    let docBudget = 24_000;
    const docBlocks: string[] = [];
    for (const d of docs) {
      if (docBudget <= 0) break;
      const header = `### [Doc #${d.id}] ${d.title || d.filename} (${d.doc_date ?? "No date"}, ${d.category}/${d.doc_type}${d.provider ? `, ${d.provider}` : ""})`;
      const summaryLine = d.summary ? `Summary: ${d.summary}\n` : "";
      const perDocBudget = Math.min(4000, docBudget);
      const excerpt = d.extracted_text
        ? pickBestExcerpts(d.extracted_text, hints.keywords, d.id, perDocBudget)
        : "";
      const block = `${header}\n${summaryLine}${excerpt}`.trim();
      docBlocks.push(block);
      docBudget -= block.length;
    }

    if (docBlocks.length > 0) {
      sections.push(`## Medical Document Excerpts (${docBlocks.length})\n\n${docBlocks.join("\n\n")}`);
    }

    return {
      contextText: sections.join("\n\n"),
      contextDocCount: docs.length,
      contextLabCount: labRows.length,
      contextEventCount: eventRows.length,
    };
  });
}

function composeUserPrompt(
  question: string,
  contextText: string,
  priorMessages: ChatMessage[]
): string {
  const history = priorMessages.slice(-6);
  const historyBlock =
    history.length > 0
      ? `## Conversation History\n${history
          .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content.slice(0, 1200)}`)
          .join("\n\n")}\n\n`
      : "";
  return `${historyBlock}## HealthVault Context\n${contextText}\n\n## User Question\n${question.trim()}`;
}

export function collectVaultPhiContext(settings?: AiSettings): {
  patientNames: string[];
  dobDates: string[];
} {
  const names = new Set<string>();
  const dobs = new Set<string>();

  if (settings?.protectedNames) {
    for (const n of settings.protectedNames) {
      if (n.trim()) names.add(n.trim());
    }
  }

  try {
    const cfgPath = path.join(path.dirname(getDbPath()), "config.json");
    if (fs.existsSync(cfgPath)) {
      const raw = JSON.parse(fs.readFileSync(cfgPath, "utf-8")) as {
        default_person?: unknown;
        dob_exclude_dates?: unknown;
      };
      if (
        typeof raw.default_person === "string" &&
        raw.default_person.trim() &&
        raw.default_person.trim().toLowerCase() !== "patient"
      ) {
        names.add(raw.default_person.trim());
      }
      if (Array.isArray(raw.dob_exclude_dates)) {
        for (const d of raw.dob_exclude_dates) {
          if (typeof d === "string" && d.trim()) dobs.add(d.trim());
        }
      }
    }
  } catch {
    // ignore missing or unreadable config.json
  }

  try {
    withDb((db) => {
      if (!hasTable(db, "documents")) return;
      const people = db
        .prepare("SELECT DISTINCT person FROM documents WHERE person IS NOT NULL AND TRIM(person) != ''")
        .all() as Array<{ person: string }>;
      for (const p of people) {
        if (p.person.trim().toLowerCase() !== "patient") {
          names.add(p.person.trim());
        }
      }
      const recentDocs = db
        .prepare(
          `SELECT title, substr(COALESCE(extracted_text, ''), 1, 400) AS head
           FROM documents
           WHERE category = 'clinical'
           ORDER BY COALESCE(doc_date, '') DESC, id DESC
           LIMIT 15`
        )
        .all() as Array<{ title: string | null; head: string | null }>;
      for (const d of recentDocs) {
        for (const detected of detectPatientNamesFromText(`${d.title ?? ""}\n${d.head ?? ""}`)) {
          names.add(detected);
        }
      }
    });
  } catch {
    // ignore when DB is closed or unavailable in unit tests
  }

  return {
    patientNames: Array.from(names),
    dobDates: Array.from(dobs),
  };
}

export function previewMaskedPrompt(request: AiAskRequest): MaskPreviewResult {
  const settings = readAiSettings();
  const useMask = request.piiMaskingEnabled ?? settings.piiMaskingEnabled;
  const strict = request.piiStrictMode ?? settings.piiStrictMode;
  const prior =
    request.sessionId && Number.isInteger(request.sessionId)
      ? getChatMessages(request.sessionId)
      : [];
  const ctx = buildHealthContext(request.question, request.scope, prior);
  const rawPrompt = composeUserPrompt(request.question, ctx.contextText, prior);

  if (!useMask) {
    return {
      contextDocCount: ctx.contextDocCount,
      contextLabCount: ctx.contextLabCount,
      contextEventCount: ctx.contextEventCount,
      redactionCount: 0,
      tokenTypes: {},
      promptPreview: rawPrompt,
    };
  }

  const phiCtx = collectVaultPhiContext(settings);
  const masked = maskPhi(rawPrompt, {
    strict,
    patientNames: phiCtx.patientNames,
    dobDates: phiCtx.dobDates,
  });
  return {
    contextDocCount: ctx.contextDocCount,
    contextLabCount: ctx.contextLabCount,
    contextEventCount: ctx.contextEventCount,
    redactionCount: masked.redactionCount,
    tokenTypes: masked.tokenTypes,
    promptPreview: masked.maskedText,
  };
}

export async function askHealthAnalyst(request: AiAskRequest): Promise<AiAskResponse> {
  const question = (request.question || "").trim();
  if (!question) {
    throw new Error("Question cannot be empty.");
  }

  const settings = readAiSettings();
  const cfg = getProviderConfig(settings);
  const useMask = request.piiMaskingEnabled ?? settings.piiMaskingEnabled;
  const strict = request.piiStrictMode ?? settings.piiStrictMode;

  const prior =
    request.sessionId && Number.isInteger(request.sessionId)
      ? getChatMessages(request.sessionId)
      : [];

  const ctx = buildHealthContext(question, request.scope, prior);
  const rawPrompt = composeUserPrompt(question, ctx.contextText, prior);
  const phiCtx = useMask ? collectVaultPhiContext(settings) : null;
  const masked = useMask && phiCtx
    ? maskPhi(rawPrompt, {
        strict,
        patientNames: phiCtx.patientNames,
        dobDates: phiCtx.dobDates,
      })
    : { maskedText: rawPrompt, redactionCount: 0, tokenTypes: {}, map: new Map<string, string>() };

  const reply = await callAiProvider({
    ...cfg,
    systemPrompt: SYSTEM_PROMPT,
    userPrompt: masked.maskedText,
  });
  const displayReply = useMask ? unmaskPhi(reply, masked.map) : reply;

  const modelLabel = `${cfg.provider}:${cfg.model}`;
  const now = new Date().toISOString();

  const saved = withWriteDb((db) => {
    ensureChatTables(db);
    let sessionId =
      request.sessionId && Number.isInteger(request.sessionId) ? request.sessionId : 0;

    if (sessionId > 0) {
      const existing = db
        .prepare("SELECT id FROM ai_chat_sessions WHERE id = ?")
        .get(sessionId) as { id?: number } | undefined;
      if (!existing?.id) sessionId = 0;
    }

    if (sessionId === 0) {
      const title = question.length > 64 ? `${question.slice(0, 61)}...` : question;
      const info = db
        .prepare(
          "INSERT INTO ai_chat_sessions (title, created_at, updated_at) VALUES (?, ?, ?)"
        )
        .run(title, now, now);
      sessionId = Number(info.lastInsertRowid);
    } else {
      db.prepare("UPDATE ai_chat_sessions SET updated_at = ? WHERE id = ?").run(now, sessionId);
    }

    const userInfo = db
      .prepare(
        `INSERT INTO ai_chat_messages (session_id, role, content, model, pii_redaction_count, created_at)
         VALUES (?, 'user', ?, NULL, 0, ?)`
      )
      .run(sessionId, question, now);

    const assistantInfo = db
      .prepare(
        `INSERT INTO ai_chat_messages (session_id, role, content, model, pii_redaction_count, created_at)
         VALUES (?, 'assistant', ?, ?, ?, ?)`
      )
      .run(sessionId, displayReply, modelLabel, masked.redactionCount, now);

    return {
      sessionId,
      userMessage: {
        id: Number(userInfo.lastInsertRowid),
        sessionId,
        role: "user" as const,
        content: question,
        model: null,
        piiRedactionCount: 0,
        createdAt: now,
      },
      assistantMessage: {
        id: Number(assistantInfo.lastInsertRowid),
        sessionId,
        role: "assistant" as const,
        content: displayReply,
        model: modelLabel,
        piiRedactionCount: masked.redactionCount,
        createdAt: now,
      },
    };
  });

  return {
    ...saved,
    contextDocCount: ctx.contextDocCount,
    redactionCount: masked.redactionCount,
  };
}
