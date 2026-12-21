import React, { useEffect, useState } from "react";
import { ExternalLink, FileText, Upload } from "lucide-react";
import { getDocumentDetail, getDocuments } from "../api";
import type { DocumentDetailResponse, DocumentListItem } from "../types";

const CATEGORIES = ["all", "clinical", "admin", "prep", "imaging"];

interface Props {
  initialQuery: string;
  selectedDocId: number | null;
  onSelectDocId: (id: number | null) => void;
  onImportClick?: () => void;
  importing?: boolean;
}

export const DocumentsPage: React.FC<Props> = ({
  initialQuery,
  selectedDocId,
  onSelectDocId,
  onImportClick,
  importing = false,
}) => {
  const [query, setQuery] = useState(initialQuery);
  const [category, setCategory] = useState("all");
  const [docType, setDocType] = useState("");
  const [docs, setDocs] = useState<DocumentListItem[]>([]);
  const [docTypes, setDocTypes] = useState<Array<{ doc_type: string; count: number }>>([]);
  const [detail, setDetail] = useState<DocumentDetailResponse | null>(null);

  useEffect(() => {
    setQuery(initialQuery);
  }, [initialQuery]);

  useEffect(() => {
    const timer = setTimeout(() => {
      getDocuments(query, category, docType, 150)
        .then((res) => {
          setDocs(res.rows);
          setDocTypes(res.docTypes);
          if (res.rows.length > 0 && selectedDocId === null) {
            onSelectDocId(res.rows[0].id);
          }
        })
        .catch(console.error);
    }, 150);
    return () => clearTimeout(timer);
  }, [query, category, docType]);

  useEffect(() => {
    if (selectedDocId === null) {
      setDetail(null);
      return;
    }
    getDocumentDetail(selectedDocId).then(setDetail).catch(console.error);
  }, [selectedDocId]);

  return (
    <div>
      <div className="card" style={{ marginBottom: 16 }}>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
          <input
            className="input"
            style={{ flex: "1 1 280px" }}
            placeholder="Full-text search across all documents (e.g., pylori, colonoscopy, Humana, MRI, Prilosec)..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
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
          {onImportClick ? (
            <button
              className="btn"
              onClick={onImportClick}
              disabled={importing}
              title="Select PDF files to import into HealthVault inbox/manual"
            >
              <Upload size={14} />
              {importing ? "Working..." : "Import PDFs"}
            </button>
          ) : null}
        </div>

        <div className="chip-row" style={{ marginTop: 10, marginBottom: 0 }}>
          {CATEGORIES.map((c) => (
            <button
              key={c}
              className={`chip ${category === c ? "active" : ""}`}
              onClick={() => setCategory(c)}
            >
              {c === "all" ? "All Categories" : c}
            </button>
          ))}
        </div>
      </div>

      <div className="split-layout">
        <div className="card" style={{ padding: 12 }}>
          <div style={{ fontSize: 12, fontWeight: 600, color: "#64748b", marginBottom: 8 }}>
            {docs.length} matching documents
          </div>
          <div className="list-scroll">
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
                  <span className="badge">{d.doc_type}</span>
                </div>
                <div style={{ fontWeight: 600, fontSize: 13 }}>{d.filename}</div>
                <div style={{ fontSize: 11, color: "#64748b" }}>
                  {d.provider || d.facility || d.category} · {d.page_count} pg
                </div>
                {query && d.match_snippet ? (
                  <div style={{ fontSize: 11, color: "#334155", marginTop: 2 }}>
                    {d.match_snippet.slice(0, 120)}
                  </div>
                ) : null}
              </button>
            ))}
            {docs.length === 0 ? <div className="empty-state">No matching documents</div> : null}
          </div>
        </div>

        <div className="card">
          {detail ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <div className="section-header" style={{ marginBottom: 0 }}>
                <div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <FileText size={18} color="#0f766e" />
                    <h2 className="section-title" style={{ fontSize: 17 }}>
                      {detail.doc.filename}
                    </h2>
                  </div>
                  <div style={{ fontSize: 12, color: "#64748b", marginTop: 4 }}>
                    Date: <strong className="mono">{detail.doc.doc_date ?? "Unknown"}</strong> ·{" "}
                    {detail.doc.category} / {detail.doc.doc_type} ·{" "}
                    {detail.doc.provider || "Unknown provider"} · {detail.doc.page_count} pages
                  </div>
                </div>

                {detail.doc.file_ext !== ".7z" ? (
                  <a
                    className="btn btn-primary"
                    href={`/api/documents/${detail.doc.id}/file`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Open Original File <ExternalLink size={14} />
                  </a>
                ) : null}
              </div>

              {detail.doc.summary ? (
                <div style={{ background: "#f0fdfa", border: "1px solid #99f6e4", borderRadius: 8, padding: 12, fontSize: 13 }}>
                  <strong style={{ color: "#0f766e" }}>Summary:</strong> {detail.doc.summary}
                </div>
              ) : null}

              {detail.labs.length > 0 ? (
                <div>
                  <h3 className="section-title" style={{ marginBottom: 8 }}>
                    Extracted Lab Results ({detail.labs.length})
                  </h3>
                  <div className="table-wrap" style={{ maxHeight: 240, overflowY: "auto", border: "1px solid #e2e8f0", borderRadius: 8 }}>
                    <table>
                      <thead>
                        <tr>
                          <th>Biomarker</th>
                          <th>Value</th>
                          <th>Reference</th>
                          <th>Flag</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detail.labs.map((l) => (
                          <tr key={l.id}>
                            <td style={{ fontWeight: 600 }}>{l.canonical_name}</td>
                            <td className="mono">
                              {l.value_text} {l.unit ?? ""}
                            </td>
                            <td style={{ fontSize: 12, color: "#64748b" }}>{l.ref_text ?? "—"}</td>
                            <td>
                              {l.flag ? <span className="badge badge-flag">{l.flag}</span> : "—"}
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
                    Status: {detail.doc.extraction_status} · {detail.doc.source_path}
                  </span>
                </div>
                <div className="transcript-box">
                  {detail.doc.extracted_text || "No embedded text extracted for this document."}
                </div>
              </div>
            </div>
          ) : (
            <div className="empty-state">Select a document from the left to inspect its transcript and open the original PDF.</div>
          )}
        </div>
      </div>
    </div>
  );
};
