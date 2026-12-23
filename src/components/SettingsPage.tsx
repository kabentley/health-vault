import React, { useCallback, useEffect, useState } from "react";
import {
  Cpu,
  Database,
  FolderOpen,
  HardDriveDownload,
  Loader2,
  RefreshCw,
  ScanText,
  ShieldCheck,
} from "lucide-react";
import {
  createVaultBackup,
  getAiSettings,
  getVaultBackups,
  getVaultStatus,
  listOllamaModels,
  saveAiSettings,
  testAiConnection,
} from "../api";
import type {
  AiProvider,
  AiSettingsPatch,
  AiSettingsPublic,
  BackupEntry,
  OllamaModelInfo,
  VaultStatusResponse,
} from "../types";
import { formatBytes, formatDateTime } from "../utils/format";

interface Props {
  syncing: boolean;
  ocrRunning: boolean;
  onSyncNow: () => void;
  onOcrAllNeeded: () => void;
  onViewNeedsOcr: () => void;
  refreshKey: number;
}

export const SettingsPage: React.FC<Props> = ({
  syncing,
  ocrRunning,
  onSyncNow,
  onOcrAllNeeded,
  onViewNeedsOcr,
  refreshKey,
}) => {
  const [status, setStatus] = useState<VaultStatusResponse | null>(null);
  const [backups, setBackups] = useState<BackupEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [backingUp, setBackingUp] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showLog, setShowLog] = useState(false);

  // AI provider settings (stored locally outside Dropbox)
  const [ai, setAi] = useState<AiSettingsPublic | null>(null);
  const [provider, setProvider] = useState<AiProvider>("gemini");
  const [geminiModel, setGeminiModel] = useState("gemini-2.5-flash");
  const [openaiModel, setOpenaiModel] = useState("gpt-4.1-mini");
  const [anthropicModel, setAnthropicModel] = useState("claude-sonnet-4-6");
  const [ollamaBaseUrl, setOllamaBaseUrl] = useState("http://127.0.0.1:11434");
  const [ollamaModel, setOllamaModel] = useState("qwen3.5:latest");
  const [ollamaModels, setOllamaModels] = useState<OllamaModelInfo[]>([]);
  const [ollamaLoading, setOllamaLoading] = useState(false);
  const [ollamaError, setOllamaError] = useState<string | null>(null);
  const [geminiKeyInput, setGeminiKeyInput] = useState("");
  const [openaiKeyInput, setOpenaiKeyInput] = useState("");
  const [anthropicKeyInput, setAnthropicKeyInput] = useState("");
  const [phiMasking, setPhiMasking] = useState(true);
  const [phiStrict, setPhiStrict] = useState(false);
  const [testingAi, setTestingAi] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);

  const isElectron = Boolean(window.healthVault?.isElectron);

  const refreshOllamaModels = useCallback(async (baseUrl?: string) => {
    setOllamaLoading(true);
    setOllamaError(null);
    try {
      const list = await listOllamaModels(baseUrl);
      setOllamaModels(list);
    } catch (err) {
      setOllamaModels([]);
      setOllamaError(err instanceof Error ? err.message : "Unable to reach Ollama server.");
    } finally {
      setOllamaLoading(false);
    }
  }, []);

  useEffect(() => {
    void getAiSettings()
      .then((s) => {
        setAi(s);
        setProvider(s.provider);
        setGeminiModel(s.geminiModel);
        setOpenaiModel(s.openaiModel);
        setAnthropicModel(s.anthropicModel);
        setOllamaBaseUrl(s.ollamaBaseUrl);
        setOllamaModel(s.ollamaModel);
        setPhiMasking(s.piiMaskingEnabled);
        setPhiStrict(s.piiStrictMode);
        void refreshOllamaModels(s.ollamaBaseUrl);
      })
      .catch(() => {});
  }, [refreshOllamaModels]);

  const handleSaveAi = async () => {
    setError(null);
    const patch: AiSettingsPatch = {
      provider,
      geminiModel: geminiModel.trim(),
      openaiModel: openaiModel.trim(),
      anthropicModel: anthropicModel.trim(),
      ollamaBaseUrl: ollamaBaseUrl.trim() || "http://127.0.0.1:11434",
      ollamaModel: ollamaModel.trim() || "qwen3.5:latest",
      piiMaskingEnabled: phiMasking,
      piiStrictMode: phiStrict,
    };
    if (geminiKeyInput.trim()) patch.geminiApiKey = geminiKeyInput.trim();
    if (openaiKeyInput.trim()) patch.openaiApiKey = openaiKeyInput.trim();
    if (anthropicKeyInput.trim()) patch.anthropicApiKey = anthropicKeyInput.trim();

    const updated = await saveAiSettings(patch);
    setAi(updated);
    setGeminiKeyInput("");
    setOpenaiKeyInput("");
    setAnthropicKeyInput("");
    setNotice(
      updated.keysEncryptedWithOs
        ? "AI settings saved locally (API keys OS-encrypted via DPAPI, never stored in Dropbox)."
        : "AI settings saved locally outside Dropbox."
    );
  };

  const handleTestAi = async () => {
    setTestingAi(true);
    setTestResult(null);
    try {
      await handleSaveAi();
      const res = await testAiConnection();
      setTestResult(res);
    } catch (err) {
      setTestResult({ ok: false, message: err instanceof Error ? err.message : String(err) });
    } finally {
      setTestingAi(false);
    }
  };

  const loadAll = useCallback(async () => {
    setError(null);
    try {
      const [st, bk] = await Promise.all([getVaultStatus(), getVaultBackups()]);
      setStatus(st);
      setBackups(bk.backups);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll, refreshKey, syncing]);

  const handleBackup = async () => {
    setBackingUp(true);
    setNotice(null);
    setError(null);
    try {
      const res = await createVaultBackup();
      setNotice(`Backup created: ${res.filename} (${formatBytes(res.sizeBytes)})`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBackingUp(false);
    }
  };

  const handleSwitchDb = async () => {
    if (!window.healthVault?.pickDatabase) return;
    await window.healthVault.pickDatabase();
  };

  const handleRevealDb = async () => {
    if (!window.healthVault?.revealDatabase) return;
    await window.healthVault.revealDatabase();
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {notice ? <div className="success-banner">{notice}</div> : null}
      {error ? <div className="error-banner">{error}</div> : null}

      <div className="card">
        <div className="section-header">
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Database size={18} color="#0f766e" />
            <h2 className="section-title">Vault & Database</h2>
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {isElectron ? (
              <>
                <button className="btn" onClick={() => void handleSwitchDb()}>
                  Switch Database...
                </button>
                <button className="btn" onClick={() => void handleRevealDb()}>
                  <FolderOpen size={14} />
                  Show in Explorer
                </button>
              </>
            ) : null}
            <button
              className="btn btn-primary"
              onClick={onSyncNow}
              disabled={syncing || !status?.syncScriptExists}
              title={
                status?.syncScriptExists
                  ? "Run sync_all.ps1"
                  : "sync_all.ps1 not found beside database"
              }
            >
              <RefreshCw size={14} className={syncing ? "spin" : ""} />
              {syncing ? "Syncing..." : "Sync Data Now"}
            </button>
          </div>
        </div>

        {loading && !status ? (
          <div className="empty-state">Loading vault details...</div>
        ) : status ? (
          <>
            <div className="kpi-grid" style={{ marginBottom: 14 }}>
              <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: 8, padding: 12 }}>
                <div className="kpi-label">Documents</div>
                <div className="kpi-value mono" style={{ fontSize: 22 }}>
                  {status.counts.documents.toLocaleString()}
                </div>
              </div>
              <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: 8, padding: 12 }}>
                <div className="kpi-label">Database Size</div>
                <div className="kpi-value mono" style={{ fontSize: 22 }}>
                  {formatBytes(status.dbSizeBytes)}
                </div>
              </div>
              <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: 8, padding: 12 }}>
                <div className="kpi-label">Journal Mode</div>
                <div className="kpi-value mono" style={{ fontSize: 22, textTransform: "uppercase", color: "#0f766e" }}>
                  {status.journalMode ?? "—"}
                </div>
              </div>
              <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: 8, padding: 12 }}>
                <div className="kpi-label">Labs / Events</div>
                <div className="kpi-value mono" style={{ fontSize: 22 }}>
                  {status.counts.lab_results.toLocaleString()} / {status.counts.events.toLocaleString()}
                </div>
              </div>
            </div>

            <div style={{ fontSize: 12, color: "#475569", wordBreak: "break-all" }}>
              <strong>Database Path:</strong> <code className="mono">{status.dbPath}</code>
            </div>

            {status.syncState.lastOutput ? (
              <div style={{ marginTop: 12 }}>
                <button className="btn btn-sm" onClick={() => setShowLog((v) => !v)}>
                  {showLog ? "Hide" : "Show"} Last Sync Log
                  {status.syncState.lastExitCode !== null
                    ? ` (exit ${status.syncState.lastExitCode})`
                    : ""}
                </button>
                {showLog ? (
                  <pre className="transcript-box" style={{ marginTop: 8, maxHeight: 240 }}>
                    {status.syncState.lastOutput}
                  </pre>
                ) : null}
              </div>
            ) : null}
          </>
        ) : null}
      </div>

      <div className="card">
        <div className="section-header">
          <div>
            <h2 className="section-title">AI Analysis Provider</h2>
            <div style={{ fontSize: 12, color: "#64748b", marginTop: 2 }}>
              {ai?.keysEncryptedWithOs
                ? "API keys are OS-encrypted (DPAPI) and stored locally—never inside Dropbox or health.db."
                : "API keys are stored locally in your user profile—never inside Dropbox or health.db."}
            </div>
          </div>
          <div className="chip-row" style={{ marginBottom: 0 }}>
            {(
              [
                ["ollama", "Ollama (Local)"],
                ["gemini", "Gemini"],
                ["openai", "OpenAI"],
                ["anthropic", "Anthropic"],
              ] as Array<[AiProvider, string]>
            ).map(([p, label]) => (
              <button
                key={p}
                type="button"
                className={`chip ${provider === p ? "active" : ""}`}
                onClick={() => setProvider(p)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className={`ai-provider-card ${provider === "ollama" ? "active-local" : ""}`} style={{ marginBottom: 12 }}>
          <div className="section-header" style={{ marginBottom: 8 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <Cpu size={16} color="#059669" />
              <strong style={{ fontSize: 13 }}>Ollama (Local — 100% Offline)</strong>
              <span className="badge ai-badge-local">No API key · zero data leaves this PC</span>
            </div>
            <button
              type="button"
              className="btn btn-sm"
              disabled={ollamaLoading}
              onClick={() => void refreshOllamaModels(ollamaBaseUrl)}
            >
              <RefreshCw size={12} className={ollamaLoading ? "spin" : ""} />
              Refresh Models
            </button>
          </div>
          <div className="form-grid">
            <label className="form-field">
              <span>Ollama Base URL</span>
              <input
                className="input mono"
                value={ollamaBaseUrl}
                onChange={(e) => setOllamaBaseUrl(e.target.value)}
                placeholder="http://127.0.0.1:11434"
              />
            </label>
            <label className="form-field">
              <span>Local Model {ollamaModels.length > 0 ? `(${ollamaModels.length} detected)` : ""}</span>
              {ollamaModels.length > 0 ? (
                <select
                  className="select mono"
                  value={ollamaModels.some((m) => m.name === ollamaModel) ? ollamaModel : "__custom__"}
                  onChange={(e) => {
                    if (e.target.value !== "__custom__") setOllamaModel(e.target.value);
                  }}
                >
                  {ollamaModels.map((m) => (
                    <option key={m.name} value={m.name}>
                      {m.name}
                      {m.parameterSize ? ` · ${m.parameterSize}` : ""}
                      {m.sizeBytes > 0 ? ` (${formatBytes(m.sizeBytes)})` : ""}
                    </option>
                  ))}
                  {!ollamaModels.some((m) => m.name === ollamaModel) ? (
                    <option value="__custom__">{ollamaModel} (custom)</option>
                  ) : null}
                </select>
              ) : (
                <input
                  className="input mono"
                  value={ollamaModel}
                  onChange={(e) => setOllamaModel(e.target.value)}
                  placeholder="qwen3.5:latest"
                />
              )}
            </label>
          </div>
          {ollamaError ? (
            <div style={{ fontSize: 11, color: "#b45309", marginTop: 6 }}>
              Could not reach Ollama at {ollamaBaseUrl}: {ollamaError}
            </div>
          ) : null}
        </div>

        <div className="ai-provider-grid" style={{ marginBottom: 12 }}>
          <div className={`ai-provider-card ${provider === "gemini" ? "active" : ""}`}>
            <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6 }}>Google Gemini</div>
            <input
              type="password"
              className="input mono"
              style={{ width: "100%", marginBottom: 6 }}
              value={geminiKeyInput}
              onChange={(e) => setGeminiKeyInput(e.target.value)}
              placeholder={ai?.hasGeminiKey ? `Saved (${ai.geminiKeyPreview})` : "AIza..."}
            />
            <input
              className="input mono"
              style={{ width: "100%" }}
              value={geminiModel}
              onChange={(e) => setGeminiModel(e.target.value)}
            />
          </div>

          <div className={`ai-provider-card ${provider === "openai" ? "active" : ""}`}>
            <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6 }}>OpenAI</div>
            <input
              type="password"
              className="input mono"
              style={{ width: "100%", marginBottom: 6 }}
              value={openaiKeyInput}
              onChange={(e) => setOpenaiKeyInput(e.target.value)}
              placeholder={ai?.hasOpenaiKey ? `Saved (${ai.openaiKeyPreview})` : "sk-..."}
            />
            <input
              className="input mono"
              style={{ width: "100%" }}
              value={openaiModel}
              onChange={(e) => setOpenaiModel(e.target.value)}
            />
          </div>

          <div className={`ai-provider-card ${provider === "anthropic" ? "active" : ""}`}>
            <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6 }}>Anthropic Claude</div>
            <input
              type="password"
              className="input mono"
              style={{ width: "100%", marginBottom: 6 }}
              value={anthropicKeyInput}
              onChange={(e) => setAnthropicKeyInput(e.target.value)}
              placeholder={ai?.hasAnthropicKey ? `Saved (${ai.anthropicKeyPreview})` : "sk-ant-..."}
            />
            <input
              className="input mono"
              style={{ width: "100%" }}
              value={anthropicModel}
              onChange={(e) => setAnthropicModel(e.target.value)}
            />
          </div>
        </div>

        <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: 8, padding: 12, marginBottom: 12, fontSize: 12 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 700, marginBottom: 6 }}>
            <ShieldCheck size={15} color="#059669" />
            Default Local PHI / PII Masking
          </div>
          <div style={{ display: "flex", gap: 20, flexWrap: "wrap" }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <input
                type="checkbox"
                checked={phiMasking}
                onChange={(e) => setPhiMasking(e.target.checked)}
              />
              Mask SSNs, EINs, MRNs, member/policy IDs, account numbers, and labeled DOBs
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <input
                type="checkbox"
                checked={phiStrict}
                onChange={(e) => setPhiStrict(e.target.checked)}
              />
              Strict mode (also mask phone numbers, emails, and street addresses)
            </label>
          </div>
        </div>

        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <button type="button" className="btn btn-primary" onClick={() => void handleSaveAi()}>
            Save AI Settings
          </button>
          <button type="button" className="btn" disabled={testingAi} onClick={() => void handleTestAi()}>
            {testingAi ? <Loader2 size={14} className="spin" /> : null}
            Save &amp; Test Connection
          </button>
        </div>

        {testResult ? (
          <div className={testResult.ok ? "success-banner" : "error-banner"} style={{ marginTop: 10 }}>
            {testResult.message}
          </div>
        ) : null}
      </div>

      <div className="two-col">
        <div className="card">
          <div className="section-header">
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <ScanText size={18} color="#d97706" />
              <h2 className="section-title">Local OCR (Tesseract.js)</h2>
            </div>
            <span className="badge badge-ocr">
              {status?.counts.needs_ocr ?? 0} flagged
            </span>
          </div>
          <p style={{ fontSize: 13, color: "#475569", marginTop: 0 }}>
            Runs Tesseract OCR locally on scanned PDFs and images flagged with{" "}
            <code>needs_vision_ocr = 1</code>, saving extracted text directly into{" "}
            <code>health.db</code> and updating full-text search.
          </p>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button
              className="btn btn-primary"
              onClick={onOcrAllNeeded}
              disabled={ocrRunning || !status || status.counts.needs_ocr === 0}
            >
              <ScanText size={14} />
              {ocrRunning ? "OCR Running..." : "Run Batch OCR on Flagged Docs"}
            </button>
            <button className="btn" onClick={onViewNeedsOcr}>
              View in Documents
            </button>
          </div>
        </div>

        <div className="card">
          <div className="section-header">
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <HardDriveDownload size={18} color="#0f766e" />
              <h2 className="section-title">Backups</h2>
            </div>
            <button
              className="btn btn-primary"
              onClick={() => void handleBackup()}
              disabled={backingUp || syncing}
            >
              <HardDriveDownload size={14} />
              {backingUp ? "Backing up..." : "Create Backup Now"}
            </button>
          </div>

          {backups.length === 0 ? (
            <div className="empty-state" style={{ padding: 14 }}>
              No backups yet. Click <strong>Create Backup Now</strong> to save a timestamped copy
              under <code>backups/</code>.
            </div>
          ) : (
            <div className="table-wrap" style={{ maxHeight: 220, overflowY: "auto" }}>
              <table>
                <thead>
                  <tr>
                    <th>Filename</th>
                    <th>Size</th>
                    <th>Created</th>
                  </tr>
                </thead>
                <tbody>
                  {backups.map((b) => (
                    <tr key={b.filename}>
                      <td className="mono" style={{ fontSize: 12 }}>
                        {b.filename}
                      </td>
                      <td className="mono" style={{ fontSize: 12 }}>
                        {formatBytes(b.sizeBytes)}
                      </td>
                      <td style={{ fontSize: 12, color: "#64748b" }}>
                        {formatDateTime(b.createdAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      <div className="card">
        <div className="section-header">
          <h2 className="section-title">Recent Sync / Ingest Runs</h2>
          <span style={{ fontSize: 12, color: "#64748b" }}>
            Last {status?.recentIngestRuns.length ?? 0} runs
          </span>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Time</th>
                <th>Source</th>
                <th>Scanned</th>
                <th>Added</th>
                <th>Rows</th>
                <th>Notes</th>
              </tr>
            </thead>
            <tbody>
              {(status?.recentIngestRuns ?? []).map((r) => (
                <tr key={r.id}>
                  <td className="mono" style={{ fontSize: 12, whiteSpace: "nowrap" }}>
                    {formatDateTime(r.run_at)}
                  </td>
                  <td>
                    <span className="badge">{r.source}</span>
                  </td>
                  <td className="mono">{r.files_scanned}</td>
                  <td className="mono">{r.files_added}</td>
                  <td className="mono">{r.rows_added}</td>
                  <td style={{ fontSize: 12, color: "#475569" }}>{r.notes ?? "—"}</td>
                </tr>
              ))}
              {status && status.recentIngestRuns.length === 0 ? (
                <tr>
                  <td colSpan={6} className="empty-state">
                    No ingest runs recorded yet.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
