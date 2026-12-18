import React, { useEffect, useMemo, useState } from "react";
import {
  CartesianGrid,
  Line,
  LineChart,
  ReferenceArea,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { ExternalLink } from "lucide-react";
import { getBiomarkers, getLabSeries } from "../api";
import type { BiomarkerSummary, LabRow } from "../types";

const PINNED_BIOMARKERS = [
  "LDL Cholesterol",
  "HDL Cholesterol",
  "Total Cholesterol",
  "Triglycerides",
  "Hemoglobin A1c",
  "Myeloperoxidase (MPO)",
  "PSA",
  "TSH",
  "Glucose",
  "Creatinine",
  "eGFR",
  "Vitamin D, 25-OH",
  "Ferritin",
  "LDL-P",
];

interface Props {
  selectedBiomarker: string;
  onSelectBiomarker: (name: string) => void;
  onOpenDoc: (id: number) => void;
}

function sourceLabel(src: string): { label: string; cls: string } {
  if (src === "apple_health_fhir") return { label: "FHIR", cls: "badge badge-fhir" };
  if (src === "ai_vision_pdf") return { label: "Vision OCR", cls: "badge badge-ocr" };
  return { label: "Text", cls: "badge" };
}

export const LabsPage: React.FC<Props> = ({
  selectedBiomarker,
  onSelectBiomarker,
  onOpenDoc,
}) => {
  const [biomarkers, setBiomarkers] = useState<BiomarkerSummary[]>([]);
  const [filterText, setFilterText] = useState("");
  const [abnormalOnly, setAbnormalOnly] = useState(false);
  const [rows, setRows] = useState<LabRow[]>([]);
  const [loadingSeries, setLoadingSeries] = useState(false);

  useEffect(() => {
    getBiomarkers("", false)
      .then(setBiomarkers)
      .catch(console.error);
  }, []);

  useEffect(() => {
    if (!selectedBiomarker) return;
    setLoadingSeries(true);
    getLabSeries(selectedBiomarker)
      .then((res) => setRows(res.rows))
      .catch(console.error)
      .finally(() => setLoadingSeries(false));
  }, [selectedBiomarker]);

  const filteredList = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    return biomarkers.filter((b) => {
      if (abnormalOnly && !b.has_abnormal) return false;
      if (q && !b.canonical_name.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [biomarkers, filterText, abnormalOnly]);

  const chartData = useMemo(
    () =>
      rows
        .filter((r) => r.value_num !== null && r.test_date)
        .map((r) => ({
          date: r.test_date!,
          value: r.value_num!,
          unit: r.unit ?? "",
          flag: r.flag,
          ref_text: r.ref_text,
        })),
    [rows]
  );

  const stats = useMemo(() => {
    const nums = rows.map((r) => r.value_num).filter((v): v is number => v !== null);
    const latest = rows[rows.length - 1];
    const refWithBounds = [...rows].reverse().find((r) => r.ref_low !== null && r.ref_high !== null);
    return {
      count: rows.length,
      latestText: latest ? `${latest.value_text ?? ""} ${latest.unit ?? ""}`.trim() : "—",
      latestDate: latest?.test_date ?? "",
      minVal: nums.length ? Math.min(...nums) : null,
      maxVal: nums.length ? Math.max(...nums) : null,
      refLow: refWithBounds?.ref_low ?? null,
      refHigh: refWithBounds?.ref_high ?? null,
      refText: [...rows].reverse().find((r) => r.ref_text)?.ref_text ?? null,
    };
  }, [rows]);

  return (
    <div>
      <div className="chip-row">
        {PINNED_BIOMARKERS.map((name) => (
          <button
            key={name}
            className={`chip ${selectedBiomarker === name ? "active" : ""}`}
            onClick={() => onSelectBiomarker(name)}
          >
            {name}
          </button>
        ))}
      </div>

      <div className="split-layout">
        <div className="card" style={{ padding: 14 }}>
          <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 10 }}>
            <input
              className="input"
              placeholder="Filter 251 biomarkers..."
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
            />
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "#475569", cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={abnormalOnly}
                onChange={(e) => setAbnormalOnly(e.target.checked)}
              />
              Show biomarkers with abnormal flags only
            </label>
          </div>

          <div className="list-scroll">
            {filteredList.map((b) => (
              <button
                key={b.canonical_name}
                className={`list-item ${selectedBiomarker === b.canonical_name ? "active" : ""}`}
                onClick={() => onSelectBiomarker(b.canonical_name)}
              >
                <div style={{ display: "flex", justifyContent: "space-between", gap: 8, width: "100%" }}>
                  <span style={{ fontWeight: 600, fontSize: 13 }}>{b.canonical_name}</span>
                  <span className="badge mono">{b.count}</span>
                </div>
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11, color: "#64748b", width: "100%" }}>
                  <span className="mono">
                    {b.latest_value} {b.latest_unit ?? ""}
                    {b.latest_flag ? <strong style={{ color: "#dc2626", marginLeft: 4 }}>({b.latest_flag})</strong> : null}
                  </span>
                  <span>{b.latest_date ?? ""}</span>
                </div>
              </button>
            ))}
            {filteredList.length === 0 ? <div className="empty-state">No matching biomarkers</div> : null}
          </div>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <div className="card">
            <div className="section-header">
              <div>
                <h2 className="section-title" style={{ fontSize: 18 }}>
                  {selectedBiomarker}
                </h2>
                <div style={{ fontSize: 12, color: "#64748b", marginTop: 2 }}>
                  {stats.refText ? `Reference: ${stats.refText}` : "Longitudinal lab history"}
                </div>
              </div>
              <div style={{ display: "flex", gap: 16, flexWrap: "wrap" }}>
                <div>
                  <div className="kpi-label">Latest</div>
                  <div className="mono" style={{ fontWeight: 700, fontSize: 16, color: "#0f766e" }}>
                    {stats.latestText}
                  </div>
                  <div style={{ fontSize: 11, color: "#64748b" }}>{stats.latestDate}</div>
                </div>
                <div>
                  <div className="kpi-label">Range</div>
                  <div className="mono" style={{ fontWeight: 700, fontSize: 16 }}>
                    {stats.minVal !== null ? `${stats.minVal} – ${stats.maxVal}` : "—"}
                  </div>
                  <div style={{ fontSize: 11, color: "#64748b" }}>{stats.count} readings</div>
                </div>
              </div>
            </div>

            {loadingSeries ? (
              <div className="empty-state">Loading series...</div>
            ) : chartData.length >= 2 ? (
              <div style={{ width: "100%", height: 290 }}>
                <ResponsiveContainer>
                  <LineChart data={chartData} margin={{ top: 12, right: 20, left: 4, bottom: 8 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                    <XAxis dataKey="date" tick={{ fontSize: 11, fill: "#64748b" }} />
                    <YAxis domain={["auto", "auto"]} tick={{ fontSize: 11, fill: "#64748b" }} />
                    <Tooltip
                      formatter={(val: unknown, _name: unknown, item: { payload?: { unit?: string; flag?: string } }) => [
                        `${val} ${item?.payload?.unit ?? ""}${item?.payload?.flag ? ` (${item.payload.flag})` : ""}`,
                        selectedBiomarker,
                      ]}
                    />
                    {stats.refLow !== null && stats.refHigh !== null && stats.refLow < stats.refHigh ? (
                      <ReferenceArea y1={stats.refLow} y2={stats.refHigh} fill="#10b981" fillOpacity={0.09} />
                    ) : null}
                    <Line
                      type="monotone"
                      dataKey="value"
                      stroke="#0f766e"
                      strokeWidth={2.5}
                      dot={(props: { cx?: number; cy?: number; payload?: { flag?: string | null }; index?: number }) => {
                        const isAbn = Boolean(props.payload?.flag);
                        return (
                          <circle
                            key={props.index}
                            cx={props.cx}
                            cy={props.cy}
                            r={isAbn ? 5.5 : 4}
                            fill={isAbn ? "#dc2626" : "#0f766e"}
                            stroke="#ffffff"
                            strokeWidth={1.5}
                          />
                        );
                      }}
                    />
                  </LineChart>
                </ResponsiveContainer>
              </div>
            ) : (
              <div className="empty-state">
                {chartData.length === 1
                  ? `Single numeric point (${chartData[0].value} ${chartData[0].unit} on ${chartData[0].date}).`
                  : "Qualitative / non-numeric test results shown in table below."}
              </div>
            )}
          </div>

          <div className="card">
            <div className="section-header">
              <h3 className="section-title">All Recorded Results ({rows.length})</h3>
            </div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Result</th>
                    <th>Reference</th>
                    <th>Flag</th>
                    <th>LOINC</th>
                    <th>Source</th>
                    <th>Document</th>
                  </tr>
                </thead>
                <tbody>
                  {[...rows].reverse().map((r) => {
                    const sl = sourceLabel(r.source_system);
                    return (
                      <tr key={r.id}>
                        <td className="mono" style={{ whiteSpace: "nowrap" }}>
                          {r.test_date ?? "—"}
                        </td>
                        <td className="mono" style={{ fontWeight: 600 }}>
                          {r.value_text} {r.unit ?? ""}
                        </td>
                        <td style={{ color: "#475569", fontSize: 12 }}>{r.ref_text ?? "—"}</td>
                        <td>
                          {r.flag ? <span className="badge badge-flag">{r.flag}</span> : "—"}
                        </td>
                        <td className="mono" style={{ fontSize: 12, color: "#64748b" }}>
                          {r.loinc_code ?? "—"}
                        </td>
                        <td>
                          <span className={sl.cls}>{sl.label}</span>
                        </td>
                        <td>
                          {r.document_id ? (
                            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                              <button
                                className="btn"
                                style={{ padding: "3px 8px", fontSize: 11 }}
                                onClick={() => onOpenDoc(r.document_id!)}
                              >
                                View
                              </button>
                              <a
                                href={`/api/documents/${r.document_id}/file`}
                                target="_blank"
                                rel="noreferrer"
                                title={r.filename ?? "Open PDF"}
                                style={{ color: "#0f766e", display: "inline-flex" }}
                              >
                                <ExternalLink size={14} />
                              </a>
                            </div>
                          ) : (
                            <span style={{ fontSize: 11, color: "#64748b" }}>Apple Health FHIR</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
