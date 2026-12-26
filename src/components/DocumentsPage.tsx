import React, { useCallback, useEffect, useRef, useState } from "react";
import { ScanText, Search, Upload, X } from "lucide-react";
import { getDocuments } from "../api";
import type { DocumentListItem } from "../types";
import { parseHighlightParts } from "../utils/fuzzySearch";
import {
  DEFAULT_LIST_WIDTH,
  DOCS_LIST_WIDTH_STORAGE_KEY,
  clampListWidth,
  readSavedWidth,
  saveWidth,
} from "../utils/paneResize";
import { DocumentInspector } from "./DocumentInspector";

const CATEGORIES = ["all", "clinical", "admin", "prep", "imaging"];

interface Props {
  initialQuery: string;
  onClearInitialQuery?: () => void;
  selectedDocId: number | null;
  onSelectDocId: (id: number | null) => void;
  targetPage?: number | null;
  targetPageToken?: number;
  onImportClick?: () => void;
  importing?: boolean;
  isEncryptedVault?: boolean;
  ocrRunning?: boolean;
  onOcrAllNeeded?: () => void;
  onOcrSingleDoc?: (doc: { id: number; title: string; fileExt: string }) => void;
  needsOcrFilterToken?: number;
  refreshKey?: number;
  onVaultChanged?: () => void;
}

export const DocumentsPage: React.FC<Props> = ({
  initialQuery,
  onClearInitialQuery,
  selectedDocId,
  onSelectDocId,
  targetPage,
  targetPageToken,
  onImportClick,
  importing = false,
  isEncryptedVault = false,
  ocrRunning = false,
  onOcrAllNeeded,
  onOcrSingleDoc,
  needsOcrFilterToken = 0,
  refreshKey = 0,
  onVaultChanged,
}) => {
  const [query, setQuery] = useState(initialQuery);
  const [category, setCategory] = useState("all");
  const [docType, setDocType] = useState("");
  const [needsOcrOnly, setNeedsOcrOnly] = useState(false);
  const [docs, setDocs] = useState<DocumentListItem[]>([]);
  const [docTypes, setDocTypes] = useState<Array<{ doc_type: string; count: number }>>([]);
  const [needsOcrCount, setNeedsOcrCount] = useState(0);
  const [localRefresh, setLocalRefresh] = useState(0);

  const splitRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const requestSeqRef = useRef(0);
  const [listWidth, setListWidth] = useState<number>(() =>
    readSavedWidth(DOCS_LIST_WIDTH_STORAGE_KEY, DEFAULT_LIST_WIDTH)
  );
  const draggingRef = useRef(false);

  const clearSearch = useCallback(() => {
    setQuery("");
    onClearInitialQuery?.();
    searchInputRef.current?.focus();
  }, [onClearInitialQuery]);

  const clearSearchAndFilters = useCallback(() => {
    setQuery("");
    setCategory("all");
    setDocType("");
    setNeedsOcrOnly(false);
    onClearInitialQuery?.();
    searchInputRef.current?.focus();
  }, [onClearInitialQuery]);

  useEffect(() => {
    setQuery(initialQuery);
  }, [initialQuery]);

  useEffect(() => {
    if (needsOcrFilterToken > 0) {
      setNeedsOcrOnly(true);
      setCategory("all");
      setDocType("");
    }
  }, [needsOcrFilterToken]);

  const loadDocs = useCallback(() => {
    const seq = ++requestSeqRef.current;
    getDocuments(query, category, docType, 250, needsOcrOnly)
      .then((res) => {
        if (seq !== requestSeqRef.current) return;
        setDocs(res.rows);
        setDocTypes(res.docTypes);
        setNeedsOcrCount(res.needsOcrCount ?? 0);
        if (res.rows.length > 0 && selectedDocId === null) {
          onSelectDocId(res.rows[0].id);
        }
      })
      .catch(console.error);
  }, [query, category, docType, needsOcrOnly]);

  useEffect(() => {
    const timer = setTimeout(loadDocs, 80);
    return () => clearTimeout(timer);
  }, [loadDocs, refreshKey, localRefresh]);

  // Clamp list width on container resize
  useEffect(() => {
    const el = splitRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      setListWidth((cur) => clampListWidth(el.clientWidth, cur));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const handleSplitterPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    draggingRef.current = true;
    const startX = e.clientX;
    const startWidth = listWidth;
    const containerW = splitRef.current?.clientWidth ?? 0;

    const onMove = (ev: PointerEvent) => {
      if (!draggingRef.current) return;
      const next = clampListWidth(containerW, startWidth + (ev.clientX - startX));
      setListWidth(next);
    };
    const onUp = (ev: PointerEvent) => {
      draggingRef.current = false;
      const finalWidth = clampListWidth(containerW, startWidth + (ev.clientX - startX));
      setListWidth(finalWidth);
      saveWidth(DOCS_LIST_WIDTH_STORAGE_KEY, finalWidth);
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
    const next = clampListWidth(containerW, DEFAULT_LIST_WIDTH);
    setListWidth(next);
    saveWidth(DOCS_LIST_WIDTH_STORAGE_KEY, next);
  };

  return (
    <div className="docs-page">
      <div className="card" style={{ marginBottom: 12, padding: "12px 14px" }}>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
          <div className="search-input-wrap" style={{ flex: "1 1 260px" }}>
            <Search size={14} className="search-input-icon" />
            <input
              ref={searchInputRef}
              className="input search-input-field"
              placeholder="Incremental fuzzy search across all documents (e.g., pylori, cholestrol, MRI)..."
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && query.length > 0) {
                  e.preventDefault();
                  clearSearch();
                }
              }}
            />
            {query.length > 0 ? (
              <button
                type="button"
                className="search-clear-btn"
                aria-label="Clear search"
                title="Clear search (Esc)"
                onClick={clearSearch}
              >
                <X size={14} />
              </button>
            ) : null}
          </div>
          <select
            className="select"
            value={docType}
            onChange={(e) => setDocType(e.target.value)}
          >
            <option value="">All Types</option>
            {docTypes.map((dt) => (
              <option key={dt.doc_type} value={dt.doc_type}>
                {dt.doc_type} ({dt.count})
              </option>
            ))}
          </select>
          {onOcrAllNeeded && needsOcrCount > 0 ? (
            <button
              className="btn"
              onClick={onOcrAllNeeded}
              disabled={ocrRunning}
              title="Run local Tesseract OCR on all documents flagged as needing OCR"
            >
              <ScanText size={14} />
              OCR Needed ({needsOcrCount})
            </button>
          ) : null}
        </div>

        <div
          className="chip-row"
          style={{
            marginTop: 10,
            marginBottom: 0,
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
            {CATEGORIES.map((c) => (
              <button
                key={c}
                className={`chip ${category === c && !needsOcrOnly ? "active" : ""}`}
                onClick={() => {
                  setNeedsOcrOnly(false);
                  setCategory(c);
                }}
              >
                {c === "all" ? "All Categories" : c}
              </button>
            ))}
            <button
              className={`chip ${needsOcrOnly ? "active" : ""}`}
              onClick={() => setNeedsOcrOnly((v) => !v)}
              title="Show only documents flagged for OCR"
            >
              Needs OCR ({needsOcrCount})
            </button>
          </div>
          {onImportClick ? (
            <button
              type="button"
              className="docs-drop-hint"
              onClick={onImportClick}
              disabled={importing}
              title={
                isEncryptedVault
                  ? "PDF, scans, images, DOCX, .7z imaging, or Apple Health ZIP/CSV — auto-classified, smart-named & OCR'd into encrypted vault"
                  : "PDFs saved to inbox/manual, deduplicated & synced"
              }
            >
              <Upload size={12} />
              Tip: drag &amp; drop files anywhere to import
            </button>
          ) : null}
        </div>
      </div>

      <div ref={splitRef} className="docs-split-container">
        <div className="card docs-list-pane" style={{ width: listWidth }}>
          <div
            style={{
              fontSize: 12,
              fontWeight: 600,
              color: "#64748b",
              marginBottom: 8,
              display: "flex",
              justifyContent: "space-between",
            }}
          >
            <span>{docs.length} matching documents</span>
            {needsOcrOnly ? <span className="badge badge-ocr">OCR filter</span> : null}
          </div>
          <div className="docs-list-scroll">
            {docs.map((d) => (
              <button
                key={d.id}
                className={`list-item ${selectedDocId === d.id ? "active" : ""}`}
                onClick={() => onSelectDocId(d.id)}
              >
                <div style={{ display: "flex", justifyContent: "space-between", width: "100%", gap: 6 }}>
                  <span className="mono" style={{ fontSize: 11, color: "#0f766e", fontWeight: 700 }}>
                    {d.doc_date ?? "No date"}
                  </span>
                  <div style={{ display: "flex", gap: 4 }}>
                    {d.needs_vision_ocr === 1 ? (
                      <span className="badge badge-ocr">OCR</span>
                    ) : null}
                    <span className="badge">{d.doc_type}</span>
                  </div>
                </div>
                <div style={{ fontWeight: 600, fontSize: 13 }}>{d.title || d.filename}</div>
                <div style={{ fontSize: 11, color: "#64748b" }}>
                  {d.provider || d.facility || d.category} · {d.page_count} pg
                </div>
                {query && d.match_snippet ? (
                  <div style={{ fontSize: 11, color: "#334155", marginTop: 2 }}>
                    {parseHighlightParts(d.match_snippet).map((part, i) =>
                      part.highlight ? (
                        <mark key={i} className="search-highlight">
                          {part.text}
                        </mark>
                      ) : (
                        <React.Fragment key={i}>{part.text}</React.Fragment>
                      )
                    )}
                  </div>
                ) : null}
              </button>
            ))}
            {docs.length === 0 ? (
              <div className="empty-state">
                <div>No matching documents</div>
                {query || category !== "all" || docType || needsOcrOnly ? (
                  <button
                    type="button"
                    className="btn btn-sm"
                    style={{ marginTop: 10 }}
                    onClick={clearSearchAndFilters}
                  >
                    Clear search &amp; filters
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>

        <div
          className="pane-splitter"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize document list pane"
          title="Drag to resize (double-click to reset)"
          onPointerDown={handleSplitterPointerDown}
          onDoubleClick={handleResetWidth}
        />

        <div className="card docs-inspector-pane">
          <DocumentInspector
            docId={selectedDocId}
            initialPage={targetPage}
            initialPageToken={targetPageToken}
            ocrRunning={ocrRunning}
            refreshToken={refreshKey + localRefresh}
            onRunOcrDoc={onOcrSingleDoc}
            onUpdated={() => {
              setLocalRefresh((k) => k + 1);
              onVaultChanged?.();
            }}
          />
        </div>
      </div>
    </div>
  );
};
