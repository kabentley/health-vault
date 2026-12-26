import React, { useCallback, useEffect, useState } from "react";
import {
  Activity,
  Archive,
  Cpu,
  Database,
  FolderOpen,
  HardDriveDownload,
  KeyRound,
  Loader2,
  Lock,
  RefreshCw,
  ScanText,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import {
  compactVaultApi,
  createVaultBackup,
  getAiSettings,
  getLooseFilesAudit,
  getVaultBackups,
  getVaultStatus,
  listOllamaModels,
  listOpenAiModels,
  rekeyVaultApi,
  saveAiSettings,
  saveBackupSettingsApi,
  testAiConnection,
  verifyVaultIntegrityApi,
} from "../api";
import type {
  AiProvider,
  AiSettingsPatch,
  AiSettingsPublic,
  BackupEntry,
  LooseFilesAudit,
  OllamaModelInfo,
  VaultIntegrityResult,
  VaultStatusResponse,
} from "../types";
import { formatBytes, formatDateTime } from "../utils/format";

const FALLBACK_OPENAI_MODELS = [
  "gpt-5.4",
  "gpt-5.2",
  "gpt-5-mini",
  "gpt-4.1",
  "gpt-4.1-mini",
];

interface Props {
  syncing: boolean;
  ocrRunning: boolean;
  autoOcrAfterSync: boolean;
  autoAiExtractAfterImport?: boolean;
  isEncryptedVault?: boolean;
  secondaryBackupDir?: string | null;
  onLockVault?: () => void;
  onToggleAutoOcr: (enabled: boolean) => void;
  onToggleAutoAiExtract?: (enabled: boolean) => void;
  onSyncNow: () => void;
  onOcrAllNeeded: () => void;
  onViewNeedsOcr: () => void;
  refreshKey: number;
}

export const SettingsPage: React.FC<Props> = ({
  syncing,
  ocrRunning,
  autoOcrAfterSync,
  autoAiExtractAfterImport = false,
  isEncryptedVault = false,
  secondaryBackupDir: initialSecondaryBackupDir = null,
  onLockVault,
  onToggleAutoOcr,
  onToggleAutoAiExtract,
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

  // Encrypted vault management
  const [secondaryDir, setSecondaryDir] = useState<string>(initialSecondaryBackupDir || "");
  const [verifying, setVerifying] = useState(false);
  const [integrity, setIntegrity] = useState<VaultIntegrityResult | null>(null);
  const [compacting, setCompacting] = useState(false);
  const [exportingZip, setExportingZip] = useState(false);
  const [showRekey, setShowRekey] = useState(false);
  const [curPass, setCurPass] = useState("");
  const [newPass, setNewPass] = useState("");
  const [confirmNewPass, setConfirmNewPass] = useState("");
  const [rekeyRemember, setRekeyRemember] = useState(true);
  const [rekeying, setRekeying] = useState(false);

  // Apple Health ZIP / CSV importer + Loose-files cleanup wizard
  const [importingAh, setImportingAh] = useState(false);
  const [scanningLoose, setScanningLoose] = useState(false);
  const [trashingLoose, setTrashingLoose] = useState(false);
  const [looseAudit, setLooseAudit] = useState<LooseFilesAudit | null>(null);
  const [selDocs, setSelDocs] = useState(true);
  const [selFolders, setSelFolders] = useState(true);
  const [selSidecars, setSelSidecars] = useState(true);
  const [showLooseDetail, setShowLooseDetail] = useState(false);

  // AI provider settings (stored inside encrypted vault when encrypted, otherwise locally outside Dropbox)
  const [ai, setAi] = useState<AiSettingsPublic | null>(null);
  const [provider, setProvider] = useState<AiProvider>("openai");
  const [geminiModel, setGeminiModel] = useState("gemini-2.5-flash");
  const [openaiModel, setOpenaiModel] = useState("gpt-4.1");
  const [openaiExtractModel, setOpenaiExtractModel] = useState("gpt-4.1-mini");
  const [openaiModels, setOpenaiModels] = useState<Array<{ id: string; created: number }>>([]);
  const [openaiModelsLoading, setOpenaiModelsLoading] = useState(false);
  const [openaiModelsError, setOpenaiModelsError] = useState<string | null>(null);
  const [customOpenaiChat, setCustomOpenaiChat] = useState(false);
  const [customOpenaiExtract, setCustomOpenaiExtract] = useState(false);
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
  const [phiStrict, setPhiStrict] = useState(true);
  const [protectedNamesInput, setProtectedNamesInput] = useState("");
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

  const refreshOpenAiModels = useCallback(async () => {
    setOpenaiModelsLoading(true);
    setOpenaiModelsError(null);
    try {
      const list = await listOpenAiModels();
      setOpenaiModels(list);
      if (list.length > 0) {
        setCustomOpenaiChat(false);
        setCustomOpenaiExtract(false);
      }
    } catch (err) {
      setOpenaiModelsError(err instanceof Error ? err.message : "Could not load OpenAI models.");
    } finally {
      setOpenaiModelsLoading(false);
    }
  }, []);

  useEffect(() => {
    void getAiSettings()
      .then((s) => {
        setAi(s);
        setProvider(s.provider);
        setGeminiModel(s.geminiModel);
        setOpenaiModel(s.openaiModel);
        setOpenaiExtractModel(s.openaiExtractModel || "gpt-4.1-mini");
        setAnthropicModel(s.anthropicModel);
        setOllamaBaseUrl(s.ollamaBaseUrl);
        setOllamaModel(s.ollamaModel);
        setPhiMasking(s.piiMaskingEnabled);
        setPhiStrict(s.piiStrictMode);
        setProtectedNamesInput((s.protectedNames ?? []).join(", "));
        void refreshOllamaModels(s.ollamaBaseUrl);
        if (s.hasOpenaiKey) {
          void refreshOpenAiModels();
        }
      })
      .catch(() => {});
  }, [refreshOllamaModels, refreshOpenAiModels]);

  const handleSaveAi = async () => {
    setError(null);
    const patch: AiSettingsPatch = {
      provider,
      geminiModel: geminiModel.trim(),
      openaiModel: openaiModel.trim(),
      openaiExtractModel: openaiExtractModel.trim(),
      anthropicModel: anthropicModel.trim(),
      ollamaBaseUrl: ollamaBaseUrl.trim() || "http://127.0.0.1:11434",
      ollamaModel: ollamaModel.trim() || "qwen3.5:latest",
      piiMaskingEnabled: phiMasking,
      piiStrictMode: phiStrict,
      protectedNames: protectedNamesInput
        .split(",")
        .map((n) => n.trim())
        .filter(Boolean),
    };
    if (geminiKeyInput.trim()) patch.geminiApiKey = geminiKeyInput.trim();
    if (openaiKeyInput.trim()) patch.openaiApiKey = openaiKeyInput.trim();
    if (anthropicKeyInput.trim()) patch.anthropicApiKey = anthropicKeyInput.trim();

    const updated = await saveAiSettings(patch);
    setAi(updated);
    setProtectedNamesInput((updated.protectedNames ?? []).join(", "));
    const savedNewOpenaiKey = Boolean(openaiKeyInput.trim());
    setGeminiKeyInput("");
    setOpenaiKeyInput("");
    setAnthropicKeyInput("");
    if (savedNewOpenaiKey || (updated.hasOpenaiKey && openaiModels.length === 0)) {
      void refreshOpenAiModels();
    }
    setNotice(
      updated.keysStoredInVault
        ? "AI settings encrypted and saved inside your HealthVault database."
        : updated.keysEncryptedWithOs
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

  const handleVerifyIntegrity = async () => {
    setVerifying(true);
    setError(null);
    setNotice(null);
    try {
      const res = await verifyVaultIntegrityApi();
      setIntegrity(res);
      setNotice(
        res.ok
          ? `Integrity check passed: ${res.blobsVerified}/${res.totalDocuments} document BLOBs & ${res.companionBlobsVerified} imaging archives SHA-256 verified.`
          : `Integrity issues found: ${res.missingBlobs.length} missing BLOBs, ${res.hashMismatches.length} mismatches.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setVerifying(false);
    }
  };

  const handleCompact = async () => {
    setCompacting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await compactVaultApi();
      setNotice(
        `Vault compacted (backed up first): ${formatBytes(res.sizeBeforeBytes)} → ${formatBytes(res.sizeAfterBytes)}.`
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCompacting(false);
    }
  };

  const handleExportAllZip = async () => {
    if (!window.healthVault?.exportAllZip) return;
    setExportingZip(true);
    setError(null);
    setNotice(null);
    try {
      const res = await window.healthVault.exportAllZip();
      if (res) {
        setNotice(
          `Exported ${res.filesExported} documents${
            res.companionArchivesExported > 0
              ? ` + ${res.companionArchivesExported} imaging archive(s)`
              : ""
          } to ${res.path} (${formatBytes(res.zipSizeBytes)}).`
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setExportingZip(false);
    }
  };

  const handlePickSecondaryBackup = async () => {
    if (!window.healthVault?.pickBackupFolder) return;
    const picked = await window.healthVault.pickBackupFolder();
    if (!picked) return;
    await saveBackupSettingsApi(picked);
    setSecondaryDir(picked);
    setNotice(`Secondary backup folder set to ${picked}`);
  };

  const handleClearSecondaryBackup = async () => {
    await saveBackupSettingsApi(null);
    setSecondaryDir("");
    setNotice("Secondary backup folder cleared.");
  };

  const handleRekey = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    if (newPass.length < 4) {
      setError("New passphrase must be at least 4 characters.");
      return;
    }
    if (newPass !== confirmNewPass) {
      setError("New passphrases do not match.");
      return;
    }
    setRekeying(true);
    try {
      await rekeyVaultApi({
        currentPassphrase: curPass,
        newPassphrase: newPass,
        rememberPassphrase: rekeyRemember,
      });
      setCurPass("");
      setNewPass("");
      setConfirmNewPass("");
      setShowRekey(false);
      setNotice("Vault passphrase changed and database re-encrypted.");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRekeying(false);
    }
  };

  const handleImportAppleHealth = async () => {
    if (!window.healthVault?.importAppleHealth) return;
    setImportingAh(true);
    setError(null);
    setNotice(null);
    try {
      const res = await window.healthVault.importAppleHealth();
      if (res.cancelled || !res.result) return;
      const r = res.result;
      if (r.skippedDuplicate) {
        setNotice(`${r.filename} was already imported (matching SHA-256).`);
      } else if (r.source === "running_csv") {
        setNotice(`Imported ${r.workoutsAdded} workouts from ${r.filename}.`);
      } else {
        const extra: string[] = [];
        if (r.documentsAdded) extra.push(`${r.documentsAdded} reports added`);
        if (r.eventsUpdated) extra.push(`${r.eventsUpdated} timeline events linked`);
        setNotice(
          `Imported ${r.filename}: ${r.dailyRollupsUpdated} daily rollups, ${r.rawVitalsAdded} vital samples, ${r.workoutsAdded} workouts, ${r.ecgsAdded} ECGs, ${r.fhirRowsAdded} FHIR records` +
            (extra.length > 0 ? `, ${extra.join(", ")}` : "") +
            "."
        );
      }
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setImportingAh(false);
    }
  };

  const handleScanLooseFiles = async () => {
    setScanningLoose(true);
    setError(null);
    try {
      const audit = await getLooseFilesAudit();
      setLooseAudit(audit);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setScanningLoose(false);
    }
  };

  const handleTrashSelectedLoose = async () => {
    if (!looseAudit || !window.healthVault?.trashLooseFiles) return;
    const paths: string[] = [];
    if (selDocs) paths.push(...looseAudit.verifiedDocs.map((d) => d.path));
    if (selFolders) paths.push(...looseAudit.verifiedImagingFolders.map((f) => f.path));
    if (selSidecars) paths.push(...looseAudit.legacySidecars.map((l) => l.path));
    if (paths.length === 0) return;

    const ok = window.confirm(
      `Move ${paths.length} SHA-256 verified item(s) to the Windows Recycle Bin?\n\nYour encrypted vault and encrypted backup remain untouched. You can restore anything from the Recycle Bin if needed.`
    );
    if (!ok) return;

    setTrashingLoose(true);
    setError(null);
    setNotice(null);
    try {
      const res = await window.healthVault.trashLooseFiles(paths);
      setNotice(
        `Moved ${res.moved.length} item(s) to Recycle Bin (${formatBytes(res.totalBytesFreed)} freed)` +
          (res.failed.length > 0 ? ` · ${res.failed.length} skipped/failed.` : ".")
      );
      if (res.failed.length > 0) {
        setError(`Could not move ${res.failed.length} item(s): ${res.failed[0].error}`);
      }
      const next = await getLooseFilesAudit();
      setLooseAudit(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setTrashingLoose(false);
    }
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
            {window.healthVault?.importAppleHealth ? (
              <button
                className="btn"
                onClick={() => void handleImportAppleHealth()}
                disabled={importingAh || syncing}
                title="Import Apple Health export.zip (vitals, sleep, workouts, ECGs, FHIR records) or Running cardioActivities.csv directly into the vault"
              >
                {importingAh ? <Loader2 size={14} className="spin" /> : <Activity size={14} />}
                {importingAh ? "Importing Health Data..." : "Import Apple Health ZIP / CSV"}
              </button>
            ) : null}
            {!isEncryptedVault ? (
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
            ) : null}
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
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <ShieldCheck size={18} color={isEncryptedVault ? "#0f766e" : "#d97706"} />
            <h2 className="section-title">Vault Security &amp; Integrity</h2>
            <span className={isEncryptedVault ? "badge badge-teal" : "badge badge-ocr"}>
              {isEncryptedVault ? "AES-256 SQLCipher 4" : "Unencrypted Legacy"}
            </span>
          </div>
          {onLockVault ? (
            <button className="btn btn-sm" onClick={onLockVault}>
              <Lock size={13} />
              {isEncryptedVault ? "Lock Vault" : "Switch / Encrypt Vault"}
            </button>
          ) : null}
        </div>

        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <button
            className="btn btn-primary"
            onClick={() => void handleVerifyIntegrity()}
            disabled={verifying || syncing}
          >
            {verifying ? <Loader2 size={14} className="spin" /> : <ShieldCheck size={14} />}
            {verifying ? "Verifying SHA-256..." : "Verify Vault Integrity"}
          </button>
          <button
            className="btn"
            onClick={() => void handleCompact()}
            disabled={compacting || syncing}
          >
            {compacting ? <Loader2 size={14} className="spin" /> : null}
            Compact Vault (VACUUM)
          </button>
          {isEncryptedVault ? (
            <button className="btn" onClick={() => setShowRekey((v) => !v)}>
              <KeyRound size={14} />
              Change Passphrase
            </button>
          ) : null}
          {window.healthVault?.exportAllZip ? (
            <button
              className="btn"
              onClick={() => void handleExportAllZip()}
              disabled={exportingZip}
            >
              {exportingZip ? <Loader2 size={14} className="spin" /> : <Archive size={14} />}
              {exportingZip ? "Exporting..." : "Export All Documents (ZIP)"}
            </button>
          ) : null}
        </div>

        {integrity ? (
          <div
            className={integrity.ok ? "success-banner" : "error-banner"}
            style={{ marginTop: 12, fontSize: 12 }}
          >
            <strong>SQLite integrity:</strong> {integrity.integrityCheck} ·{" "}
            <strong>Journal:</strong> {integrity.journalMode ?? "—"} ·{" "}
            <strong>BLOBs verified:</strong> {integrity.blobsVerified}/{integrity.totalDocuments} ·{" "}
            <strong>Imaging archives verified:</strong> {integrity.companionBlobsVerified}
            {integrity.missingBlobs.length > 0
              ? ` · Missing BLOBs: ${integrity.missingBlobs.length}`
              : ""}
          </div>
        ) : null}

        {showRekey && isEncryptedVault ? (
          <form
            onSubmit={(e) => void handleRekey(e)}
            style={{
              marginTop: 12,
              padding: 12,
              borderRadius: 8,
              background: "#f8fafc",
              border: "1px solid #e2e8f0",
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
              gap: 10,
              alignItems: "end",
            }}
          >
            <label className="form-field">
              Current Passphrase
              <input
                type="password"
                className="input"
                value={curPass}
                onChange={(e) => setCurPass(e.target.value)}
              />
            </label>
            <label className="form-field">
              New Passphrase
              <input
                type="password"
                className="input"
                value={newPass}
                onChange={(e) => setNewPass(e.target.value)}
              />
            </label>
            <label className="form-field">
              Confirm New Passphrase
              <input
                type="password"
                className="input"
                value={confirmNewPass}
                onChange={(e) => setConfirmNewPass(e.target.value)}
              />
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12 }}>
              <input
                type="checkbox"
                checked={rekeyRemember}
                onChange={(e) => setRekeyRemember(e.target.checked)}
              />
              Update DPAPI saved passphrase
            </label>
            <button type="submit" className="btn btn-primary" disabled={rekeying}>
              {rekeying ? "Re-encrypting..." : "Update Passphrase"}
            </button>
          </form>
        ) : null}
      </div>

      {isEncryptedVault ? (
        <div className="card">
          <div className="section-header">
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Trash2 size={18} color="#dc2626" />
              <h2 className="section-title">Clean Up Loose Unsecured Files</h2>
            </div>
            <button
              className="btn"
              onClick={() => void handleScanLooseFiles()}
              disabled={scanningLoose || trashingLoose}
            >
              {scanningLoose ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}
              {scanningLoose ? "Scanning & Hashing..." : "Scan Loose Files"}
            </button>
          </div>
          <p style={{ fontSize: 13, color: "#475569", marginTop: 0 }}>
            Verifies every loose file on disk against its encrypted SHA-256 BLOB inside{" "}
            <code>health-vault.db</code>. Selected items are moved safely to the{" "}
            <strong>Windows Recycle Bin</strong> (never permanently deleted), and encrypted backups
            are never touched.
          </p>

          {looseAudit ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                <span className={looseAudit.isEncrypted ? "badge badge-teal" : "badge badge-flag"}>
                  {looseAudit.isEncrypted ? "Vault Encrypted" : "Not Encrypted"}
                </span>
                <span
                  className={looseAudit.hasEncryptedBackup ? "badge badge-teal" : "badge badge-ocr"}
                >
                  {looseAudit.hasEncryptedBackup
                    ? `${looseAudit.encryptedBackupCount} Encrypted Backup(s)`
                    : "No Encrypted Backup Yet"}
                </span>
                <span className={looseAudit.integrityOk ? "badge badge-teal" : "badge badge-flag"}>
                  {looseAudit.integrityOk ? "SHA-256 Integrity OK" : "Integrity Check Failed"}
                </span>
              </div>

              {!looseAudit.hasEncryptedBackup ? (
                <div className="error-banner" style={{ background: "#fffbeb", borderColor: "#fcd34d", color: "#78350f" }}>
                  Create at least one encrypted backup (in <strong>Backups</strong> below) before
                  moving loose files to the Recycle Bin.
                </div>
              ) : null}

              <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 13 }}>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
                  <input type="checkbox" checked={selDocs} onChange={(e) => setSelDocs(e.target.checked)} />
                  <span>
                    <strong>{looseAudit.verifiedDocs.length}</strong> SHA-256 verified loose
                    documents (
                    {formatBytes(looseAudit.verifiedDocs.reduce((s, d) => s + d.sizeBytes, 0))})
                  </span>
                </label>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={selFolders}
                    onChange={(e) => setSelFolders(e.target.checked)}
                  />
                  <span>
                    <strong>{looseAudit.verifiedImagingFolders.length}</strong> verified companion
                    imaging folder(s) (
                    {formatBytes(
                      looseAudit.verifiedImagingFolders.reduce((s, f) => s + f.sizeBytes, 0)
                    )}
                    )
                  </span>
                </label>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={selSidecars}
                    onChange={(e) => setSelSidecars(e.target.checked)}
                  />
                  <span>
                    <strong>{looseAudit.legacySidecars.length}</strong> legacy plaintext sidecar(s)
                    — <code>health.db</code>, plaintext backups, <code>extractions/</code>,{" "}
                    <code>inbox/</code>, old cache (
                    {formatBytes(looseAudit.legacySidecars.reduce((s, l) => s + l.sizeBytes, 0))})
                  </span>
                </label>
              </div>

              {looseAudit.skippedUnverified.length > 0 ? (
                <div className="error-banner" style={{ fontSize: 12 }}>
                  <strong>{looseAudit.skippedUnverified.length} item(s) skipped (not eligible):</strong>{" "}
                  {looseAudit.skippedUnverified
                    .slice(0, 5)
                    .map((s) => `${s.filename} (${s.reason})`)
                    .join("; ")}
                </div>
              ) : null}

              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                {window.healthVault?.trashLooseFiles ? (
                  <button
                    className="btn"
                    style={{ background: "#dc2626", borderColor: "#dc2626", color: "#fff" }}
                    disabled={
                      trashingLoose ||
                      !looseAudit.readyForCleanup ||
                      ((!selDocs || looseAudit.verifiedDocs.length === 0) &&
                        (!selFolders || looseAudit.verifiedImagingFolders.length === 0) &&
                        (!selSidecars || looseAudit.legacySidecars.length === 0))
                    }
                    onClick={() => void handleTrashSelectedLoose()}
                  >
                    {trashingLoose ? <Loader2 size={14} className="spin" /> : <Trash2 size={14} />}
                    {trashingLoose ? "Moving to Recycle Bin..." : "Move Selected to Recycle Bin"}
                  </button>
                ) : null}
                <button className="btn btn-sm" onClick={() => setShowLooseDetail((v) => !v)}>
                  {showLooseDetail ? "Hide" : "Show"} File List
                </button>
                <span style={{ fontSize: 12, color: "#64748b" }}>
                  Total reclaimable: <strong>{formatBytes(looseAudit.totalReclaimableBytes)}</strong>
                </span>
              </div>

              {showLooseDetail ? (
                <pre className="transcript-box" style={{ maxHeight: 220, fontSize: 11 }}>
                  {[
                    ...looseAudit.verifiedImagingFolders.map(
                      (f) => `[IMAGING FOLDER] ${f.path} (${f.fileCount} files, ${formatBytes(f.sizeBytes)})`
                    ),
                    ...looseAudit.legacySidecars.map(
                      (l) => `[SIDEBAR/PLAIN]  ${l.label} — ${l.path} (${formatBytes(l.sizeBytes)})`
                    ),
                    ...looseAudit.verifiedDocs.map(
                      (d) => `[VERIFIED DOC]   ${d.path} (${formatBytes(d.sizeBytes)})`
                    ),
                  ].join("\n") || "No loose files found!"}
                </pre>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="card">
        <div className="section-header">
          <div>
            <h2 className="section-title">AI Analysis Provider</h2>
            <div style={{ fontSize: 12, color: "#64748b", marginTop: 2 }}>
              {ai?.keysStoredInVault || isEncryptedVault
                ? "API keys are stored encrypted inside your AES-256 HealthVault database and travel safely with your vault."
                : ai?.keysEncryptedWithOs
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
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, marginBottom: 6 }}>
              <div style={{ fontSize: 12, fontWeight: 700 }}>
                OpenAI{" "}
                {openaiModels.length > 0 ? (
                  <span style={{ fontWeight: 400, color: "#059669", fontSize: 11 }}>
                    ({openaiModels.length} live)
                  </span>
                ) : null}
              </div>
              {ai?.hasOpenaiKey ? (
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{ padding: "2px 6px", fontSize: 10.5 }}
                  disabled={openaiModelsLoading}
                  onClick={() => void refreshOpenAiModels()}
                  title="Fetch active models from your OpenAI account"
                >
                  <RefreshCw size={10} className={openaiModelsLoading ? "spin" : ""} />
                  Refresh Models
                </button>
              ) : null}
            </div>
            <input
              type="password"
              className="input mono"
              style={{ width: "100%", marginBottom: 6 }}
              value={openaiKeyInput}
              onChange={(e) => setOpenaiKeyInput(e.target.value)}
              placeholder={ai?.hasOpenaiKey ? `Saved (${ai.openaiKeyPreview})` : "sk-..."}
            />
            {(() => {
              const modelIds =
                openaiModels.length > 0
                  ? openaiModels.map((m) => m.id)
                  : FALLBACK_OPENAI_MODELS;
              const hasChat = modelIds.includes(openaiModel);
              const hasExtract = modelIds.includes(openaiExtractModel);
              return (
                <>
                  <label style={{ display: "block", fontSize: 10.5, color: "#475569", marginBottom: 2 }}>
                    Medical Q&amp;A (AI Analyst)
                  </label>
                  <select
                    className="select mono"
                    style={{ width: "100%", fontSize: 11.5, marginBottom: customOpenaiChat ? 4 : 6 }}
                    value={customOpenaiChat ? "__custom__" : openaiModel}
                    onChange={(e) => {
                      if (e.target.value === "__custom__") {
                        setCustomOpenaiChat(true);
                      } else {
                        setCustomOpenaiChat(false);
                        setOpenaiModel(e.target.value);
                      }
                    }}
                  >
                    {!hasChat && openaiModel ? (
                      <option value={openaiModel}>
                        {openaiModel} {openaiModels.length > 0 ? "(not in live list — pick another)" : "(current)"}
                      </option>
                    ) : null}
                    {modelIds.map((id) => (
                      <option key={id} value={id}>
                        {id}
                      </option>
                    ))}
                    <option value="__custom__">Custom model ID...</option>
                  </select>
                  {customOpenaiChat ? (
                    <input
                      className="input mono"
                      style={{ width: "100%", marginBottom: 6 }}
                      value={openaiModel}
                      onChange={(e) => setOpenaiModel(e.target.value)}
                      placeholder="e.g. gpt-4.1"
                    />
                  ) : null}

                  <label style={{ display: "block", fontSize: 10.5, color: "#475569", marginBottom: 2 }}>
                    Document Parsing (AI Extract)
                  </label>
                  <select
                    className="select mono"
                    style={{ width: "100%", fontSize: 11.5, marginBottom: customOpenaiExtract ? 4 : 0 }}
                    value={customOpenaiExtract ? "__custom__" : openaiExtractModel}
                    onChange={(e) => {
                      if (e.target.value === "__custom__") {
                        setCustomOpenaiExtract(true);
                      } else {
                        setCustomOpenaiExtract(false);
                        setOpenaiExtractModel(e.target.value);
                      }
                    }}
                  >
                    {!hasExtract && openaiExtractModel ? (
                      <option value={openaiExtractModel}>
                        {openaiExtractModel}{" "}
                        {openaiModels.length > 0 ? "(not in live list — pick another)" : "(current)"}
                      </option>
                    ) : null}
                    {modelIds.map((id) => (
                      <option key={id} value={id}>
                        {id}
                      </option>
                    ))}
                    <option value="__custom__">Custom model ID...</option>
                  </select>
                  {customOpenaiExtract ? (
                    <input
                      className="input mono"
                      style={{ width: "100%" }}
                      value={openaiExtractModel}
                      onChange={(e) => setOpenaiExtractModel(e.target.value)}
                      placeholder="e.g. gpt-4.1-mini"
                    />
                  ) : null}
                </>
              );
            })()}
            {openaiModelsError ? (
              <div style={{ fontSize: 10.5, color: "#b45309", marginTop: 4 }}>
                {openaiModelsError}
              </div>
            ) : null}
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
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ display: "flex", gap: 20, flexWrap: "wrap" }}>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <input
                  type="checkbox"
                  checked={phiMasking}
                  onChange={(e) => setPhiMasking(e.target.checked)}
                />
                Mask patient names, DOBs, SSNs, EINs, MRNs, member/Medicare/policy IDs, and account numbers before cloud AI calls (names restored locally)
              </label>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <input
                  type="checkbox"
                  checked={phiStrict}
                  onChange={(e) => setPhiStrict(e.target.checked)}
                />
                Strict mode (also mask phone/fax numbers, emails, street addresses, and order/claim/Rx numbers)
              </label>
            </div>
            <label className="form-field" style={{ maxWidth: 460 }}>
              <span style={{ fontSize: 11, color: "#475569" }}>
                Additional protected names / initials (optional, comma-separated — patient name &amp; DOB are also auto-detected)
              </span>
              <input
                className="input"
                value={protectedNamesInput}
                onChange={(e) => setProtectedNamesInput(e.target.value)}
                placeholder="e.g. Jane Doe (JD)"
              />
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
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <span className={autoOcrAfterSync ? "badge badge-teal" : "badge"}>
                {autoOcrAfterSync ? "Auto-OCR ON" : "Auto-OCR OFF"}
              </span>
              <span className="badge badge-ocr">
                {status?.counts.needs_ocr ?? 0} flagged
              </span>
            </div>
          </div>
          <p style={{ fontSize: 13, color: "#475569", marginTop: 0 }}>
            Runs Tesseract OCR locally on scanned PDFs and images flagged with{" "}
            <code>needs_vision_ocr = 1</code>, saving extracted text directly into your vault,
            auto-classifying metadata, and updating full-text search.
          </p>
          <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 12 }}>
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 8,
                fontSize: 13,
                fontWeight: 500,
                color: "#0f172a",
                cursor: "pointer",
              }}
            >
              <input
                type="checkbox"
                checked={autoOcrAfterSync}
                onChange={(e) => onToggleAutoOcr(e.target.checked)}
              />
              Auto-OCR newly synced scanned PDFs after Sync or Import
            </label>
            {onToggleAutoAiExtract ? (
              <label
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 8,
                  fontSize: 13,
                  fontWeight: 500,
                  color: "#0f172a",
                  cursor: "pointer",
                }}
              >
                <input
                  type="checkbox"
                  checked={autoAiExtractAfterImport}
                  onChange={(e) => onToggleAutoAiExtract(e.target.checked)}
                />
                Auto-run AI Extract (labs, events, meds &amp; summary) on newly imported documents
              </label>
            ) : null}
            <div style={{ fontSize: 11, color: "#64748b", paddingLeft: 22 }}>
              Offline classification, smart naming, and local OCR always run automatically; AI
              Extract uses the provider configured above.
            </div>
          </div>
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

          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 10, fontSize: 12 }}>
            <span style={{ color: "#475569" }}>
              <strong>Secondary backup mirror:</strong>{" "}
              {secondaryDir ? <code className="mono">{secondaryDir}</code> : "None (primary backups/ only)"}
            </span>
            {window.healthVault?.pickBackupFolder ? (
              <button className="btn btn-sm" onClick={() => void handlePickSecondaryBackup()}>
                <FolderOpen size={12} />
                Set Folder...
              </button>
            ) : null}
            {secondaryDir ? (
              <button className="btn btn-sm" onClick={() => void handleClearSecondaryBackup()}>
                Clear
              </button>
            ) : null}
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
