import React, { useEffect, useState } from "react";
import { Check, Copy, Printer } from "lucide-react";
import { getDoctorPrep } from "../api";
import type { DoctorPrepResponse } from "../types";

const QUESTIONS_KEY = "healthvault.doctorQuestions";

interface Props {
  onSelectLab: (name: string) => void;
  onOpenDoc: (id: number) => void;
}

function buildMarkdownBrief(data: DoctorPrepResponse, questions: string): string {
  const { vitalsSnapshot: v, keyLabMatrix, recentAbnormals, recentClinicalEvents, ecgSummary, medications, immunizations } = data;
  const lines: string[] = [
    `# Doctor Visit Prep Summary`,
    `*Generated: ${data.generatedAt}*`,
    ``,
    `## Vitals Snapshot`,
    `- **Blood Pressure (90d avg):** ${v.bloodPressure90d?.avg_sys ?? "—"}/${v.bloodPressure90d?.avg_dia ?? "—"} mmHg (range ${v.bloodPressure90d?.min_sys ?? "—"}–${v.bloodPressure90d?.max_sys ?? "—"}/${v.bloodPressure90d?.min_dia ?? "—"}–${v.bloodPressure90d?.max_dia ?? "—"}, ${v.bloodPressure90d?.days ?? 0} days)`,
    `- **Resting HR:** ${v.restingHeartRate?.val_avg ?? "—"} bpm (${v.restingHeartRate?.day ?? ""})`,
    `- **HRV (SDNN):** ${v.hrv?.val_avg ?? "—"} ms (${v.hrv?.day ?? ""})`,
    `- **Weight:** ${v.bodyMass?.val_avg != null ? Number(v.bodyMass.val_avg).toFixed(1) : "—"} ${v.bodyMass?.unit ?? "lb"} (${v.bodyMass?.day ?? ""}${v.weight1yDelta != null ? `, 1y change: ${v.weight1yDelta > 0 ? "+" : ""}${v.weight1yDelta} lb` : ""})`,
    `- **VO2 Max:** ${v.vo2Max?.val_avg ?? "—"} ${v.vo2Max?.unit ?? ""} (${v.vo2Max?.day ?? ""})`,
    `- **Sleep (30d avg):** ${v.sleep30d?.avg_hours ?? "—"} hr (${v.sleep30d?.days ?? 0} nights)`,
    ``,
    `## Key Longitudinal Biomarkers`,
    `| Biomarker | Latest | Date | Prior Results | Reference |`,
    `| :--- | :--- | :--- | :--- | :--- |`,
  ];

  for (const row of keyLabMatrix) {
    const latest = row.readings[0];
    const prior = row.readings
      .slice(1, 4)
      .map((p) => `${p.value_text ?? ""} (${p.test_date ?? ""})`)
      .join("; ");
    lines.push(
      `| ${row.canonical_name} | ${latest.value_text ?? ""} ${latest.unit ?? ""}${latest.flag ? ` [${latest.flag}]` : ""} | ${latest.test_date ?? ""} | ${prior} | ${latest.ref_text ?? ""} |`
    );
  }

  lines.push(``, `## Recent Flagged / Abnormal Labs (Last 3 Years)`);
  if (recentAbnormals.length === 0) {
    lines.push(`- None recorded.`);
  } else {
    for (const a of recentAbnormals) {
      lines.push(`- ${a.test_date ?? ""}: **${a.canonical_name}** = ${a.value_text ?? ""} ${a.unit ?? ""} [${a.flag ?? ""}] (Ref: ${a.ref_text ?? "—"})`);
    }
  }

  lines.push(``, `## Recent Procedures, Pathology & Imaging`);
  for (const ev of recentClinicalEvents) {
    lines.push(`- ${ev.event_date ?? ""} (${ev.category}): **${ev.title}**${ev.provider ? ` — ${ev.provider}` : ""}`);
  }

  lines.push(
    ``,
    `## Apple Watch ECG Summary`,
    `- **Total recordings:** ${ecgSummary.total} (${ecgSummary.min_date ?? ""} to ${ecgSummary.max_date ?? ""})`,
    ...ecgSummary.byClass.map((c) => `  - ${c.title}: ${c.count}`),
    ``,
    `## Medications & Immunizations`,
    ...medications.slice(0, 20).map((m) => `- ${m.name}${m.dosage ? ` (${m.dosage})` : ""}${m.latest_date ? ` — ${m.latest_date}` : ""}`),
    ...immunizations.map((i) => `- Vaccine: ${i.vaccine_name} (${i.admin_date ?? ""})`),
  );

  if (questions.trim()) {
    lines.push(``, `## Questions for My Doctor`, questions.trim());
  }

  return lines.join("\n");
}

export const DoctorPrepPage: React.FC<Props> = ({ onSelectLab, onOpenDoc }) => {
  const [data, setData] = useState<DoctorPrepResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [questions, setQuestions] = useState<string>(() => {
    try {
      return localStorage.getItem(QUESTIONS_KEY) || "";
    } catch {
      return "";
    }
  });

  useEffect(() => {
    getDoctorPrep()
      .then(setData)
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(QUESTIONS_KEY, questions);
    } catch {
      // Ignore storage errors
    }
  }, [questions]);

  const handleCopy = async () => {
    if (!data) return;
    const md = buildMarkdownBrief(data, questions);
    await navigator.clipboard.writeText(md);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  if (error) return <div className="error-banner">Failed to load Doctor Visit Prep: {error}</div>;
  if (!data) return <div className="empty-state">Loading visit preparation brief...</div>;

  const { vitalsSnapshot: v, keyLabMatrix, recentAbnormals, recentClinicalEvents, ecgSummary, medications, immunizations } = data;
  const bp = v.bloodPressure90d;

  return (
    <div className="prep-container">
      <div className="card no-print" style={{ marginBottom: 16, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <div>
          <h2 className="section-title" style={{ fontSize: 16 }}>Printable 1-Page Clinical Brief</h2>
          <div style={{ fontSize: 12, color: "#64748b" }}>
            Generated {data.generatedAt} · Includes vitals, core labs, flagged results, procedures, ECG summary, meds &amp; questions
          </div>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button className="btn" onClick={handleCopy}>
            {copied ? <Check size={14} color="#059669" /> : <Copy size={14} />}
            {copied ? "Copied!" : "Copy as Markdown"}
          </button>
          <button className="btn btn-primary" onClick={() => window.print()}>
            <Printer size={14} /> Print / Save PDF
          </button>
        </div>
      </div>

      <div className="print-header">
        <h1 style={{ margin: 0, fontSize: 20 }}>Doctor Visit Prep Summary</h1>
        <div style={{ fontSize: 12, color: "#475569" }}>Generated {data.generatedAt} · HealthVault Local Record</div>
      </div>

      <section className="card prep-section" style={{ marginBottom: 16 }}>
        <h3 className="section-title" style={{ marginBottom: 10 }}>Vitals Snapshot</h3>
        <div className="vitals-strip" style={{ marginBottom: 0 }}>
          <div className="vital-mini" style={{ cursor: "default" }}>
            <div className="vital-mini-label">Blood Pressure (90d avg)</div>
            <div className="vital-mini-val mono">
              {bp?.avg_sys != null ? `${bp.avg_sys}/${bp.avg_dia}` : "—"}
            </div>
            <div className="vital-mini-day">
              {bp?.min_sys != null ? `Sys ${bp.min_sys}–${bp.max_sys} · ${bp.days}d` : ""}
            </div>
          </div>
          <div className="vital-mini" style={{ cursor: "default" }}>
            <div className="vital-mini-label">Resting HR</div>
            <div className="vital-mini-val mono">{v.restingHeartRate?.val_avg ?? "—"} <span style={{ fontSize: 12 }}>bpm</span></div>
            <div className="vital-mini-day">{v.restingHeartRate?.day ?? ""}</div>
          </div>
          <div className="vital-mini" style={{ cursor: "default" }}>
            <div className="vital-mini-label">HRV (SDNN)</div>
            <div className="vital-mini-val mono">{v.hrv?.val_avg ?? "—"} <span style={{ fontSize: 12 }}>ms</span></div>
            <div className="vital-mini-day">{v.hrv?.day ?? ""}</div>
          </div>
          <div className="vital-mini" style={{ cursor: "default" }}>
            <div className="vital-mini-label">Weight</div>
            <div className="vital-mini-val mono">
              {v.bodyMass?.val_avg != null ? Number(v.bodyMass.val_avg).toFixed(1) : "—"} <span style={{ fontSize: 12 }}>{v.bodyMass?.unit ?? "lb"}</span>
            </div>
            <div className="vital-mini-day">
              {v.bodyMass?.day ?? ""}
              {v.weight1yDelta != null ? ` · 1y ${v.weight1yDelta > 0 ? "+" : ""}${v.weight1yDelta}` : ""}
            </div>
          </div>
          <div className="vital-mini" style={{ cursor: "default" }}>
            <div className="vital-mini-label">VO₂ Max</div>
            <div className="vital-mini-val mono">{v.vo2Max?.val_avg ?? "—"}</div>
            <div className="vital-mini-day">{v.vo2Max?.day ?? ""}</div>
          </div>
          <div className="vital-mini" style={{ cursor: "default" }}>
            <div className="vital-mini-label">Sleep (30d avg)</div>
            <div className="vital-mini-val mono">{v.sleep30d?.avg_hours ?? "—"} <span style={{ fontSize: 12 }}>hr</span></div>
            <div className="vital-mini-day">{v.sleep30d?.days ?? 0} nights</div>
          </div>
        </div>
      </section>

      <section className="card prep-section" style={{ marginBottom: 16 }}>
        <h3 className="section-title" style={{ marginBottom: 10 }}>Key Longitudinal Biomarkers</h3>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Biomarker</th>
                <th>Latest</th>
                <th>Date</th>
                <th>Prior 3 Readings</th>
                <th>Reference</th>
              </tr>
            </thead>
            <tbody>
              {keyLabMatrix.map((row) => {
                const latest = row.readings[0];
                const prior = row.readings.slice(1, 4);
                return (
                  <tr key={row.canonical_name} className="clickable" onClick={() => onSelectLab(row.canonical_name)}>
                    <td style={{ fontWeight: 600 }}>{row.canonical_name}</td>
                    <td className="mono" style={{ fontWeight: 700, whiteSpace: "nowrap" }}>
                      {latest.value_text} {latest.unit ?? ""}
                      {latest.flag ? <span className="badge badge-flag" style={{ marginLeft: 6 }}>{latest.flag}</span> : null}
                    </td>
                    <td className="mono" style={{ whiteSpace: "nowrap" }}>{latest.test_date ?? "—"}</td>
                    <td className="mono" style={{ fontSize: 12, color: "#475569" }}>
                      {prior.length > 0
                        ? prior.map((p) => `${p.value_text} (${(p.test_date ?? "").slice(0, 7)})`).join("  ·  ")
                        : "—"}
                    </td>
                    <td style={{ fontSize: 12, color: "#64748b" }}>{latest.ref_text ?? "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <div className="two-col" style={{ marginBottom: 16 }}>
        <section className="card prep-section">
          <h3 className="section-title" style={{ marginBottom: 10 }}>
            Recent Flagged / Abnormal Labs (Last 3y)
          </h3>
          {recentAbnormals.length === 0 ? (
            <div className="empty-state">No flagged labs in the past 3 years.</div>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Biomarker</th>
                    <th>Result</th>
                    <th>Flag</th>
                  </tr>
                </thead>
                <tbody>
                  {recentAbnormals.map((a, idx) => (
                    <tr key={`${a.canonical_name}-${a.test_date}-${idx}`} className="clickable" onClick={() => onSelectLab(a.canonical_name)}>
                      <td className="mono" style={{ whiteSpace: "nowrap" }}>{a.test_date ?? "—"}</td>
                      <td style={{ fontWeight: 600 }}>{a.canonical_name}</td>
                      <td className="mono">
                        {a.value_text} {a.unit ?? ""}
                      </td>
                      <td><span className="badge badge-flag">{a.flag}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="card prep-section">
          <h3 className="section-title" style={{ marginBottom: 10 }}>
            Apple Watch ECG Summary
          </h3>
          <div style={{ fontSize: 13, marginBottom: 10 }}>
            <strong className="mono">{ecgSummary.total}</strong> recordings ({ecgSummary.min_date ?? "—"} to {ecgSummary.max_date ?? "—"})
          </div>
          <div className="table-wrap" style={{ marginBottom: 14 }}>
            <table>
              <thead>
                <tr>
                  <th>Classification</th>
                  <th style={{ textAlign: "right" }}>Count</th>
                </tr>
              </thead>
              <tbody>
                {ecgSummary.byClass.map((c) => (
                  <tr key={c.title}>
                    <td>{c.title}</td>
                    <td className="mono" style={{ textAlign: "right", fontWeight: 700 }}>{c.count}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <h3 className="section-title" style={{ marginBottom: 8 }}>Immunizations</h3>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, color: "#334155" }}>
            {immunizations.map((im) => (
              <li key={`${im.vaccine_name}-${im.admin_date}`}>
                <strong>{im.vaccine_name}</strong> ({im.admin_date ?? "Unknown"})
              </li>
            ))}
          </ul>
        </section>
      </div>

      <section className="card prep-section" style={{ marginBottom: 16 }}>
        <h3 className="section-title" style={{ marginBottom: 10 }}>Recent Procedures, Pathology &amp; Imaging (Last 3y)</h3>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Date</th>
                <th>Category</th>
                <th>Event</th>
                <th>Provider</th>
              </tr>
            </thead>
            <tbody>
              {recentClinicalEvents.map((ev) => (
                <tr
                  key={ev.id}
                  className={ev.document_id ? "clickable" : ""}
                  onClick={() => ev.document_id && onOpenDoc(ev.document_id)}
                >
                  <td className="mono" style={{ whiteSpace: "nowrap" }}>{ev.event_date ?? "—"}</td>
                  <td><span className="badge badge-teal">{ev.category}</span></td>
                  <td style={{ fontWeight: 600 }}>{ev.title}</td>
                  <td style={{ fontSize: 12, color: "#475569" }}>{ev.provider ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <div className="two-col">
        <section className="card prep-section">
          <h3 className="section-title" style={{ marginBottom: 10 }}>Medications Mentioned / Prescribed ({medications.length})</h3>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "6px 14px", fontSize: 12 }}>
            {medications.map((m) => (
              <div key={m.name} style={{ borderBottom: "1px solid #f1f5f9", paddingBottom: 4 }}>
                <strong>{m.name}</strong>
                {m.dosage ? <span style={{ color: "#475569" }}> — {m.dosage}</span> : null}
                <div className="mono" style={{ fontSize: 11, color: "#64748b" }}>{m.latest_date ?? ""}</div>
              </div>
            ))}
          </div>
        </section>

        <section className="card prep-section">
          <h3 className="section-title" style={{ marginBottom: 10 }}>Questions for My Doctor</h3>
          <textarea
            className="input no-print"
            style={{ width: "100%", minHeight: 140, resize: "vertical", fontFamily: "inherit" }}
            placeholder="Type questions to discuss at your appointment (auto-saved locally and included in Print / Copy as Markdown)..."
            value={questions}
            onChange={(e) => setQuestions(e.target.value)}
          />
          <div className="print-only" style={{ whiteSpace: "pre-wrap", fontSize: 13 }}>
            {questions.trim() || "________________________________________________"}
          </div>
        </section>
      </div>
    </div>
  );
};
