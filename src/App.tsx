import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  Bot,
  CalendarClock,
  ClipboardList,
  FileText,
  FlaskConical,
  HeartPulse,
  LayoutDashboard,
  Lock,
  Loader2,
  RefreshCw,
  ScanText,
  Search,
  Settings,
  ShieldCheck,
  Sparkles,
  Square,
  Upload,
  X,
} from "lucide-react";
import {
  extractDocumentWithAi,
  getAiSettings,
  getDocuments,
  getOverview,
  getSyncStatus,
  getVaultLockStatus,
  importPdfFile,
  lockVaultApi,
  triggerSync,
  type ImportBatchResult,
} from "./api";
import { AiAnalystPage } from "./components/AiAnalystPage";
import { DoctorPrepPage } from "./components/DoctorPrepPage";
import { DocumentInspector } from "./components/DocumentInspector";
import { DocumentsPage } from "./components/DocumentsPage";
import { LabsPage } from "./components/LabsPage";
import { LockScreen } from "./components/LockScreen";
import { OverviewPage } from "./components/OverviewPage";
import { SettingsPage } from "./components/SettingsPage";
import { TimelinePage } from "./components/TimelinePage";
import { VitalsPage } from "./components/VitalsPage";
import type { OverviewResponse, TabId, VaultLockStatus } from "./types";
import {
  formatBatchOcrSummary,
  isOcrSupportedExt,
  runBatchOcr,
  type BatchOcrDocInput,
  type BatchOcrProgress,
} from "./utils/batchOcr";
import { formatBytes } from "./utils/format";
import {
  readAutoAiExtractAfterImport,
  readAutoOcrAfterSync,
  saveAutoAiExtractAfterImport,
  saveAutoOcrAfterSync,
} from "./utils/preferences";

const NAV_ITEMS: Array<{ id: TabId; label: string; Icon: React.ComponentType<{ size?: number }> }> = [
  { id: "overview", label: "Overview", Icon: LayoutDashboard },
  { id: "labs", label: "Lab Trends", Icon: FlaskConical },
  { id: "vitals", label: "Vitals & Activity", Icon: Activity },
  { id: "documents", label: "Documents", Icon: FileText },
  { id: "timeline", label: "Timeline & ECGs", Icon: CalendarClock },
  { id: "prep", label: "Doctor Prep", Icon: ClipboardList },
  { id: "ai", label: "AI Analyst", Icon: Bot },
  { id: "settings", label: "Settings", Icon: Settings },
];

const StandaloneViewerApp: React.FC<{ docId: number; initialPage?: number | null }> = ({
  docId,
  initialPage,
}) => {
  const [ocrProgress, setOcrProgress] = useState<BatchOcrProgress | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const abortRef = useRef<AbortController | null>(null);

  const handleRunOcr = async (doc: BatchOcrDocInput) => {
    if (abortRef.current) return;
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      await runBatchOcr([doc], {
        signal: controller.signal,
        onProgress: (p) => setOcrProgress(p.active ? p : null),
      });
      setRefreshToken((k) => k + 1);
    } finally {
      abortRef.current = null;
      setOcrProgress(null);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      {ocrProgress?.active ? (
        <div className="ocr-banner">
          <div className="ocr-banner-row">
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Loader2 size={14} className="spin" />
              <strong>
                Local OCR: {ocrProgress.currentTitle}
                {ocrProgress.currentDetail ? ` · ${ocrProgress.currentDetail}` : ""}
              </strong>
            </div>
            <button
              className="btn btn-sm"
              onClick={() => abortRef.current?.abort()}
              disabled={ocrProgress.cancelling}
            >
              <Square size={10} />
              {ocrProgress.cancelling ? "Stopping..." : "Stop"}
            </button>
          </div>
        </div>
      ) : null}
      <div style={{ flex: 1, minHeight: 0 }}>
        <DocumentInspector
          docId={docId}
          initialPage={initialPage}
          standalone
          ocrRunning={Boolean(ocrProgress?.active)}
          refreshToken={refreshToken}
          onRunOcrDoc={(d) => void handleRunOcr(d)}
          onClose={() => window.close()}
        />
      </div>
    </div>
  );
};

export default function App() {
  const params = new URLSearchParams(window.location.search);
  const viewerDocIdParam = params.get("viewerDocId");
  const viewerDocId = viewerDocIdParam ? Number(viewerDocIdParam) : NaN;
  const viewerPageParam = params.get("viewerPage");
  const viewerPage = viewerPageParam ? Number(viewerPageParam) : NaN;

  if (Number.isInteger(viewerDocId) && viewerDocId > 0) {
    return (
      <StandaloneViewerApp
        docId={viewerDocId}
        initialPage={Number.isInteger(viewerPage) && viewerPage >= 1 ? viewerPage : null}
      />
    );
  }

  return <LockGate />;
}

function LockGate() {
  const [lockStatus, setLockStatus] = useState<VaultLockStatus | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);

  useEffect(() => {
    void getVaultLockStatus()
      .then(setLockStatus)
      .catch((err) => setBootError(err instanceof Error ? err.message : String(err)));
  }, []);

  if (bootError) {
    return (
      <div style={{ padding: 32 }}>
        <div className="error-banner">Failed to connect to HealthVault backend: {bootError}</div>
      </div>
    );
  }

  if (!lockStatus) {
    return (
      <div className="lock-backdrop">
        <div style={{ color: "#e2e8f0", display: "flex", alignItems: "center", gap: 10 }}>
          <Loader2 size={18} className="spin" />
          <span>Starting HealthVault...</span>
        </div>
      </div>
    );
  }

  if (lockStatus.locked) {
    return (
      <LockScreen
        initialStatus={lockStatus}
        onUnlocked={(next) => setLockStatus(next)}
      />
    );
  }

  return (
    <MainApp
      lockStatus={lockStatus}
      onLocked={async () => {
        const next = await lockVaultApi();
        setLockStatus(next);
      }}
    />
  );
}

function MainApp({
  lockStatus,
  onLocked,
}: {
  lockStatus: VaultLockStatus;
  onLocked: () => Promise<void>;
}) {
  const isEncryptedVault = lockStatus.encrypted;
  const [tab, setTab] = useState<TabId>("overview");
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [selectedBiomarker, setSelectedBiomarker] = useState("LDL Cholesterol");
  const [selectedMetric, setSelectedMetric] = useState("BloodPressure");
  const [selectedDocId, setSelectedDocId] = useState<number | null>(null);
  const [targetPageNav, setTargetPageNav] = useState<{
    docId: number;
    page: number;
    token: number;
  } | null>(null);
  const [docQuery, setDocQuery] = useState("");
  const [quickSearch, setQuickSearch] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [syncNoticeKind, setSyncNoticeKind] = useState<"teal" | "flag">("teal");
  const [refreshKey, setRefreshKey] = useState(0);
  const [needsOcrFilterToken, setNeedsOcrFilterToken] = useState(0);
  const [batchOcrProgress, setBatchOcrProgress] = useState<BatchOcrProgress | null>(null);
  const [aiExtractProgress, setAiExtractProgress] = useState<{
    active: boolean;
    cancelling: boolean;
    processed: number;
    total: number;
    succeeded: number;
    failed: number;
    labsAdded: number;
    eventsAdded: number;
    medsAdded: number;
    immsAdded: number;
    redactions: number;
    currentTitle: string;
    modelLabel: string;
    startedAt: number;
  } | null>(null);
  const [aiExtractElapsed, setAiExtractElapsed] = useState(0);
  const [autoOcrAfterSync, setAutoOcrAfterSync] = useState<boolean>(() =>
    readAutoOcrAfterSync(true)
  );
  const [autoAiExtractAfterImport, setAutoAiExtractAfterImport] = useState<boolean>(() =>
    readAutoAiExtractAfterImport(true)
  );

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  const dragDepthRef = useRef(0);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const batchOcrAbortRef = useRef<AbortController | null>(null);
  const aiExtractCancelRef = useRef(false);
  const autoOcrAfterSyncRef = useRef(autoOcrAfterSync);
  const autoAiExtractAfterImportRef = useRef(autoAiExtractAfterImport);
  const syncingRef = useRef(false);

  const handleToggleAutoOcr = useCallback((enabled: boolean) => {
    setAutoOcrAfterSync(enabled);
    autoOcrAfterSyncRef.current = enabled;
    saveAutoOcrAfterSync(enabled);
  }, []);

  const handleToggleAutoAiExtract = useCallback((enabled: boolean) => {
    setAutoAiExtractAfterImport(enabled);
    autoAiExtractAfterImportRef.current = enabled;
    saveAutoAiExtractAfterImport(enabled);
  }, []);

  const showNotice = useCallback(
    (msg: string, kind: "teal" | "flag" = "teal", durationMs = 5000) => {
      if (noticeTimerRef.current) {
        clearTimeout(noticeTimerRef.current);
        noticeTimerRef.current = null;
      }
      setSyncNoticeKind(kind);
      setSyncNotice(msg);
      if (durationMs > 0) {
        noticeTimerRef.current = setTimeout(() => {
          setSyncNotice(null);
          noticeTimerRef.current = null;
        }, durationMs);
      }
    },
    []
  );

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    };
  }, []);

  const clearDragOverlay = useCallback(() => {
    dragDepthRef.current = 0;
    setDragActive(false);
  }, []);

  useEffect(() => {
    clearDragOverlay();
    if (mainRef.current) {
      mainRef.current.scrollTop = 0;
    }
  }, [tab, clearDragOverlay]);

  const reloadOverview = useCallback(() => {
    getOverview()
      .then(setOverview)
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, []);

  useEffect(() => {
    reloadOverview();
  }, [refreshKey, reloadOverview]);

  const startBatchOcr = useCallback(
    async (
      docs: BatchOcrDocInput[],
      confirmMessage?: string,
      options?: { skipSyncGuard?: boolean }
    ) => {
      if (batchOcrAbortRef.current) {
        showNotice("Batch OCR is already running.", "flag", 4000);
        return;
      }
      if (syncingRef.current && !options?.skipSyncGuard) {
        showNotice("Wait for sync to finish before running OCR.", "flag", 4000);
        return;
      }
      const supported = docs.filter((d) => isOcrSupportedExt(d.fileExt));
      if (supported.length === 0) {
        showNotice("No OCR-supported PDFs or images found.", "flag", 4000);
        return;
      }
      if (confirmMessage && !window.confirm(confirmMessage)) return;

      const controller = new AbortController();
      batchOcrAbortRef.current = controller;
      let savedCount = 0;

      setBatchOcrProgress({
        active: true,
        cancelling: false,
        processed: 0,
        total: supported.length,
        succeeded: 0,
        noText: 0,
        failed: 0,
        currentDocId: null,
        currentTitle: "Starting local OCR…",
        currentDetail: "Preparing queue",
        recentErrors: [],
      });

      try {
        const res = await runBatchOcr(supported, {
          signal: controller.signal,
          onProgress: (p) => setBatchOcrProgress(p.active ? p : null),
          onDocSaved: () => {
            savedCount += 1;
            if (savedCount % 5 === 0) {
              setRefreshKey((k) => k + 1);
            }
          },
        });
        showNotice(formatBatchOcrSummary(res), res.failed > 0 ? "flag" : "teal", 7000);
      } catch (err) {
        showNotice(
          `Batch OCR failed: ${err instanceof Error ? err.message : String(err)}`,
          "flag",
          7000
        );
      } finally {
        batchOcrAbortRef.current = null;
        setBatchOcrProgress(null);
        setRefreshKey((k) => k + 1);
      }
    },
    [showNotice]
  );

  const runAutoOcrIfNeeded = useCallback(async () => {
    if (batchOcrAbortRef.current) return;
    try {
      const res = await getDocuments("", "all", "", 1000, true);
      const supported = res.rows
        .filter((d) => isOcrSupportedExt(d.file_ext))
        .map((d) => ({
          id: d.id,
          title: d.title || d.filename,
          fileExt: d.file_ext,
        }));
      if (supported.length === 0) return;
      await startBatchOcr(supported, undefined, { skipSyncGuard: true });
    } catch (err) {
      showNotice(
        `Auto-OCR failed to load queue: ${err instanceof Error ? err.message : String(err)}`,
        "flag",
        6000
      );
    }
  }, [showNotice, startBatchOcr]);

  const handleSync = async (options?: { startingNotice?: string; doneNotice?: string }) => {
    if (syncingRef.current) return;
    syncingRef.current = true;
    setSyncing(true);
    showNotice(options?.startingNotice || "Syncing new data...", "teal", 0);
    let syncSucceeded = false;
    try {
      await triggerSync();
      while (true) {
        await new Promise((r) => setTimeout(r, 1200));
        const st = await getSyncStatus();
        if (!st.running) {
          if (st.lastExitCode === 0) {
            syncSucceeded = true;
            showNotice(options?.doneNotice || "Synced!", "teal", 6000);
            setRefreshKey((k) => k + 1);
          } else {
            showNotice(`Sync failed (exit ${st.lastExitCode})`, "flag", 7000);
          }
          break;
        }
      }
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Sync failed", "flag", 7000);
    } finally {
      syncingRef.current = false;
      setSyncing(false);
    }
    if (syncSucceeded && autoOcrAfterSyncRef.current) {
      await runAutoOcrIfNeeded();
    }
  };

  const handleOcrAllNeeded = useCallback(async () => {
    if (batchOcrAbortRef.current) {
      showNotice("Batch OCR is already running.", "flag", 4000);
      return;
    }
    try {
      const res = await getDocuments("", "all", "", 1000, true);
      const supported = res.rows
        .filter((d) => isOcrSupportedExt(d.file_ext))
        .map((d) => ({
          id: d.id,
          title: d.title || d.filename,
          fileExt: d.file_ext,
        }));
      if (supported.length === 0) {
        showNotice("No documents currently need OCR.", "teal", 4000);
        return;
      }
      await startBatchOcr(
        supported,
        `Run local Tesseract OCR on ${supported.length} document(s) flagged as needing OCR?\n\nEverything runs locally on this PC (first run downloads the English model if not cached). You can stop anytime.`
      );
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Failed to load OCR queue", "flag", 6000);
    }
  }, [showNotice, startBatchOcr]);

  const handleCancelBatchOcr = useCallback(() => {
    if (!batchOcrAbortRef.current) return;
    setBatchOcrProgress((prev) => (prev ? { ...prev, cancelling: true } : prev));
    batchOcrAbortRef.current.abort();
  }, []);

  const handleViewNeedsOcr = useCallback(() => {
    setNeedsOcrFilterToken((t) => t + 1);
    setTab("documents");
  }, []);

  useEffect(() => {
    if (!aiExtractProgress?.active) {
      setAiExtractElapsed(0);
      return;
    }
    const started = aiExtractProgress.startedAt;
    const timer = setInterval(() => {
      setAiExtractElapsed(Math.floor((Date.now() - started) / 1000));
    }, 1000);
    return () => clearInterval(timer);
  }, [aiExtractProgress?.active, aiExtractProgress?.startedAt]);

  const handleCancelAiExtract = useCallback(() => {
    aiExtractCancelRef.current = true;
    setAiExtractProgress((prev) => (prev ? { ...prev, cancelling: true } : prev));
  }, []);

  const runAutoAiExtractOnDocs = useCallback(
    async (docs: Array<{ id: number; title: string }>) => {
      if (docs.length === 0) return;
      let modelLabel = "AI";
      try {
        const settings = await getAiSettings();
        const hasKey =
          settings.provider === "ollama" ||
          (settings.provider === "openai" && settings.hasOpenaiKey) ||
          (settings.provider === "gemini" && settings.hasGeminiKey) ||
          (settings.provider === "anthropic" && settings.hasAnthropicKey);
        if (!hasKey) return;
        const model =
          settings.provider === "ollama"
            ? settings.ollamaModel
            : settings.provider === "openai"
            ? settings.openaiExtractModel || settings.openaiModel
            : settings.provider === "anthropic"
            ? settings.anthropicModel
            : settings.geminiModel;
        modelLabel = `${settings.provider} · ${model}`;
      } catch {
        return;
      }

      aiExtractCancelRef.current = false;
      let succeeded = 0;
      let failed = 0;
      let labsAdded = 0;
      let eventsAdded = 0;
      let medsAdded = 0;
      let immsAdded = 0;
      let redactions = 0;
      let lastError: string | null = null;
      const startedAt = Date.now();

      setAiExtractProgress({
        active: true,
        cancelling: false,
        processed: 0,
        total: docs.length,
        succeeded: 0,
        failed: 0,
        labsAdded: 0,
        eventsAdded: 0,
        medsAdded: 0,
        immsAdded: 0,
        redactions: 0,
        currentTitle: docs[0].title,
        modelLabel,
        startedAt,
      });

      try {
        for (let i = 0; i < docs.length; i++) {
          if (aiExtractCancelRef.current) break;
          const doc = docs[i];
          setAiExtractProgress((prev) =>
            prev ? { ...prev, currentTitle: doc.title } : prev
          );
          try {
            const res = await extractDocumentWithAi(doc.id);
            succeeded += 1;
            labsAdded += res.labsAdded;
            eventsAdded += res.eventsAdded;
            medsAdded += res.medsAdded;
            immsAdded += res.immsAdded;
            redactions += res.piiRedactionCount;
          } catch (err) {
            failed += 1;
            lastError = err instanceof Error ? err.message : String(err);
            break;
          } finally {
            setAiExtractProgress((prev) =>
              prev
                ? {
                    ...prev,
                    processed: i + 1,
                    succeeded,
                    failed,
                    labsAdded,
                    eventsAdded,
                    medsAdded,
                    immsAdded,
                    redactions,
                  }
                : prev
            );
          }
        }
      } finally {
        setAiExtractProgress(null);
        aiExtractCancelRef.current = false;
      }

      if (failed > 0 && lastError) {
        showNotice(`Auto AI Extract stopped: ${lastError}`, "flag", 7000);
      } else if (succeeded > 0) {
        const parts: string[] = [];
        if (labsAdded > 0) parts.push(`+${labsAdded} labs`);
        if (eventsAdded > 0) parts.push(`+${eventsAdded} events`);
        if (medsAdded > 0) parts.push(`+${medsAdded} meds`);
        if (immsAdded > 0) parts.push(`+${immsAdded} vaccines`);
        const details = parts.length > 0 ? `: ${parts.join(", ")}` : "";
        const maskNote = redactions > 0 ? ` (${redactions} PHI masked)` : "";
        showNotice(
          `AI Extracted ${succeeded} doc${succeeded === 1 ? "" : "s"}${details}${maskNote}`,
          "teal",
          7000
        );
      }
      reloadOverview();
      setRefreshKey((k) => k + 1);
    },
    [reloadOverview, showNotice]
  );

  const formatHealthImportSummary = (
    items: NonNullable<ImportBatchResult["healthImports"]>
  ): string => {
    const msgs: string[] = [];
    for (const res of items) {
      if (res.skippedDuplicate) {
        msgs.push(`${res.filename}: already imported (skipped)`);
        continue;
      }
      const parts: string[] = [];
      if (res.rawVitalsAdded) parts.push(`${res.rawVitalsAdded} vitals`);
      if (res.workoutsAdded) parts.push(`${res.workoutsAdded} workouts`);
      if (res.ecgsAdded) parts.push(`${res.ecgsAdded} ECGs`);
      if (res.fhirRowsAdded) parts.push(`${res.fhirRowsAdded} clinical records`);
      if (res.documentsAdded) parts.push(`${res.documentsAdded} reports added`);
      if (res.eventsUpdated) parts.push(`${res.eventsUpdated} timeline events linked`);
      msgs.push(
        parts.length > 0 ? `${res.filename}: ${parts.join(", ")}` : `${res.filename}: no new rows`
      );
    }
    return msgs.join(" · ");
  };

  const finalizeImport = async (summary: ImportBatchResult) => {
    const impCount = summary.imported.length;
    const dupCount = summary.duplicates.length;
    const errCount = summary.errors.length;
    const healthImports = summary.healthImports ?? [];

    if (healthImports.length > 0) {
      reloadOverview();
      setRefreshKey((k) => k + 1);
    }

    if (impCount > 0) {
      const first = summary.imported[0];
      const parts = [
        impCount === 1 && first.title
          ? `Imported "${first.title}"${first.docType ? ` (${first.docType})` : ""}`
          : `Imported ${impCount} file${impCount === 1 ? "" : "s"}`,
      ];
      if (dupCount > 0) parts.push(`skipped ${dupCount} duplicate${dupCount === 1 ? "" : "s"}`);
      if (errCount > 0) parts.push(`${errCount} failed`);
      if (healthImports.length > 0) parts.push(formatHealthImportSummary(healthImports));
      const label = parts.join(", ");
      setTab("documents");
      setSelectedDocId(first.docId ?? null);
      if (isEncryptedVault) {
        showNotice(`${label} (encrypted inside vault)!`, "teal", 6000);
        reloadOverview();
        setRefreshKey((k) => k + 1);
        if (autoOcrAfterSyncRef.current) {
          await runAutoOcrIfNeeded();
        }
        if (autoAiExtractAfterImportRef.current) {
          const extractDocs = summary.imported
            .filter(
              (item) =>
                typeof item.docId === "number" && !item.filename.toLowerCase().endsWith(".7z")
            )
            .map((item) => ({
              id: item.docId as number,
              title: item.title || item.filename,
            }));
          await runAutoAiExtractOnDocs(extractDocs);
        }
        reloadOverview();
        setRefreshKey((k) => k + 1);
      } else {
        await handleSync({
          startingNotice: `${label} — syncing...`,
          doneNotice: `${label} & synced!`,
        });
      }
    } else if (healthImports.length > 0) {
      const suffix = errCount > 0 ? ` · ${errCount} failed` : "";
      showNotice(
        `Health data imported — ${formatHealthImportSummary(healthImports)}${suffix}`,
        errCount > 0 ? "flag" : "teal",
        7000
      );
    } else if (dupCount > 0) {
      const parts = [
        `Skipped ${dupCount} duplicate file${dupCount === 1 ? "" : "s"} already in vault`,
      ];
      if (errCount > 0) parts.push(`${errCount} failed`);
      showNotice(parts.join(", "), "teal", 6000);
      if (dupCount === 1 && summary.duplicates[0].existingDocId) {
        setSelectedDocId(summary.duplicates[0].existingDocId);
        setTab("documents");
      }
    } else if (errCount > 0) {
      const firstErr = summary.errors[0].error || "Import failed";
      showNotice(
        errCount === 1 ? `Import failed: ${firstErr}` : `${errCount} imports failed: ${firstErr}`,
        "flag",
        7000
      );
    }
  };

  const handleImportButtonClick = async () => {
    if (window.healthVault?.pickImportPdfs) {
      if (importing || syncing) {
        showNotice("Please wait for the current import or sync to finish.", "flag", 4000);
        return;
      }
      const summary = await window.healthVault.pickImportPdfs();
      if (summary) await finalizeImport(summary);
      return;
    }
    fileInputRef.current?.click();
  };

  const handleImportFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;
    if (importing || syncing) {
      showNotice("Please wait for the current import or sync to finish.", "flag", 4000);
      return;
    }

    const summary: ImportBatchResult = {
      imported: [],
      duplicates: [],
      errors: [],
      healthImports: [],
    };
    const validFiles: File[] = [];
    const healthDataPaths: Array<{ name: string; path: string }> = [];
    const canDropHealthData = Boolean(
      isEncryptedVault &&
        window.healthVault?.getPathForFile &&
        window.healthVault?.importAppleHealthPath
    );

    for (const f of files) {
      const lower = f.name.toLowerCase();
      if (canDropHealthData && /\.(zip|csv)$/i.test(lower)) {
        const fp = window.healthVault?.getPathForFile?.(f) || "";
        if (fp) {
          healthDataPaths.push({ name: f.name, path: fp });
          continue;
        }
      }
      const allowed = isEncryptedVault
        ? /\.(pdf|docx|txt|md|7z|png|jpe?g|webp|tiff?|bmp)$/i.test(lower)
        : lower.endsWith(".pdf") || f.type === "application/pdf";
      if (!allowed) {
        summary.errors.push({
          filename: f.name,
          status: "error",
          error: isEncryptedVault
            ? "Unsupported file type (allowed: PDF, DOCX, TXT, MD, 7z, PNG, JPG, WebP, TIF, BMP, or Apple Health ZIP/CSV)"
            : "Only PDF files are supported",
        });
      } else {
        validFiles.push(f);
      }
    }

    if (healthDataPaths.length > 0 && window.healthVault?.importAppleHealthPath) {
      setImporting(true);
      try {
        for (let i = 0; i < healthDataPaths.length; i++) {
          const item = healthDataPaths[i];
          showNotice(
            `Importing health data ${i + 1}/${healthDataPaths.length}: ${item.name}...`,
            "teal",
            0
          );
          try {
            const res = await window.healthVault.importAppleHealthPath(item.path);
            summary.healthImports!.push(res);
          } catch (err) {
            summary.errors.push({
              filename: item.name,
              status: "error",
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      } finally {
        if (validFiles.length === 0) setImporting(false);
      }
    }

    if (validFiles.length > 0) {
      setImporting(true);
      try {
        for (let i = 0; i < validFiles.length; i++) {
          const file = validFiles[i];
          showNotice(
            `Importing ${i + 1}/${validFiles.length} file${validFiles.length === 1 ? "" : "s"}...`,
            "teal",
            0
          );
          const res = await importPdfFile(file, "manual", isEncryptedVault);
          if (res.status === "imported") {
            summary.imported.push(res);
          } else if (res.status === "duplicate") {
            summary.duplicates.push(res);
          } else {
            summary.errors.push(res);
          }
        }
      } finally {
        setImporting(false);
      }
    }

    await finalizeImport(summary);
  };

  const handleDroppedItems = async ({
    paths,
    fallbackFiles,
  }: {
    paths: string[];
    fallbackFiles: File[];
  }) => {
    if (paths.length === 0 && fallbackFiles.length === 0) {
      showNotice(
        "Could not read dropped file(s). Try dropping from Windows Explorer or click Import Files.",
        "flag",
        6000
      );
      return;
    }
    if (importing || syncing) {
      showNotice("Please wait for the current import or sync to finish.", "flag", 4000);
      return;
    }

    const summary: ImportBatchResult = {
      imported: [],
      duplicates: [],
      errors: [],
      healthImports: [],
    };

    setImporting(true);
    try {
      if (paths.length > 0 && window.healthVault?.importPaths) {
        showNotice(
          `Importing ${paths.length} dropped item${paths.length === 1 ? "" : "s"}...`,
          "teal",
          0
        );
        const res = await window.healthVault.importPaths(paths);
        summary.imported.push(...(res.imported ?? []));
        summary.duplicates.push(...(res.duplicates ?? []));
        summary.errors.push(...(res.errors ?? []));
        if (res.healthImports) summary.healthImports!.push(...res.healthImports);
      }

      if (fallbackFiles.length > 0) {
        for (let i = 0; i < fallbackFiles.length; i++) {
          const file = fallbackFiles[i];
          const lower = file.name.toLowerCase();
          const allowed = isEncryptedVault
            ? /\.(pdf|docx|txt|md|7z|png|jpe?g|webp|tiff?|bmp)$/i.test(lower)
            : lower.endsWith(".pdf") || file.type === "application/pdf";
          if (!allowed) {
            summary.errors.push({
              filename: file.name,
              status: "error",
              error: isEncryptedVault
                ? "Unsupported file type (allowed: PDF, DOCX, TXT, MD, 7z, PNG, JPG, WebP, TIF, BMP, or Apple Health ZIP/CSV)"
                : "Only PDF files are supported",
            });
            continue;
          }
          showNotice(
            `Importing ${i + 1}/${fallbackFiles.length} dropped file${fallbackFiles.length === 1 ? "" : "s"}...`,
            "teal",
            0
          );
          const res = await importPdfFile(file, "manual", isEncryptedVault);
          if (res.status === "imported") {
            summary.imported.push(res);
          } else if (res.status === "duplicate") {
            summary.duplicates.push(res);
          } else {
            summary.errors.push(res);
          }
        }
      }
    } catch (err) {
      summary.errors.push({
        filename: "drop",
        status: "error",
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setImporting(false);
    }

    await finalizeImport(summary);
  };

  const handleDropEventRef = useRef<(e: DragEvent) => void>(() => {});
  handleDropEventRef.current = (e: DragEvent) => {
    const dt = e.dataTransfer;
    if (!dt) return;
    const rawFiles: File[] = [];
    if (dt.files && dt.files.length > 0) {
      for (let i = 0; i < dt.files.length; i++) {
        rawFiles.push(dt.files[i]);
      }
    } else if (dt.items && dt.items.length > 0) {
      for (let i = 0; i < dt.items.length; i++) {
        const item = dt.items[i];
        if (item.kind === "file") {
          const f = item.getAsFile();
          if (f) rawFiles.push(f);
        }
      }
    }

    const paths: string[] = [];
    const fallbackFiles: File[] = [];
    const useNativePaths = Boolean(window.healthVault?.importPaths && window.healthVault?.getPathForFile);

    for (const f of rawFiles) {
      if (useNativePaths) {
        let resolved = "";
        try {
          resolved = window.healthVault?.getPathForFile?.(f) || "";
        } catch {
          resolved = "";
        }
        if (resolved) {
          paths.push(resolved);
          continue;
        }
      }
      fallbackFiles.push(f);
    }

    void handleDroppedItems({ paths, fallbackFiles });
  };

  useEffect(() => {
    const onMenuSync = () => {
      void handleSync();
    };
    const onMenuImportResult = (e: Event) => {
      const detail = (e as CustomEvent<ImportBatchResult>).detail;
      if (detail) void finalizeImport(detail);
    };
    window.addEventListener("healthvault-sync", onMenuSync);
    window.addEventListener("healthvault-import-result", onMenuImportResult);
    return () => {
      window.removeEventListener("healthvault-sync", onMenuSync);
      window.removeEventListener("healthvault-import-result", onMenuImportResult);
    };
  });

  // Hardened global drag-and-drop overlay (stable listeners; never torn down mid-drop)
  useEffect(() => {
    const hasFiles = (e: DragEvent) =>
      Boolean(e.dataTransfer && Array.from(e.dataTransfer.types).includes("Files"));

    const onDragEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      setDragActive(true);
    };
    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };
    const onDragLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.relatedTarget === null) {
        clearDragOverlay();
        return;
      }
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current <= 0) {
        clearDragOverlay();
      }
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      clearDragOverlay();
      handleDropEventRef.current(e);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") clearDragOverlay();
    };

    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    window.addEventListener("dragend", clearDragOverlay);
    window.addEventListener("blur", clearDragOverlay);
    window.addEventListener("pointerdown", clearDragOverlay);
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("visibilitychange", clearDragOverlay);
    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
      window.removeEventListener("dragend", clearDragOverlay);
      window.removeEventListener("blur", clearDragOverlay);
      window.removeEventListener("pointerdown", clearDragOverlay);
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("visibilitychange", clearDragOverlay);
    };
  }, [clearDragOverlay]);

  const handleGlobalSearch = (e: React.FormEvent) => {
    e.preventDefault();
    setDocQuery(quickSearch);
    setSelectedDocId(null);
    setTab("documents");
  };

  const handleOpenDocument = useCallback((docId: number, page?: number) => {
    setSelectedDocId(docId);
    if (page && Number.isInteger(page) && page >= 1) {
      setTargetPageNav({ docId, page, token: Date.now() });
    } else {
      setTargetPageNav(null);
    }
    setTab("documents");
  }, []);

  const pageTitle = NAV_ITEMS.find((n) => n.id === tab)?.label ?? "Overview";

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-icon">
            <HeartPulse size={20} />
          </div>
          <div className="brand-text">
            <div className="brand-title">HealthVault</div>
            <div className="brand-sub">Personal Health Explorer</div>
          </div>
        </div>

        <nav className="nav-list">
          {NAV_ITEMS.map(({ id, label, Icon }) => (
            <button
              key={id}
              className={`nav-item ${tab === id ? "active" : ""}`}
              onClick={() => setTab(id)}
            >
              <Icon size={17} />
              <span className="nav-label">{label}</span>
            </button>
          ))}
        </nav>

        <div className="sidebar-footer">
          <div className="sidebar-stats">
            <div className="sidebar-stat-row">
              <span>Docs</span>
              <span className="mono" style={{ color: "#fff", fontWeight: 600 }}>
                {overview ? overview.counts.documents.toLocaleString() : "—"}
              </span>
            </div>
            <div className="sidebar-stat-row">
              <span>Vault</span>
              <span className="mono" style={{ color: "#e2e8f0" }}>
                {overview?.dbSizeBytes != null ? formatBytes(overview.dbSizeBytes) : "—"}
              </span>
            </div>
            <div className="sidebar-stat-row">
              <span>Security</span>
              <span
                className="mono"
                style={{
                  color: isEncryptedVault ? "#34d399" : "#fbbf24",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 3,
                }}
              >
                {isEncryptedVault ? <ShieldCheck size={11} /> : null}
                {isEncryptedVault ? "AES-256" : "PLAIN"}
              </span>
            </div>
            <div className="sidebar-stat-row">
              <span>Mode</span>
              <span className="mono" style={{ color: "#34d399", textTransform: "uppercase" }}>
                {overview?.journalMode ?? "RO"}
              </span>
            </div>
          </div>
          <div
            className="sidebar-db-path"
            title={overview ? overview.dbPath : "Connecting..."}
          >
            {overview ? overview.dbPath.split(/[\\/]/).pop() : "Connecting..."}
          </div>
          <button
            type="button"
            className="btn btn-sm"
            style={{
              width: "100%",
              justifyContent: "center",
              marginTop: 8,
              background: "rgba(255,255,255,0.08)",
              borderColor: "rgba(255,255,255,0.14)",
              color: "#e2e8f0",
            }}
            onClick={() => void onLocked()}
            title="Close vault and return to Lock Screen"
          >
            <Lock size={12} />
            {isEncryptedVault ? "Lock Vault" : "Switch / Encrypt"}
          </button>
        </div>
      </aside>

      <div className="main-area">
        <header className="topbar">
          <h1 className="topbar-title">{pageTitle}</h1>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            {syncNotice ? (
              <span className={`badge ${syncNoticeKind === "flag" ? "badge-flag" : "badge-teal"}`}>
                {syncNotice}
              </span>
            ) : null}
            <input
              ref={fileInputRef}
              type="file"
              accept={
                isEncryptedVault
                  ? ".pdf,.docx,.txt,.md,.7z,.png,.jpg,.jpeg,.webp,.tif,.tiff,.bmp"
                  : ".pdf,application/pdf"
              }
              multiple
              style={{ display: "none" }}
              onChange={(e) => {
                if (e.target.files && e.target.files.length > 0) {
                  void handleImportFiles(e.target.files);
                }
                e.target.value = "";
              }}
            />
            <button
              className="btn btn-primary"
              onClick={() => void handleImportButtonClick()}
              disabled={importing || syncing}
              title={
                isEncryptedVault
                  ? "Import PDFs, DOCX, images, or .7z archives directly into the encrypted vault (Ctrl+I)"
                  : "Import medical PDFs into HealthVault inbox/manual and sync (Ctrl+I)"
              }
            >
              <Upload size={14} />
              {importing
                ? "Importing..."
                : isEncryptedVault
                ? "Import Files"
                : "Import PDFs"}
            </button>
            {!isEncryptedVault ? (
              <button
                className="btn"
                onClick={() => void handleSync()}
                disabled={syncing || importing}
                title="Run sync_all.ps1 to import new Dropbox, Apple Health, or Quest files (Ctrl+Shift+S)"
              >
                <RefreshCw size={14} className={syncing ? "spin" : ""} />
                {syncing ? "Syncing..." : "Sync Data"}
              </button>
            ) : null}
            {tab !== "documents" ? (
              <form className="topbar-search" onSubmit={handleGlobalSearch}>
                <Search size={15} color="#64748b" />
                <input
                  placeholder="Search medical PDFs & press Enter..."
                  value={quickSearch}
                  onChange={(e) => setQuickSearch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape" && quickSearch.length > 0) {
                      e.preventDefault();
                      setQuickSearch("");
                    }
                  }}
                />
                {quickSearch.length > 0 ? (
                  <button
                    type="button"
                    className="search-clear-btn search-clear-inline"
                    aria-label="Clear search"
                    title="Clear search (Esc)"
                    onClick={() => setQuickSearch("")}
                  >
                    <X size={14} />
                  </button>
                ) : null}
              </form>
            ) : null}
          </div>
        </header>

        {batchOcrProgress?.active ? (
          <div className="ocr-banner">
            <div className="ocr-banner-row">
              <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                <Loader2 size={14} className="spin" />
                <span style={{ display: "inline-flex", alignItems: "center", gap: 5, fontWeight: 700, whiteSpace: "nowrap" }}>
                  <ScanText size={14} />
                  Local OCR: {batchOcrProgress.processed}/{batchOcrProgress.total} (
                  {batchOcrProgress.total > 0
                    ? Math.round((batchOcrProgress.processed / batchOcrProgress.total) * 100)
                    : 0}
                  %)
                </span>
                <span className="ocr-banner-title">
                  {batchOcrProgress.currentTitle}
                  {batchOcrProgress.currentDetail ? ` · ${batchOcrProgress.currentDetail}` : ""}
                </span>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 10, flexShrink: 0 }}>
                <span className="mono" style={{ fontSize: 11, color: "#92400e" }}>
                  {batchOcrProgress.succeeded} indexed
                  {batchOcrProgress.noText > 0 ? ` · ${batchOcrProgress.noText} no text` : ""}
                  {batchOcrProgress.failed > 0 ? ` · ${batchOcrProgress.failed} failed` : ""}
                </span>
                <button
                  className="btn btn-sm"
                  onClick={handleCancelBatchOcr}
                  disabled={batchOcrProgress.cancelling}
                >
                  <Square size={10} />
                  {batchOcrProgress.cancelling ? "Stopping..." : "Stop"}
                </button>
              </div>
            </div>
            <div className="ocr-progress-track">
              <div
                className="ocr-progress-fill"
                style={{
                  width: `${
                    batchOcrProgress.total > 0
                      ? Math.min(
                          100,
                          Math.round((batchOcrProgress.processed / batchOcrProgress.total) * 100)
                        )
                      : 0
                  }%`,
                }}
              />
            </div>
          </div>
        ) : null}

        {aiExtractProgress?.active ? (
          <div className="ai-progress-banner">
            <div className="ocr-banner-row">
              <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                <Loader2 size={14} className="spin" />
                <span style={{ display: "inline-flex", alignItems: "center", gap: 5, fontWeight: 700, whiteSpace: "nowrap" }}>
                  <Sparkles size={14} />
                  AI Extract: {aiExtractProgress.processed}/{aiExtractProgress.total} ·{" "}
                  {aiExtractProgress.modelLabel} · {aiExtractElapsed}s
                </span>
                <span className="ocr-banner-title" style={{ color: "#115e59" }}>
                  {aiExtractProgress.currentTitle} — Masking PHI &amp; extracting labs/events/summary…
                </span>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 10, flexShrink: 0 }}>
                <span className="mono" style={{ fontSize: 11, color: "#115e59" }}>
                  {aiExtractProgress.succeeded > 0 ? `+${aiExtractProgress.labsAdded} labs · +${aiExtractProgress.eventsAdded} events` : "Working…"}
                </span>
                <button
                  className="btn btn-sm"
                  onClick={handleCancelAiExtract}
                  disabled={aiExtractProgress.cancelling}
                >
                  <Square size={10} />
                  {aiExtractProgress.cancelling ? "Stopping..." : "Stop"}
                </button>
              </div>
            </div>
            <div className="ai-progress-track">
              {aiExtractProgress.processed === 0 ? (
                <div className="ai-progress-indeterminate" />
              ) : (
                <div
                  className="ai-progress-fill"
                  style={{
                    width: `${
                      aiExtractProgress.total > 0
                        ? Math.min(
                            100,
                            Math.round((aiExtractProgress.processed / aiExtractProgress.total) * 100)
                          )
                        : 0
                    }%`,
                  }}
                />
              )}
            </div>
          </div>
        ) : null}

        <main
          ref={mainRef}
          className={`page-content ${tab === "documents" || tab === "ai" || tab === "timeline" ? "page-content-docs" : ""}`}
        >
          {error ? <div className="error-banner">Failed to load HealthVault API: {error}</div> : null}

          {tab === "overview" && overview ? (
            <OverviewPage
              key={refreshKey}
              data={overview}
              onNavigate={setTab}
              onSelectLab={(name) => {
                setSelectedBiomarker(name);
                setTab("labs");
              }}
              onSelectVital={(metric) => {
                setSelectedMetric(metric);
                setTab("vitals");
              }}
              onSelectDoc={(id) => {
                setSelectedDocId(id);
                setTab("documents");
              }}
            />
          ) : null}

          {tab === "labs" ? (
            <LabsPage
              key={refreshKey}
              selectedBiomarker={selectedBiomarker}
              onSelectBiomarker={setSelectedBiomarker}
              onOpenDoc={(id) => {
                setSelectedDocId(id);
                setTab("documents");
              }}
            />
          ) : null}

          {tab === "vitals" ? (
            <VitalsPage
              key={refreshKey}
              selectedMetric={selectedMetric}
              onSelectMetric={setSelectedMetric}
            />
          ) : null}

          {tab === "documents" ? (
            <DocumentsPage
              initialQuery={docQuery}
              onClearInitialQuery={() => setDocQuery("")}
              selectedDocId={selectedDocId}
              onSelectDocId={(id) => {
                setSelectedDocId(id);
                setTargetPageNav((cur) => (cur && cur.docId === id ? cur : null));
              }}
              targetPage={
                targetPageNav && targetPageNav.docId === selectedDocId
                  ? targetPageNav.page
                  : null
              }
              targetPageToken={targetPageNav?.token}
              onImportClick={() => void handleImportButtonClick()}
              importing={importing || syncing}
              isEncryptedVault={isEncryptedVault}
              ocrRunning={Boolean(batchOcrProgress?.active)}
              onOcrAllNeeded={() => void handleOcrAllNeeded()}
              onOcrSingleDoc={(d) => void startBatchOcr([d])}
              needsOcrFilterToken={needsOcrFilterToken}
              refreshKey={refreshKey}
              onVaultChanged={() => reloadOverview()}
            />
          ) : null}

          {tab === "timeline" ? (
            <TimelinePage
              refreshKey={refreshKey}
              ocrRunning={Boolean(batchOcrProgress?.active)}
              onOcrSingleDoc={(d) => void startBatchOcr([d])}
              onVaultChanged={() => reloadOverview()}
              onOpenDoc={(id) => {
                setSelectedDocId(id);
                setTab("documents");
              }}
            />
          ) : null}

          {tab === "prep" ? (
            <DoctorPrepPage
              key={refreshKey}
              onSelectLab={(name) => {
                setSelectedBiomarker(name);
                setTab("labs");
              }}
              onOpenDoc={(id) => {
                setSelectedDocId(id);
                setTab("documents");
              }}
            />
          ) : null}

          {tab === "ai" ? (
            <AiAnalystPage onOpenDocument={handleOpenDocument} />
          ) : null}

          {tab === "settings" ? (
            <SettingsPage
              syncing={syncing}
              ocrRunning={Boolean(batchOcrProgress?.active)}
              autoOcrAfterSync={autoOcrAfterSync}
              autoAiExtractAfterImport={autoAiExtractAfterImport}
              isEncryptedVault={isEncryptedVault}
              secondaryBackupDir={lockStatus.secondaryBackupDir}
              onLockVault={() => void onLocked()}
              onToggleAutoOcr={handleToggleAutoOcr}
              onToggleAutoAiExtract={handleToggleAutoAiExtract}
              onSyncNow={() => void handleSync()}
              onOcrAllNeeded={() => void handleOcrAllNeeded()}
              onViewNeedsOcr={handleViewNeedsOcr}
              refreshKey={refreshKey}
            />
          ) : null}
        </main>
      </div>

      {dragActive ? (
        <div className="drop-overlay" aria-live="polite">
          <div className="drop-overlay-card">
            <Upload size={36} color="#0f766e" />
            <div style={{ fontSize: 18, fontWeight: 700 }}>
              {isEncryptedVault
                ? "Drop files to import into Encrypted HealthVault"
                : "Drop PDFs to import into HealthVault"}
            </div>
            <div style={{ fontSize: 13, color: "#475569" }}>
              {isEncryptedVault ? (
                <>
                  PDFs, scans, images, DOCX, .7z imaging, or Apple Health ZIP/CSV — encrypted
                  directly into your vault, auto-classified, smart-named, and OCR&apos;d
                  automatically.
                </>
              ) : (
                <>
                  Files are saved to <code>inbox/manual</code>, deduplicated by SHA-256, and synced
                  automatically.
                </>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
