import React, { useEffect, useState } from "react";
import {
  Download,
  ExternalLink,
  FileText,
  FolderOpen,
  Loader2,
  Maximize2,
  Save,
  ScanText,
  Sparkles,
  X,
} from "lucide-react";
import { extractDocumentWithAi, getDocumentDetail, updateDocumentMetadata } from "../api";
import type { DocumentDetailResponse, DocumentMetadataPatch } from "../types";
import { isOcrSupportedExt } from "../utils/batchOcr";
import { ArchiveViewer } from "./ArchiveViewer";
import { PdfViewer } from "./PdfViewer";

const CATEGORY_OPTIONS = ["clinical", "admin", "prep", "imaging", "other"];
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif"]);

type InspectorTab = "preview" | "transcript" | "metadata";

interface DocumentInspectorProps {
  docId: number | null;
  initialPage?: number | null;
  initialPageToken?: number;
  standalone?: boolean;
  ocrRunning?: boolean;
  refreshToken?: number;
  onClose?: () => void;
  onUpdated?: (docId: number) => void;
  onRunOcrDoc?: (doc: { id: number; title: string; fileExt: string }) => void;
}

export const DocumentInspector: React.FC<DocumentInspectorProps> = ({
  docId,
  initialPage,
  initialPageToken,
  standalone = false,
  ocrRunning = false,
  refreshToken = 0,
  onClose,
  onUpdated,
  onRunOcrDoc,
}) => {
  const [detail, setDetail] = useState<DocumentDetailResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<InspectorTab>("preview");
  const [targetPage, setTargetPage] = useState<number | null>(
    initialPage && initialPage >= 1 ? initialPage : null
  );
  const [pageJumpToken, setPageJumpToken] = useState(0);
  const [currentPage, setCurrentPage] = useState(initialPage && initialPage >= 1 ? initialPage : 1);

  // Metadata edit state
  const [title, setTitle] = useState("");
  const [docDate, setDocDate] = useState("");
  const [category, setCategory] = useState("clinical");
  const [docType, setDocType] = useState("");
  const [provider, setProvider] = useState("");
  const [facility, setFacility] = useState("");
  const [summary, setSummary] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState<string | null>(null);
  const [saveErr, setSaveErr] = useState<string | null>(null);
  const [extracting, setExtracting] = useState(false);
  const [extractElapsed, setExtractElapsed] = useState(0);
  const [extractMsg, setExtractMsg] = useState<string | null>(null);
  const [extractErr, setExtractErr] = useState<string | null>(null);

  useEffect(() => {
    if (!extracting) {
      setExtractElapsed(0);
      return;
    }
    const started = Date.now();
    const timer = setInterval(() => {
      setExtractElapsed(Math.floor((Date.now() - started) / 1000));
    }, 1000);
    return () => clearInterval(timer);
  }, [extracting]);

  useEffect(() => {
    if (docId === null) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    setSaveMsg(null);
    setSaveErr(null);
    setExtractMsg(null);
    setExtractErr(null);

    void getDocumentDetail(docId)
      .then((res) => {
        if (cancelled) return;
        setDetail(res);
        setTitle(res.doc.title ?? "");
        setDocDate(res.doc.doc_date ?? "");
        setCategory(res.doc.category ?? "clinical");
        setDocType(res.doc.doc_type ?? "");
        setProvider(res.doc.provider ?? "");
        setFacility(res.doc.facility ?? "");
        setSummary(res.doc.summary ?? "");

        const ext = (res.doc.file_ext || "").toLowerCase();
        if (ext === ".pdf" || ext === ".7z" || IMAGE_EXTS.has(ext) || Boolean(res.hasCompanionImaging)) {
          setTab("preview");
        } else {
          setTab("transcript");
        }

        if (standalone) {
          document.title = `${res.doc.title || res.doc.filename} — HealthVault`;
        }
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [docId, refreshToken, standalone]);

  useEffect(() => {
    if (initialPage && initialPage >= 1) {
      setTargetPage(initialPage);
      setPageJumpToken(Date.now());
      setTab("preview");
    }
  }, [initialPage, initialPageToken]);

  if (docId === null) {
    return (
      <div className="empty-state" style={{ padding: 40 }}>
        Select a document from the list to preview the PDF, search inside it, inspect labs, or edit metadata.
      </div>
    );
  }

  const doc = detail?.doc;
  const ext = (doc?.file_ext || "").toLowerCase();
  const isPdf = ext === ".pdf";
  const isArchive = ext === ".7z";
  const hasImaging = isArchive || Boolean(detail?.hasCompanionImaging);
  const isImage = IMAGE_EXTS.has(ext);
  const isTextDoc = ext === ".txt" || ext === ".md";
  const canOcr = doc ? isOcrSupportedExt(ext) : false;
  const fileUrl = doc ? `/api/documents/${doc.id}/file` : "";
  const isElectron = Boolean(window.healthVault?.isElectron);

  const handleSaveMetadata = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!doc) return;
    setSaving(true);
    setSaveMsg(null);
    setSaveErr(null);
    try {
      const patch: DocumentMetadataPatch = {
        title: title.trim() || null,
        doc_date: docDate.trim() || null,
        category: category.trim(),
        doc_type: docType.trim(),
        provider: provider.trim() || null,
        facility: facility.trim() || null,
        summary: summary.trim() || null,
      };
      const res = await updateDocumentMetadata(doc.id, patch);
      setDetail((prev) => (prev ? { ...prev, doc: { ...prev.doc, ...res.doc } } : prev));
      setSaveMsg("Metadata saved.");
      if (standalone) {
        document.title = `${res.doc.title || res.doc.filename} — HealthVault`;
      }
      onUpdated?.(doc.id);
    } catch (err) {
      setSaveErr(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleAiExtract = async () => {
    if (!doc || extracting || ocrRunning) return;
    setExtracting(true);
    setExtractMsg(null);
    setExtractErr(null);
    try {
      const res = await extractDocumentWithAi(doc.id);
      const refreshed = await getDocumentDetail(doc.id);
      setDetail(refreshed);
      setTitle(refreshed.doc.title ?? "");
      setDocDate(refreshed.doc.doc_date ?? "");
      setCategory(refreshed.doc.category ?? "clinical");
      setDocType(refreshed.doc.doc_type ?? "");
      setProvider(refreshed.doc.provider ?? "");
      setFacility(refreshed.doc.facility ?? "");
      setSummary(refreshed.doc.summary ?? "");
      setExtractMsg(
        `AI Extract complete (${res.model}): +${res.labsAdded} labs, +${res.eventsAdded} events, +${res.medsAdded} meds, +${res.immsAdded} vaccines` +
          (res.piiRedactionCount > 0 ? ` (${res.piiRedactionCount} PHI masked)` : "")
      );
      onUpdated?.(doc.id);
    } catch (err) {
      setExtractErr(err instanceof Error ? err.message : String(err));
    } finally {
      setExtracting(false);
    }
  };

  const handleJumpToLabPage = (pageNum: number | null) => {
    if (!pageNum || pageNum < 1 || !isPdf) return;
    setTargetPage(pageNum);
    setPageJumpToken(Date.now());
    setTab("preview");
  };

  return (
    <div className={`inspector-shell ${standalone ? "standalone-viewer" : ""}`}>
      {loading && !doc ? (
        <div className="empty-state">Loading document...</div>
      ) : error ? (
        <div className="error-banner" style={{ margin: 16 }}>
          {error}
        </div>
      ) : doc ? (
        <>
          <div className="inspector-header">
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                <FileText size={17} color="#0f766e" style={{ flexShrink: 0 }} />
                <h2 className="inspector-title" title={doc.title || doc.filename}>
                  {doc.title || doc.filename}
                </h2>
                {doc.needs_vision_ocr === 1 ? (
                  <span className="badge badge-ocr">Needs OCR</span>
                ) : null}
              </div>
              <div className="inspector-subtitle">
                <span className="mono">{doc.doc_date ?? "No date"}</span> · {doc.category} /{" "}
                {doc.doc_type} · {doc.provider || "Unknown provider"} · {doc.page_count} pg
                {doc.title && doc.title !== doc.filename ? ` · ${doc.filename}` : ""}
              </div>
            </div>

            <div className="inspector-actions">
              {canOcr && onRunOcrDoc ? (
                <button
                  className="btn btn-sm"
                  disabled={ocrRunning || extracting}
                  onClick={() =>
                    onRunOcrDoc({
                      id: doc.id,
                      title: doc.title || doc.filename,
                      fileExt: ext,
                    })
                  }
                  title="Run local Tesseract OCR on this document"
                >
                  <ScanText size={13} />
                  OCR
                </button>
              ) : null}
              <button
                className="btn btn-sm"
                disabled={extracting || ocrRunning}
                onClick={() => void handleAiExtract()}
                title="Run AI structured extraction (summary, metadata, labs, events, meds, vaccines)"
              >
                {extracting ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />}
                {extracting ? "Extracting..." : "AI Extract"}
              </button>
              {!standalone ? (
                <button
                  className="btn btn-sm"
                  onClick={() => {
                    if (window.healthVault?.openDocumentWindow) {
                      void window.healthVault.openDocumentWindow(doc.id, currentPage);
                    } else {
                      window.open(
                        `/?viewerDocId=${doc.id}&viewerPage=${currentPage}`,
                        "_blank",
                        "noopener"
                      );
                    }
                  }}
                  title="Open in pop-out inspector window"
                >
                  <Maximize2 size={13} />
                  Pop Out
                </button>
              ) : null}
              {isPdf ? (
                <button
                  className="btn btn-sm btn-primary"
                  onClick={() => {
                    if (window.healthVault?.openNativePdfWindow) {
                      void window.healthVault.openNativePdfWindow(doc.id, currentPage);
                    } else {
                      window.open(`${fileUrl}#page=${currentPage}`, "_blank", "noopener");
                    }
                  }}
                  title="Open original PDF in native viewer window"
                >
                  <ExternalLink size={13} />
                  PDF Window
                </button>
              ) : null}
              {isElectron ? (
                <button
                  className="btn btn-sm"
                  onClick={() => void window.healthVault?.revealDocument(doc.id)}
                  title="Show source file in Windows Explorer"
                >
                  <FolderOpen size={13} />
                </button>
              ) : null}
              {ext !== ".7z" ? (
                <a
                  className="btn btn-sm"
                  href={fileUrl}
                  download={doc.filename}
                  title="Download original file"
                >
                  <Download size={13} />
                </a>
              ) : null}
              {onClose ? (
                <button
                  className="btn btn-sm"
                  onClick={onClose}
                  title={standalone ? "Close window" : "Close side panel (Esc)"}
                >
                  <X size={13} />
                </button>
              ) : null}
            </div>
          </div>

          <div className="inspector-tabs">
            <button
              className={`inspector-tab ${tab === "preview" ? "active" : ""}`}
              onClick={() => setTab("preview")}
            >
              Preview
            </button>
            <button
              className={`inspector-tab ${tab === "transcript" ? "active" : ""}`}
              onClick={() => setTab("transcript")}
            >
              Transcript & Labs
              {detail.labs.length > 0 ? ` (${detail.labs.length})` : ""}
            </button>
            <button
              className={`inspector-tab ${tab === "metadata" ? "active" : ""}`}
              onClick={() => setTab("metadata")}
            >
              Edit Metadata
            </button>
          </div>

          <div className="inspector-body">
            {extracting ? (
              <div className="ai-inline-progress">
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 12, fontWeight: 600, color: "#0f766e" }}>
                    <Loader2 size={14} className="spin" />
                    <Sparkles size={14} />
                    <span>
                      Running AI Extract — scrubbing PHI/PII and extracting summary, labs, events, meds &amp; vaccines...
                    </span>
                  </div>
                  <span className="mono" style={{ fontSize: 11, color: "#115e59", flexShrink: 0 }}>
                    {extractElapsed}s
                  </span>
                </div>
                <div className="ai-progress-track" style={{ marginTop: 6 }}>
                  <div className="ai-progress-indeterminate" />
                </div>
              </div>
            ) : null}
            {extractMsg ? (
              <div
                className="success-banner"
                style={{ margin: "8px 12px 0", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}
              >
                <span>{extractMsg}</span>
                <button type="button" className="pdf-icon-btn" onClick={() => setExtractMsg(null)} title="Dismiss">
                  <X size={13} />
                </button>
              </div>
            ) : null}
            {extractErr ? (
              <div
                className="error-banner"
                style={{ margin: "8px 12px 0", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}
              >
                <span>{extractErr}</span>
                <button type="button" className="pdf-icon-btn" onClick={() => setExtractErr(null)} title="Dismiss">
                  <X size={13} />
                </button>
              </div>
            ) : null}
            {tab === "preview" ? (
              isPdf ? (
                <PdfViewer
                  docId={doc.id}
                  url={fileUrl}
                  indexedText={doc.extracted_text}
                  targetPage={targetPage}
                  targetPageToken={pageJumpToken}
                  standalone={standalone}
                  onPageChange={setCurrentPage}
                />
              ) : hasImaging ? (
                <ArchiveViewer
                  docId={doc.id}
                  filename={doc.filename}
                  onReportIndexed={() => {
                    void getDocumentDetail(doc.id).then(setDetail).catch(() => {});
                    onUpdated?.(doc.id);
                  }}
                />
              ) : isImage ? (
                <div className="pdf-viewport" style={{ padding: 20 }}>
                  <img
                    src={fileUrl}
                    alt={doc.filename}
                    style={{
                      maxWidth: "100%",
                      maxHeight: "100%",
                      borderRadius: 6,
                      boxShadow: "0 4px 16px rgba(15, 23, 42, 0.14)",
                    }}
                  />
                </div>
              ) : isTextDoc ? (
                <div className="text-report-viewport">
                  {doc.extracted_text ? (
                    <div className="text-report-card">
                      {doc.source_origin === "apple_health_fhir" ? (
                        <div className="text-report-badge-row">
                          <span className="badge badge-teal">Apple Health / FHIR Report</span>
                        </div>
                      ) : null}
                      {doc.extracted_text.split(/\n{2,}/).map((block, idx) => {
                        const headingMatch = /^===\s*(.+?)\s*===\s*\n([\s\S]*)$/.exec(block);
                        if (headingMatch) {
                          return (
                            <div key={idx} className="text-report-section">
                              <div className="text-report-section-heading">{headingMatch[1]}</div>
                              <div className="text-report-body">{headingMatch[2].trim()}</div>
                            </div>
                          );
                        }
                        return (
                          <div key={idx} className={idx === 0 ? "text-report-header-block" : "text-report-body"}>
                            {block}
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="empty-state" style={{ padding: 40 }}>
                      This text report has no content yet.
                    </div>
                  )}
                </div>
              ) : (
                <div className="empty-state" style={{ padding: 40 }}>
                  Inline preview is not available for <code>{ext || "this"}</code> files. Switch to{" "}
                  <strong>Transcript & Labs</strong> or download the original file above.
                </div>
              )
            ) : null}

            {tab === "transcript" ? (
              <div className="inspector-scroll-pane">
                {doc.summary ? (
                  <div className="summary-callout">
                    <strong style={{ color: "#0f766e" }}>Summary:</strong> {doc.summary}
                  </div>
                ) : null}

                {detail.labs.length > 0 ? (
                  <div>
                    <div className="section-header" style={{ marginBottom: 8 }}>
                      <h3 className="section-title">
                        Extracted Lab Results ({detail.labs.length})
                      </h3>
                      {isPdf ? (
                        <span style={{ fontSize: 11, color: "#64748b" }}>
                          Click a row with a page number to jump to it in Preview
                        </span>
                      ) : null}
                    </div>
                    <div
                      className="table-wrap"
                      style={{
                        maxHeight: 260,
                        overflowY: "auto",
                        border: "1px solid #e2e8f0",
                        borderRadius: 8,
                      }}
                    >
                      <table>
                        <thead>
                          <tr>
                            <th>Biomarker</th>
                            <th>Value</th>
                            <th>Reference</th>
                            <th>Flag</th>
                            <th>Pg</th>
                          </tr>
                        </thead>
                        <tbody>
                          {detail.labs.map((l) => (
                            <tr
                              key={l.id}
                              className={l.page_num && isPdf ? "clickable" : ""}
                              onClick={() => handleJumpToLabPage(l.page_num)}
                            >
                              <td style={{ fontWeight: 600 }}>{l.canonical_name}</td>
                              <td className="mono">
                                {l.value_text} {l.unit ?? ""}
                              </td>
                              <td style={{ fontSize: 12, color: "#64748b" }}>
                                {l.ref_text ?? "—"}
                              </td>
                              <td>
                                {l.flag ? <span className="badge badge-flag">{l.flag}</span> : "—"}
                              </td>
                              <td className="mono" style={{ fontSize: 12, color: "#0f766e" }}>
                                {l.page_num ?? "—"}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ) : null}

                {detail.events.length > 0 ? (
                  <div>
                    <h3 className="section-title" style={{ marginBottom: 8 }}>
                      Linked Clinical Events ({detail.events.length})
                    </h3>
                    <div
                      className="table-wrap"
                      style={{ border: "1px solid #e2e8f0", borderRadius: 8 }}
                    >
                      <table>
                        <thead>
                          <tr>
                            <th>Date</th>
                            <th>Category</th>
                            <th>Title</th>
                            <th>Findings</th>
                          </tr>
                        </thead>
                        <tbody>
                          {detail.events.map((ev) => (
                            <tr key={ev.id}>
                              <td className="mono" style={{ whiteSpace: "nowrap" }}>
                                {ev.event_date ?? "—"}
                              </td>
                              <td>
                                <span className="badge">{ev.category}</span>
                              </td>
                              <td style={{ fontWeight: 600 }}>{ev.title}</td>
                              <td style={{ fontSize: 12, color: "#475569" }}>
                                {ev.findings ?? "—"}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ) : null}

                <div>
                  <div className="section-header" style={{ marginBottom: 6 }}>
                    <h3 className="section-title">Extracted Transcript</h3>
                    <span style={{ fontSize: 11, color: "#64748b" }}>
                      Status: {doc.extraction_status} · {doc.ocr_char_count.toLocaleString()} chars
                    </span>
                  </div>
                  <div className="transcript-box">
                    {doc.extracted_text || "No embedded text extracted for this document."}
                  </div>
                  <div
                    style={{
                      marginTop: 6,
                      fontSize: 11,
                      color: "#64748b",
                      wordBreak: "break-all",
                    }}
                  >
                    Source: {doc.source_path}
                  </div>
                </div>
              </div>
            ) : null}

            {tab === "metadata" ? (
              <form className="inspector-scroll-pane" onSubmit={(e) => void handleSaveMetadata(e)}>
                {saveMsg ? <div className="success-banner">{saveMsg}</div> : null}
                {saveErr ? <div className="error-banner">{saveErr}</div> : null}

                <div className="form-grid">
                  <label className="form-field form-field-full">
                    <span>Title</span>
                    <input
                      className="input"
                      value={title}
                      onChange={(e) => setTitle(e.target.value)}
                      placeholder={doc.filename}
                    />
                  </label>

                  <label className="form-field">
                    <span>Document Date (YYYY-MM-DD)</span>
                    <input
                      className="input mono"
                      value={docDate}
                      onChange={(e) => setDocDate(e.target.value)}
                      placeholder="2026-05-14"
                    />
                  </label>

                  <label className="form-field">
                    <span>Category</span>
                    <select
                      className="select"
                      value={category}
                      onChange={(e) => setCategory(e.target.value)}
                    >
                      {CATEGORY_OPTIONS.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="form-field">
                    <span>Document Type</span>
                    <input
                      className="input"
                      value={docType}
                      onChange={(e) => setDocType(e.target.value)}
                      placeholder="lab_report, visit_note, imaging..."
                    />
                  </label>

                  <label className="form-field">
                    <span>Provider</span>
                    <input
                      className="input"
                      value={provider}
                      onChange={(e) => setProvider(e.target.value)}
                      placeholder="Dr. Smith"
                    />
                  </label>

                  <label className="form-field form-field-full">
                    <span>Facility</span>
                    <input
                      className="input"
                      value={facility}
                      onChange={(e) => setFacility(e.target.value)}
                      placeholder="Quest Diagnostics, Hospital..."
                    />
                  </label>

                  <label className="form-field form-field-full">
                    <span>Summary</span>
                    <textarea
                      className="input"
                      rows={5}
                      value={summary}
                      onChange={(e) => setSummary(e.target.value)}
                      placeholder="Short clinical summary for quick scanning and search..."
                      style={{ resize: "vertical", fontFamily: "inherit" }}
                    />
                  </label>
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  <button className="btn btn-primary" type="submit" disabled={saving}>
                    <Save size={14} />
                    {saving ? "Saving..." : "Save Metadata"}
                  </button>
                  <span style={{ fontSize: 12, color: "#64748b" }}>
                    Changes update SQLite FTS5 search immediately.
                  </span>
                </div>
              </form>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  );
};
