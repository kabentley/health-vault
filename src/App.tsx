import React, { useEffect, useRef, useState } from "react";
import {
  Activity,
  CalendarClock,
  ClipboardList,
  FileText,
  FlaskConical,
  HeartPulse,
  LayoutDashboard,
  RefreshCw,
  Search,
  Upload,
} from "lucide-react";
import { getOverview, getSyncStatus, importPdfFile, triggerSync, type ImportBatchResult } from "./api";
import { DoctorPrepPage } from "./components/DoctorPrepPage";
import { DocumentsPage } from "./components/DocumentsPage";
import { LabsPage } from "./components/LabsPage";
import { OverviewPage } from "./components/OverviewPage";
import { TimelinePage } from "./components/TimelinePage";
import { VitalsPage } from "./components/VitalsPage";
import type { OverviewResponse, TabId } from "./types";

const NAV_ITEMS: Array<{ id: TabId; label: string; Icon: React.ComponentType<{ size?: number }> }> = [
  { id: "overview", label: "Overview", Icon: LayoutDashboard },
  { id: "labs", label: "Lab Trends", Icon: FlaskConical },
  { id: "vitals", label: "Vitals & Activity", Icon: Activity },
  { id: "documents", label: "Documents", Icon: FileText },
  { id: "timeline", label: "Timeline & ECGs", Icon: CalendarClock },
  { id: "prep", label: "Doctor Prep", Icon: ClipboardList },
];

export default function App() {
  const [tab, setTab] = useState<TabId>("overview");
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [selectedBiomarker, setSelectedBiomarker] = useState("LDL Cholesterol");
  const [selectedMetric, setSelectedMetric] = useState("BloodPressure");
  const [selectedDocId, setSelectedDocId] = useState<number | null>(null);
  const [docQuery, setDocQuery] = useState("");
  const [quickSearch, setQuickSearch] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [syncNoticeKind, setSyncNoticeKind] = useState<"teal" | "flag">("teal");
  const [refreshKey, setRefreshKey] = useState(0);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showNotice = (msg: string, kind: "teal" | "flag" = "teal", durationMs = 5000) => {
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
  };

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    };
  }, []);

  const reloadOverview = () => {
    getOverview()
      .then(setOverview)
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  };

  useEffect(() => {
    reloadOverview();
  }, [refreshKey]);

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
          showNotice(`Importing ${i + 1}/${pdfFiles.length} PDF${pdfFiles.length === 1 ? "" : "s"}...`, "teal", 0);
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
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) {
        setDragActive(false);
      }
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepthRef.current = 0;
      setDragActive(false);
      if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
        void handleImportFiles(e.dataTransfer.files);
      }
    };

    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  });

  const handleGlobalSearch = (e: React.FormEvent) => {
    e.preventDefault();
    setDocQuery(quickSearch);
    setSelectedDocId(null);
    setTab("documents");
  };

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
          <div>Read-only SQLite mode</div>
          <div style={{ marginTop: 4, color: "#64748b" }}>
            {overview ? overview.dbPath : "Connecting..."}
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
              onClick={() => fileInputRef.current?.click()}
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

        <main className="page-content" key={refreshKey}>
          {error ? <div className="error-banner">Failed to load HealthVault API: {error}</div> : null}

          {tab === "overview" && overview ? (
            <OverviewPage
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
              selectedBiomarker={selectedBiomarker}
              onSelectBiomarker={setSelectedBiomarker}
              onOpenDoc={(id) => {
                setSelectedDocId(id);
                setTab("documents");
              }}
            />
          ) : null}

          {tab === "vitals" ? (
            <VitalsPage selectedMetric={selectedMetric} onSelectMetric={setSelectedMetric} />
          ) : null}

          {tab === "documents" ? (
            <DocumentsPage
              initialQuery={docQuery}
              selectedDocId={selectedDocId}
              onSelectDocId={setSelectedDocId}
              onImportClick={() => fileInputRef.current?.click()}
              importing={importing || syncing}
            />
          ) : null}

          {tab === "timeline" ? (
            <TimelinePage
              onOpenDoc={(id) => {
                setSelectedDocId(id);
                setTab("documents");
              }}
            />
          ) : null}

          {tab === "prep" ? (
            <DoctorPrepPage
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
        </main>
      </div>

      {dragActive ? (
        <div className="drop-overlay" aria-live="polite">
          <div className="drop-overlay-card">
            <Upload size={36} color="#0f766e" />
            <div style={{ fontSize: 18, fontWeight: 700 }}>Drop PDFs to import into HealthVault</div>
            <div style={{ fontSize: 13, color: "#475569" }}>
              Files are saved to <code>inbox/manual</code>, deduplicated by SHA-256, and synced automatically.
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
