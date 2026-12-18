import React, { useEffect, useState } from "react";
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
} from "lucide-react";
import { getOverview, getSyncStatus, triggerSync } from "./api";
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
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  const reloadOverview = () => {
    getOverview()
      .then(setOverview)
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  };

  useEffect(() => {
    reloadOverview();
  }, [refreshKey]);

  const handleSync = async () => {
    if (syncing) return;
    setSyncing(true);
    setSyncNotice("Syncing new data...");
    try {
      await triggerSync();
      while (true) {
        await new Promise((r) => setTimeout(r, 1200));
        const st = await getSyncStatus();
        if (!st.running) {
          if (st.lastExitCode === 0) {
            setSyncNotice("Synced!");
            setRefreshKey((k) => k + 1);
          } else {
            setSyncNotice(`Sync failed (exit ${st.lastExitCode})`);
          }
          break;
        }
      }
    } catch (err) {
      setSyncNotice(err instanceof Error ? err.message : "Sync failed");
    } finally {
      setSyncing(false);
      setTimeout(() => setSyncNotice(null), 5000);
    }
  };

  useEffect(() => {
    const onMenuSync = () => {
      void handleSync();
    };
    window.addEventListener("healthvault-sync", onMenuSync);
    return () => window.removeEventListener("healthvault-sync", onMenuSync);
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
            {syncNotice ? <span className="badge badge-teal">{syncNotice}</span> : null}
            <button
              className="btn"
              onClick={handleSync}
              disabled={syncing}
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
    </div>
  );
}
