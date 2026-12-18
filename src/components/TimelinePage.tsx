import React, { useEffect, useState } from "react";
import { getTimeline } from "../api";
import type { TimelineResponse } from "../types";

interface Props {
  onOpenDoc: (id: number) => void;
}

export const TimelinePage: React.FC<Props> = ({ onOpenDoc }) => {
  const [subTab, setSubTab] = useState<"events" | "meds" | "imm">("events");
  const [catFilter, setCatFilter] = useState("");
  const [search, setSearch] = useState("");
  const [data, setData] = useState<TimelineResponse | null>(null);

  useEffect(() => {
    const t = setTimeout(() => {
      getTimeline(catFilter, search, 400).then(setData).catch(console.error);
    }, 120);
    return () => clearTimeout(t);
  }, [catFilter, search]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div className="card">
        <div className="section-header" style={{ marginBottom: 8 }}>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              className={`chip ${subTab === "events" ? "active" : ""}`}
              onClick={() => setSubTab("events")}
            >
              Clinical Events &amp; ECGs ({data?.events.length ?? 0})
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

          {subTab === "events" ? (
            <input
              className="input"
              style={{ width: 260 }}
              placeholder="Filter events / ECGs..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          ) : null}
        </div>

        {subTab === "events" && data ? (
          <div className="chip-row" style={{ marginBottom: 0 }}>
            <button
              className={`chip ${catFilter === "" ? "active" : ""}`}
              onClick={() => setCatFilter("")}
            >
              All Categories
            </button>
            {data.categories.slice(0, 12).map((c) => (
              <button
                key={c.category}
                className={`chip ${catFilter === c.category ? "active" : ""}`}
                onClick={() => setCatFilter(c.category)}
              >
                {c.category} ({c.count})
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {subTab === "events" ? (
        <div className="card">
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Category</th>
                  <th>Event</th>
                  <th>Provider / Details</th>
                  <th>Source</th>
                </tr>
              </thead>
              <tbody>
                {data?.events.map((e) => (
                  <tr key={e.id}>
                    <td className="mono" style={{ whiteSpace: "nowrap" }}>
                      {e.event_date ?? "—"}
                    </td>
                    <td>
                      <span className={`badge ${e.category === "ecg" ? "badge-teal" : ""}`}>
                        {e.category}
                      </span>
                    </td>
                    <td style={{ fontWeight: 600 }}>{e.title}</td>
                    <td style={{ fontSize: 12, color: "#475569", maxWidth: 480 }}>
                      {e.provider ? <strong>{e.provider}: </strong> : null}
                      {e.findings ?? ""}
                    </td>
                    <td>
                      {e.document_id ? (
                        <button
                          className="btn"
                          style={{ padding: "3px 8px", fontSize: 11 }}
                          onClick={() => onOpenDoc(e.document_id!)}
                        >
                          View Doc
                        </button>
                      ) : (
                        <span style={{ fontSize: 11, color: "#64748b" }}>Apple / FHIR</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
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
                {data?.medications.map((m) => (
                  <tr key={m.id}>
                    <td className="mono" style={{ whiteSpace: "nowrap" }}>
                      {m.start_date ?? "—"}
                    </td>
                    <td style={{ fontWeight: 600 }}>{m.name}</td>
                    <td>{m.dosage ?? "—"}</td>
                    <td>
                      {m.status ? <span className="badge">{m.status}</span> : "—"}
                    </td>
                    <td>
                      {m.document_id ? (
                        <button
                          className="btn"
                          style={{ padding: "3px 8px", fontSize: 11 }}
                          onClick={() => onOpenDoc(m.document_id!)}
                        >
                          View Doc
                        </button>
                      ) : (
                        <span className="badge badge-fhir">{m.source_system}</span>
                      )}
                    </td>
                  </tr>
                ))}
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
                {data?.immunizations.map((im) => (
                  <tr key={im.id}>
                    <td className="mono">{im.admin_date ?? "—"}</td>
                    <td style={{ fontWeight: 600 }}>{im.vaccine_name}</td>
                    <td>
                      <span className="badge badge-fhir">{im.source_system}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}
    </div>
  );
};
