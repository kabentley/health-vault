import React from "react";
import { FileText } from "lucide-react";
import type { OverviewResponse } from "../types";

interface Props {
  data: OverviewResponse;
  onSelectLab: (name: string) => void;
  onSelectVital: (metric: string) => void;
  onSelectDoc: (id: number) => void;
  onNavigate: (tab: "overview" | "labs" | "vitals" | "documents" | "timeline") => void;
}

function sourceBadge(src: string): { label: string; cls: string } {
  if (src === "apple_health_fhir") return { label: "FHIR", cls: "badge badge-fhir" };
  if (src === "ai_vision_pdf") return { label: "Vision OCR", cls: "badge badge-ocr" };
  return { label: "Extracted", cls: "badge" };
}

export const OverviewPage: React.FC<Props> = ({
  data,
  onSelectLab,
  onSelectVital,
  onSelectDoc,
  onNavigate,
}) => {
  const { counts, latestVitals, recentAbnormals, recentClinicalDocs } = data;
  const bp = latestVitals.bloodPressure90d;

  return (
    <div>
      <div className="kpi-grid">
        <div className="card" style={{ cursor: "pointer" }} onClick={() => onNavigate("documents")}>
          <div className="kpi-label">Indexed Documents</div>
          <div className="kpi-value mono">{counts.documents.toLocaleString()}</div>
          <div className="kpi-sub">
            {data.docBreakdown.map((b) => `${b.count} ${b.category}`).join(" · ")}
          </div>
        </div>

        <div className="card" style={{ cursor: "pointer" }} onClick={() => onNavigate("labs")}>
          <div className="kpi-label">Structured Lab Rows</div>
          <div className="kpi-value mono">{counts.lab_results.toLocaleString()}</div>
          <div className="kpi-sub">
            {counts.distinct_biomarkers} biomarkers · {counts.abnormal_labs} flagged
          </div>
        </div>

        <div className="card" style={{ cursor: "pointer" }} onClick={() => onNavigate("vitals")}>
          <div className="kpi-label">Apple Health Metrics</div>
          <div className="kpi-value mono">{counts.apple_health_metrics}</div>
          <div className="kpi-sub">{counts.workouts.toLocaleString()} workouts logged</div>
        </div>

        <div className="card" style={{ cursor: "pointer" }} onClick={() => onNavigate("timeline")}>
          <div className="kpi-label">Events &amp; ECGs</div>
          <div className="kpi-value mono">{counts.events.toLocaleString()}</div>
          <div className="kpi-sub">{counts.ecg_count} Apple Watch ECGs</div>
        </div>

        <div className="card" style={{ cursor: "pointer" }} onClick={() => onNavigate("timeline")}>
          <div className="kpi-label">Meds &amp; Vaccines</div>
          <div className="kpi-value mono">{counts.medications}</div>
          <div className="kpi-sub">{counts.immunizations} immunizations</div>
        </div>
      </div>

      <div className="vitals-strip">
        <div className="vital-mini" onClick={() => onSelectVital("BloodPressure")}>
          <div className="vital-mini-label">Blood Pressure (90d Avg)</div>
          <div className="vital-mini-val mono">
            {bp && bp.avg_sys != null ? `${bp.avg_sys}/${bp.avg_dia}` : "—"}
          </div>
          <div className="vital-mini-day">
            {bp?.last_day ? `mmHg · last ${bp.last_day}` : "No data"}
          </div>
        </div>

        <div className="vital-mini" onClick={() => onSelectVital("RestingHeartRate")}>
          <div className="vital-mini-label">Resting Heart Rate</div>
          <div className="vital-mini-val mono">
            {latestVitals.restingHeartRate?.val_avg ?? "—"} <span style={{ fontSize: 13 }}>bpm</span>
          </div>
          <div className="vital-mini-day">{latestVitals.restingHeartRate?.day ?? ""}</div>
        </div>

        <div className="vital-mini" onClick={() => onSelectVital("HeartRateVariabilitySDNN")}>
          <div className="vital-mini-label">HRV (SDNN)</div>
          <div className="vital-mini-val mono">
            {latestVitals.hrv?.val_avg ?? "—"} <span style={{ fontSize: 13 }}>ms</span>
          </div>
          <div className="vital-mini-day">{latestVitals.hrv?.day ?? ""}</div>
        </div>

        <div className="vital-mini" onClick={() => onSelectVital("BodyMass")}>
          <div className="vital-mini-label">Weight</div>
          <div className="vital-mini-val mono">
            {latestVitals.bodyMass?.val_avg != null
              ? Number(latestVitals.bodyMass.val_avg).toFixed(1)
              : "—"}{" "}
            <span style={{ fontSize: 13 }}>{latestVitals.bodyMass?.unit ?? "lb"}</span>
          </div>
          <div className="vital-mini-day">{latestVitals.bodyMass?.day ?? ""}</div>
        </div>

        <div className="vital-mini" onClick={() => onSelectVital("VO2Max")}>
          <div className="vital-mini-label">VO₂ Max</div>
          <div className="vital-mini-val mono">
            {latestVitals.vo2Max?.val_avg ?? "—"}
          </div>
          <div className="vital-mini-day">
            {latestVitals.vo2Max?.unit ?? ""} · {latestVitals.vo2Max?.day ?? ""}
          </div>
        </div>

        <div className="vital-mini" onClick={() => onSelectVital("SleepHours")}>
          <div className="vital-mini-label">Latest Sleep</div>
          <div className="vital-mini-val mono">
            {latestVitals.sleepHours?.val_avg != null
              ? Number(latestVitals.sleepHours.val_avg).toFixed(1)
              : "—"}{" "}
            <span style={{ fontSize: 13 }}>hr</span>
          </div>
          <div className="vital-mini-day">{latestVitals.sleepHours?.day ?? ""}</div>
        </div>
      </div>

      <div className="two-col">
        <div className="card">
          <div className="section-header">
            <h2 className="section-title">Recent Flagged / Abnormal Labs</h2>
            <button className="btn" onClick={() => onNavigate("labs")}>
              Explore All Labs
            </button>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Biomarker</th>
                  <th>Value</th>
                  <th>Flag</th>
                  <th>Source</th>
                </tr>
              </thead>
              <tbody>
                {recentAbnormals.map((r) => {
                  const sb = sourceBadge(r.source_system);
                  return (
                    <tr
                      key={r.id}
                      className="clickable"
                      onClick={() => onSelectLab(r.canonical_name)}
                    >
                      <td className="mono" style={{ whiteSpace: "nowrap" }}>
                        {r.test_date ?? "—"}
                      </td>
                      <td style={{ fontWeight: 600 }}>{r.canonical_name}</td>
                      <td className="mono">
                        {r.value_text} {r.unit ?? ""}
                        {r.ref_text ? (
                          <div style={{ fontSize: 11, color: "#64748b" }}>Ref: {r.ref_text}</div>
                        ) : null}
                      </td>
                      <td>
                        <span className="badge badge-flag">{r.flag}</span>
                      </td>
                      <td>
                        <span className={sb.cls}>{sb.label}</span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>

        <div className="card">
          <div className="section-header">
            <h2 className="section-title">Recent Clinical Documents</h2>
            <button className="btn" onClick={() => onNavigate("documents")}>
              Browse All Docs
            </button>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Type</th>
                  <th>Document</th>
                </tr>
              </thead>
              <tbody>
                {recentClinicalDocs.map((d) => (
                  <tr key={d.id} className="clickable" onClick={() => onSelectDoc(d.id)}>
                    <td className="mono" style={{ whiteSpace: "nowrap" }}>
                      {d.doc_date ?? "—"}
                    </td>
                    <td>
                      <span className="badge badge-teal">{d.doc_type}</span>
                    </td>
                    <td>
                      <div style={{ fontWeight: 600, display: "flex", alignItems: "center", gap: 6 }}>
                        <FileText size={14} color="#0f766e" />
                        <span>{d.filename}</span>
                      </div>
                      <div style={{ fontSize: 11, color: "#64748b" }}>
                        {d.provider || d.facility || `${d.page_count} pages`}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
};
