import React, { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Search, X } from "lucide-react";
import { getTimeline } from "../api";
import type { TimelineResponse } from "../types";
import { fuzzyMatchFields } from "../utils/fuzzySearch";
import {
  DEFAULT_TIMELINE_INSPECTOR_WIDTH,
  TIMELINE_INSPECTOR_WIDTH_STORAGE_KEY,
  clampInspectorWidth,
  readSavedWidth,
  saveWidth,
} from "../utils/paneResize";
import {
  TIMELINE_GROUPS,
  extractEventYear,
  formatCategoryLabel,
  formatTimelineDay,
  getTimelineGroupDef,
  groupEventsByYear,
  summarizeEcgEvents,
  timelineGroupForCategory,
  type TimelineGroupKey,
} from "../utils/timeline";
import { DocumentInspector } from "./DocumentInspector";

interface Props {
  onOpenDoc?: (id: number) => void;
  ocrRunning?: boolean;
  onOcrSingleDoc?: (doc: { id: number; title: string; fileExt: string }) => void;
  refreshKey?: number;
  onVaultChanged?: () => void;
}

type SubTab = "clinical" | "ecgs" | "meds" | "imm";

const FINDINGS_CLAMP_CHARS = 200;

export const TimelinePage: React.FC<Props> = ({
  ocrRunning = false,
  onOcrSingleDoc,
  refreshKey = 0,
  onVaultChanged,
}) => {
  const [subTab, setSubTab] = useState<SubTab>("clinical");
  const [groupFilter, setGroupFilter] = useState<TimelineGroupKey | "all">("all");
  const [includeEcgs, setIncludeEcgs] = useState(false);
  const [ecgLabelFilter, setEcgLabelFilter] = useState<string>("all");
  const [selectedYear, setSelectedYear] = useState<string>("all");
  const [search, setSearch] = useState("");
  const [data, setData] = useState<TimelineResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [collapsedYears, setCollapsedYears] = useState<Record<string, boolean>>({});
  const [expandedFindings, setExpandedFindings] = useState<Record<number, boolean>>({});
  const [sideDocId, setSideDocId] = useState<number | null>(null);
  const [localRefresh, setLocalRefresh] = useState(0);
  const [inspectorWidth, setInspectorWidth] = useState<number>(() =>
    readSavedWidth(TIMELINE_INSPECTOR_WIDTH_STORAGE_KEY, DEFAULT_TIMELINE_INSPECTOR_WIDTH)
  );

  const hasLoadedRef = useRef(false);
  const splitRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);

  const openSideDoc = (id: number) => {
    setSideDocId(id);
  };

  useEffect(() => {
    let cancelled = false;
    if (!hasLoadedRef.current) setLoading(true);
    getTimeline("", "", 1000)
      .then((res) => {
        if (!cancelled) {
          hasLoadedRef.current = true;
          setData(res);
        }
      })
      .catch(console.error)
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [refreshKey, localRefresh]);

  useEffect(() => {
    const el = splitRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      setInspectorWidth((cur) => clampInspectorWidth(el.clientWidth, cur));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (sideDocId === null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const tag = (document.activeElement?.tagName || "").toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      setSideDocId(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [sideDocId]);

  const handleSplitterPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    draggingRef.current = true;
    const startX = e.clientX;
    const startWidth = inspectorWidth;
    const containerW = splitRef.current?.clientWidth ?? 0;

    const onMove = (ev: PointerEvent) => {
      if (!draggingRef.current) return;
      const next = clampInspectorWidth(containerW, startWidth - (ev.clientX - startX));
      setInspectorWidth(next);
    };
    const onUp = (ev: PointerEvent) => {
      draggingRef.current = false;
      const finalWidth = clampInspectorWidth(containerW, startWidth - (ev.clientX - startX));
      setInspectorWidth(finalWidth);
      saveWidth(TIMELINE_INSPECTOR_WIDTH_STORAGE_KEY, finalWidth);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      document.body.style.cursor = "";
    };

    document.body.style.cursor = "col-resize";
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const handleResetWidth = () => {
    const containerW = splitRef.current?.clientWidth ?? 0;
    const next = clampInspectorWidth(containerW, DEFAULT_TIMELINE_INSPECTOR_WIDTH);
    setInspectorWidth(next);
    saveWidth(TIMELINE_INSPECTOR_WIDTH_STORAGE_KEY, next);
  };

  const allEvents = data?.events ?? [];
  const allEcgs = useMemo(
    () => allEvents.filter((e) => e.category.toLowerCase() === "ecg"),
    [allEvents]
  );
  const clinicalBase = useMemo(
    () =>
      includeEcgs
        ? allEvents
        : allEvents.filter((e) => e.category.toLowerCase() !== "ecg"),
    [allEvents, includeEcgs]
  );

  const ecgSummary = useMemo(() => summarizeEcgEvents(allEcgs), [allEcgs]);

  const groupCounts = useMemo(() => {
    const counts = new Map<TimelineGroupKey, number>();
    for (const ev of clinicalBase) {
      const k = timelineGroupForCategory(ev.category);
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    return counts;
  }, [clinicalBase]);

  const qLower = search.trim().toLowerCase();

  const matchesSearch = (ev: {
    title: string;
    findings: string | null;
    provider: string | null;
    facility: string | null;
    category: string;
  }) => {
    if (!qLower) return true;
    return fuzzyMatchFields(search, [
      ev.title,
      ev.findings,
      ev.provider,
      ev.facility,
      ev.category,
      formatCategoryLabel(ev.category),
    ]);
  };

  // Filtered events BEFORE year selection so the year strip reflects matching years
  const preYearEvents = useMemo(() => {
    if (subTab === "clinical") {
      return clinicalBase.filter((ev) => {
        if (groupFilter !== "all" && timelineGroupForCategory(ev.category) !== groupFilter) {
          return false;
        }
        return matchesSearch(ev);
      });
    }
    if (subTab === "ecgs") {
      return allEcgs.filter((ev) => {
        if (ecgLabelFilter !== "all") {
          const m = /\(([^)]+)\)\s*$/.exec(ev.title || "");
          const label = (m ? m[1] : ev.title || "ECG").trim() || "ECG";
          if (label !== ecgLabelFilter) return false;
        }
        return matchesSearch(ev);
      });
    }
    return [];
  }, [subTab, clinicalBase, allEcgs, groupFilter, ecgLabelFilter, qLower]);

  const yearOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const ev of preYearEvents) {
      const y = extractEventYear(ev.event_date);
      counts.set(y, (counts.get(y) ?? 0) + 1);
    }
    return Array.from(counts.entries())
      .map(([year, count]) => ({ year, count }))
      .sort((a, b) => {
        if (a.year === "Undated") return 1;
        if (b.year === "Undated") return -1;
        return b.year.localeCompare(a.year);
      });
  }, [preYearEvents]);

  // Reset selectedYear if the active tab/filter no longer contains that year
  useEffect(() => {
    if (selectedYear !== "all" && !yearOptions.some((y) => y.year === selectedYear)) {
      setSelectedYear("all");
    }
  }, [selectedYear, yearOptions]);

  const visibleEvents = useMemo(() => {
    if (selectedYear === "all") return preYearEvents;
    return preYearEvents.filter((ev) => extractEventYear(ev.event_date) === selectedYear);
  }, [preYearEvents, selectedYear]);

  const yearGroups = useMemo(() => groupEventsByYear(visibleEvents), [visibleEvents]);

  // Default expand state: only 2 most recent years open when browsing all years without search
  useEffect(() => {
    if (!data) return;
    setCollapsedYears((prev) => {
      if (Object.keys(prev).length > 0) return prev;
      const allYears = Array.from(new Set(allEvents.map((e) => extractEventYear(e.event_date)))).sort(
        (a, b) => {
          if (a === "Undated") return 1;
          if (b === "Undated") return -1;
          return b.localeCompare(a);
        }
      );
      const next: Record<string, boolean> = {};
      allYears.forEach((yr, idx) => {
        next[yr] = idx >= 2;
      });
      return next;
    });
  }, [data, allEvents]);

  const isYearCollapsed = (year: string): boolean => {
    if (selectedYear !== "all" || qLower.length > 0) return false;
    return Boolean(collapsedYears[year]);
  };

  const toggleYear = (year: string) => {
    setCollapsedYears((prev) => ({ ...prev, [year]: !prev[year] }));
  };

  const setAllYearsCollapsed = (collapsed: boolean) => {
    const next: Record<string, boolean> = { ...collapsedYears };
    for (const g of yearGroups) {
      next[g.year] = collapsed;
    }
    setCollapsedYears(next);
  };

  const filteredMeds = useMemo(() => {
    const list = data?.medications ?? [];
    if (!qLower) return list;
    return list.filter((m) =>
      fuzzyMatchFields(search, [m.name, m.dosage, m.status, m.prescriber, m.source_system])
    );
  }, [data, qLower, search]);

  const filteredImms = useMemo(() => {
    const list = data?.immunizations ?? [];
    if (!qLower) return list;
    return list.filter((im) =>
      fuzzyMatchFields(search, [im.vaccine_name, im.admin_date, im.source_system])
    );
  }, [data, qLower, search]);

  const clinicalCount = allEvents.length - allEcgs.length;

  return (
    <div ref={splitRef} className="tl-split-container">
      <div className="tl-list-pane">
      <div className="card" style={{ padding: "12px 14px" }}>
        <div className="section-header" style={{ marginBottom: 10 }}>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            <button
              className={`chip ${subTab === "clinical" ? "active" : ""}`}
              onClick={() => setSubTab("clinical")}
            >
              Clinical Timeline ({clinicalCount})
            </button>
            <button
              className={`chip ${subTab === "ecgs" ? "active" : ""}`}
              onClick={() => setSubTab("ecgs")}
            >
              Apple Watch ECGs ({allEcgs.length})
            </button>
            <button
              className={`chip ${subTab === "meds" ? "active" : ""}`}
              onClick={() => setSubTab("meds")}
            >
              Medications ({data?.medications.length ?? 0})
            </button>
            <button
              className={`chip ${subTab === "imm" ? "active" : ""}`}
              onClick={() => setSubTab("imm")}
            >
              Immunizations ({data?.immunizations.length ?? 0})
            </button>
          </div>

          <div className="search-input-wrap" style={{ width: 270 }}>
            <Search size={14} className="search-input-icon" />
            <input
              className="input search-input-field"
              placeholder={
                subTab === "meds"
                  ? "Filter medications..."
                  : subTab === "imm"
                  ? "Filter vaccines..."
                  : "Search events, providers..."
              }
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && search.length > 0) {
                  e.preventDefault();
                  e.stopPropagation();
                  setSearch("");
                }
              }}
            />
            {search.length > 0 ? (
              <button
                type="button"
                className="search-clear-btn"
                aria-label="Clear search"
                title="Clear search (Esc)"
                onClick={() => setSearch("")}
              >
                <X size={14} />
              </button>
            ) : null}
          </div>
        </div>

        {subTab === "clinical" ? (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
              flexWrap: "wrap",
              marginBottom: 8,
            }}
          >
            <div className="chip-row" style={{ marginBottom: 0 }}>
              <button
                className={`chip ${groupFilter === "all" ? "active" : ""}`}
                onClick={() => setGroupFilter("all")}
              >
                All ({clinicalBase.length})
              </button>
              {TIMELINE_GROUPS.map((g) => {
                const count = groupCounts.get(g.key) ?? 0;
                if (count === 0) return null;
                return (
                  <button
                    key={g.key}
                    className={`chip ${groupFilter === g.key ? "active" : ""}`}
                    onClick={() => setGroupFilter(g.key)}
                  >
                    <span
                      className="tl-dot-inline"
                      style={{ background: groupFilter === g.key ? "#fff" : g.color }}
                    />
                    {g.label} ({count})
                  </button>
                );
              })}
            </div>
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                fontSize: 12,
                color: "#475569",
                cursor: "pointer",
                whiteSpace: "nowrap",
              }}
            >
              <input
                type="checkbox"
                checked={includeEcgs}
                onChange={(e) => setIncludeEcgs(e.target.checked)}
              />
              Include Apple Watch ECGs
            </label>
          </div>
        ) : null}

        {subTab === "ecgs" && ecgSummary.length > 0 ? (
          <div className="chip-row" style={{ marginBottom: 8 }}>
            <button
              className={`chip ${ecgLabelFilter === "all" ? "active" : ""}`}
              onClick={() => setEcgLabelFilter("all")}
            >
              All Rhythms ({allEcgs.length})
            </button>
            {ecgSummary.map((s) => (
              <button
                key={s.label}
                className={`chip ${ecgLabelFilter === s.label ? "active" : ""}`}
                onClick={() => setEcgLabelFilter(s.label)}
              >
                {s.label} ({s.count})
              </button>
            ))}
          </div>
        ) : null}

        {(subTab === "clinical" || subTab === "ecgs") && yearOptions.length > 0 ? (
          <div className="tl-year-bar">
            <div className="chip-row" style={{ marginBottom: 0, flex: 1 }}>
              <button
                className={`chip ${selectedYear === "all" ? "active" : ""}`}
                onClick={() => setSelectedYear("all")}
              >
                All Years
              </button>
              {yearOptions.map((y) => (
                <button
                  key={y.year}
                  className={`chip ${selectedYear === y.year ? "active" : ""}`}
                  onClick={() => setSelectedYear(y.year)}
                >
                  {y.year} ({y.count})
                </button>
              ))}
            </div>

            {selectedYear === "all" && qLower.length === 0 && yearGroups.length > 1 ? (
              <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                <button className="btn btn-sm" onClick={() => setAllYearsCollapsed(false)}>
                  Expand All
                </button>
                <button className="btn btn-sm" onClick={() => setAllYearsCollapsed(true)}>
                  Collapse All
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {subTab === "clinical" || subTab === "ecgs" ? (
        loading && !data ? (
          <div className="card empty-state">Loading timeline...</div>
        ) : yearGroups.length === 0 ? (
          <div className="card empty-state">
            No events match the current filter.
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {yearGroups.map((group) => {
              const collapsed = isYearCollapsed(group.year);
              return (
                <div key={group.year} className="tl-year-card">
                  <button
                    type="button"
                    className="tl-year-header"
                    onClick={() => toggleYear(group.year)}
                    aria-expanded={!collapsed}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      {collapsed ? (
                        <ChevronRight size={16} color="#64748b" />
                      ) : (
                        <ChevronDown size={16} color="#0f766e" />
                      )}
                      <span className="tl-year-label mono">{group.year}</span>
                      <span className="badge">
                        {group.items.length} {group.items.length === 1 ? "event" : "events"}
                      </span>
                    </div>
                    <div className="tl-year-summary">
                      {group.categorySummary.map((s) => `${s.count} ${s.label}`).join(" · ")}
                    </div>
                  </button>

                  {!collapsed ? (
                    <div className="tl-list">
                      {group.items.map((e) => {
                        const grpDef = getTimelineGroupDef(timelineGroupForCategory(e.category));
                        const dotColor = e.category.toLowerCase() === "ecg" ? "#0f766e" : grpDef.color;
                        const findingsText = (e.findings ?? "").trim();
                        const isLong = findingsText.length > FINDINGS_CLAMP_CHARS;
                        const isExpanded = Boolean(expandedFindings[e.id]);
                        const displayedFindings =
                          isLong && !isExpanded
                            ? `${findingsText.slice(0, FINDINGS_CLAMP_CHARS).trimEnd()}…`
                            : findingsText;

                        const hasDoc = e.document_id != null;
                        const isActiveDoc = hasDoc && sideDocId !== null && e.document_id === sideDocId;
                        return (
                          <div
                            key={e.id}
                            className={`tl-row ${hasDoc ? "tl-row-clickable" : ""} ${isActiveDoc ? "tl-row-active" : ""}`}
                            role={hasDoc ? "button" : undefined}
                            tabIndex={hasDoc ? 0 : undefined}
                            title={hasDoc ? "Click to open document in side panel" : undefined}
                            onClick={
                              hasDoc
                                ? () => {
                                    if (window.getSelection()?.toString()) return;
                                    openSideDoc(e.document_id!);
                                  }
                                : undefined
                            }
                            onKeyDown={
                              hasDoc
                                ? (ev) => {
                                    if (ev.target !== ev.currentTarget) return;
                                    if (ev.key === "Enter" || ev.key === " ") {
                                      ev.preventDefault();
                                      openSideDoc(e.document_id!);
                                    }
                                  }
                                : undefined
                            }
                          >
                            <div className="tl-date mono">{formatTimelineDay(e.event_date)}</div>
                            <div className="tl-rail-col">
                              <span className="tl-dot" style={{ background: dotColor }} />
                            </div>
                            <div className="tl-main">
                              <div className="tl-title-row">
                                <span className="tl-title">{e.title}</span>
                                <span
                                  className={`badge ${e.category.toLowerCase() === "ecg" ? "badge-teal" : ""}`}
                                >
                                  {formatCategoryLabel(e.category)}
                                </span>
                              </div>
                              {e.provider || e.facility ? (
                                <div className="tl-meta">
                                  {[e.provider, e.facility]
                                    .filter((v, i, arr) => Boolean(v) && arr.indexOf(v) === i)
                                    .join(" · ")}
                                </div>
                              ) : null}
                              {findingsText ? (
                                <div className="tl-findings">
                                  {displayedFindings}
                                  {isLong ? (
                                    <button
                                      type="button"
                                      className="tl-more-btn"
                                      onClick={(ev) => {
                                        ev.stopPropagation();
                                        setExpandedFindings((prev) => ({
                                          ...prev,
                                          [e.id]: !prev[e.id],
                                        }));
                                      }}
                                    >
                                      {isExpanded ? "Show less" : "Show more"}
                                    </button>
                                  ) : null}
                                </div>
                              ) : null}
                            </div>
                            <div className="tl-action">
                              {e.document_id ? (
                                <button
                                  className={`btn btn-sm ${isActiveDoc ? "btn-primary" : ""}`}
                                  onClick={(ev) => {
                                    ev.stopPropagation();
                                    openSideDoc(e.document_id!);
                                  }}
                                >
                                  {isActiveDoc ? "Viewing" : "View Doc"}
                                </button>
                              ) : (
                                <span style={{ fontSize: 11, color: "#64748b", whiteSpace: "nowrap" }}>
                                  Apple / FHIR
                                </span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )
      ) : null}

      {subTab === "meds" ? (
        <div className="card">
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Medication</th>
                  <th>Dosage</th>
                  <th>Status</th>
                  <th>Source</th>
                </tr>
              </thead>
              <tbody>
                {filteredMeds.map((m) => {
                  const isActiveMedDoc =
                    m.document_id != null && sideDocId !== null && m.document_id === sideDocId;
                  return (
                  <tr
                    key={m.id}
                    className={[
                      m.document_id != null ? "clickable" : "",
                      isActiveMedDoc ? "tl-row-active" : "",
                    ]
                      .filter(Boolean)
                      .join(" ") || undefined}
                    title={m.document_id != null ? "Click to open document in side panel" : undefined}
                    onClick={
                      m.document_id != null
                        ? () => {
                            if (window.getSelection()?.toString()) return;
                            openSideDoc(m.document_id!);
                          }
                        : undefined
                    }
                  >
                    <td className="mono" style={{ whiteSpace: "nowrap" }}>
                      {m.start_date ?? "—"}
                    </td>
                    <td style={{ fontWeight: 600 }}>{m.name}</td>
                    <td>{m.dosage ?? "—"}</td>
                    <td>{m.status ? <span className="badge">{m.status}</span> : "—"}</td>
                    <td>
                      {m.document_id ? (
                        <button
                          className={`btn btn-sm ${isActiveMedDoc ? "btn-primary" : ""}`}
                          onClick={(ev) => {
                            ev.stopPropagation();
                            openSideDoc(m.document_id!);
                          }}
                        >
                          {isActiveMedDoc ? "Viewing" : "View Doc"}
                        </button>
                      ) : (
                        <span className="badge badge-fhir">{m.source_system}</span>
                      )}
                    </td>
                  </tr>
                  );
                })}
                {filteredMeds.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="empty-state">
                      No matching medications.
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {subTab === "imm" ? (
        <div className="card">
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Vaccine</th>
                  <th>Source</th>
                </tr>
              </thead>
              <tbody>
                {filteredImms.map((im) => (
                  <tr key={im.id}>
                    <td className="mono">{im.admin_date ?? "—"}</td>
                    <td style={{ fontWeight: 600 }}>{im.vaccine_name}</td>
                    <td>
                      <span className="badge badge-fhir">{im.source_system}</span>
                    </td>
                  </tr>
                ))}
                {filteredImms.length === 0 ? (
                  <tr>
                    <td colSpan={3} className="empty-state">
                      No matching immunizations.
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}
      </div>

      {sideDocId !== null ? (
        <>
          <div
            className="pane-splitter"
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize document side panel"
            title="Drag to resize (double-click to reset)"
            onPointerDown={handleSplitterPointerDown}
            onDoubleClick={handleResetWidth}
          />
          <div className="card tl-inspector-pane" style={{ width: inspectorWidth }}>
            <DocumentInspector
              docId={sideDocId}
              ocrRunning={ocrRunning}
              refreshToken={refreshKey + localRefresh}
              onRunOcrDoc={onOcrSingleDoc}
              onClose={() => setSideDocId(null)}
              onUpdated={() => {
                setLocalRefresh((k) => k + 1);
                onVaultChanged?.();
              }}
            />
          </div>
        </>
      ) : null}
    </div>
  );
};
