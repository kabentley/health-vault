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
  Loader2,
  RefreshCw,
  ScanText,
  Search,
  Settings,
  Square,
  Upload,
} from "lucide-react";
import {
  getDocuments,
  getOverview,
  getSyncStatus,
  importPdfFile,
  triggerSync,
  type ImportBatchResult,
} from "./api";
import { AiAnalystPage } from "./components/AiAnalystPage";
import { DoctorPrepPage } from "./components/DoctorPrepPage";
import { DocumentInspector } from "./components/DocumentInspector";
import { DocumentsPage } from "./components/DocumentsPage";
import { LabsPage } from "./components/LabsPage";
import { OverviewPage } from "./components/OverviewPage";
import { SettingsPage } from "./components/SettingsPage";
import { TimelinePage } from "./components/TimelinePage";
import { VitalsPage } from "./components/VitalsPage";
import type { OverviewResponse, TabId } from "./types";
import {
  formatBatchOcrSummary,
  isOcrSupportedExt,
  runBatchOcr,
  type BatchOcrDocInput,
  type BatchOcrProgress,
} from "./utils/batchOcr";
import { formatBytes } from "./utils/format";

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
    <div style={{ display: "flex", flexDirection: "column", height: "100vh", overflow: "hidden" }}>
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

  return <MainApp />;
}

function MainApp() {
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

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const batchOcrAbortRef = useRef<AbortController | null>(null);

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
  }, [tab, clearDragOverlay]);

  const reloadOverview = useCallback(() => {
    getOverview()
      .then(setOverview)
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, []);

  useEffect(() => {
    reloadOverview();
  }, [refreshKey, reloadOverview]);

  const handleSync = async (options?: { startingNotice?: string; doneNotice?: string }) => {
    if (syncing) return;
    setSyncing(true);
    showNotice(options?.startingNotice || "Syncing new data...", "teal", 0);
    try {
      await triggerSync();
      while (true) {
        await new Promise((r) => setTimeout(r, 1200));
        const st = await getSyncStatus();
        if (!st.running) {
          if (st.lastExitCode === 0) {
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
      setSyncing(false);
    }
  };

  const startBatchOcr = useCallback(
    async (docs: BatchOcrDocInput[], confirmMessage?: string) => {
      if (batchOcrAbortRef.current) {
        showNotice("Batch OCR is already running.", "flag", 4000);
        return;
      }
      if (syncing) {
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
    [showNotice, syncing]
  );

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

  const finalizeImport = async (summary: ImportBatchResult) => {
    const impCount = summary.imported.length;
    const dupCount = summary.duplicates.length;
    const errCount = summary.errors.length;

    if (impCount > 0) {
      const parts = [`Imported ${impCount} PDF${impCount === 1 ? "" : "s"}`];
      if (dupCount > 0) parts.push(`skipped ${dupCount} duplicate${dupCount === 1 ? "" : "s"}`);
      if (errCount > 0) parts.push(`${errCount} failed`);
      const label = parts.join(", ");
      setTab("documents");
      setSelectedDocId(null);
      await handleSync({
        startingNotice: `${label} — syncing...`,
        doneNotice: `${label} & synced!`,
      });
    } else if (dupCount > 0) {
      const parts = [
        `Skipped ${dupCount} duplicate PDF${dupCount === 1 ? "" : "s"} already in vault`,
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

    const summary: ImportBatchResult = { imported: [], duplicates: [], errors: [] };
    const pdfFiles: File[] = [];
    for (const f of files) {
      const isPdf = f.name.toLowerCase().endsWith(".pdf") || f.type === "application/pdf";
      if (!isPdf) {
        summary.errors.push({
          filename: f.name,
          status: "error",
          error: "Only PDF files are supported",
        });
      } else {
        pdfFiles.push(f);
      }
    }

    if (pdfFiles.length > 0) {
      setImporting(true);
      try {
        for (let i = 0; i < pdfFiles.length; i++) {
          const file = pdfFiles[i];
          showNotice(
            `Importing ${i + 1}/${pdfFiles.length} PDF${pdfFiles.length === 1 ? "" : "s"}...`,
            "teal",
            0
          );
          const res = await importPdfFile(file, "manual");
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

  // Hardened global drag-and-drop overlay (never stays stuck on cancel/blur/Escape)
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
      clearDragOverlay();
      if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
        void handleImportFiles(e.dataTransfer.files);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") clearDragOverlay();
    };

    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    window.addEventListener("drop", clearDragOverlay, true);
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
      window.removeEventListener("drop", clearDragOverlay, true);
      window.removeEventListener("dragend", clearDragOverlay);
      window.removeEventListener("blur", clearDragOverlay);
      window.removeEventListener("pointerdown", clearDragOverlay);
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("visibilitychange", clearDragOverlay);
    };
  });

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
    <div className={`app-shell ${tab === "documents" || tab === "ai" ? "app-shell-fixed" : ""}`}>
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
              accept=".pdf,application/pdf"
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
              title="Import medical PDFs into HealthVault inbox/manual and sync (Ctrl+I)"
            >
              <Upload size={14} />
              {importing ? "Importing..." : "Import PDFs"}
            </button>
            <button
              className="btn"
              onClick={() => void handleSync()}
              disabled={syncing || importing}
              title="Run sync_all.ps1 to import new Dropbox, Apple Health, or Quest files (Ctrl+Shift+S)"
            >
              <RefreshCw size={14} className={syncing ? "spin" : ""} />
              {syncing ? "Syncing..." : "Sync Data"}
            </button>
            <form className="topbar-search" onSubmit={handleGlobalSearch}>
              <Search size={15} color="#64748b" />
              <input
                placeholder="Search medical PDFs & press Enter..."
                value={quickSearch}
                onChange={(e) => setQuickSearch(e.target.value)}
              />
            </form>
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

        <main
          className={`page-content ${tab === "documents" || tab === "ai" ? "page-content-docs" : ""}`}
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
              key={refreshKey}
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
              Drop PDFs to import into HealthVault
            </div>
            <div style={{ fontSize: 13, color: "#475569" }}>
              Files are saved to <code>inbox/manual</code>, deduplicated by SHA-256, and synced
              automatically.
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
