import React, { useEffect, useState } from "react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { getVitalMetrics, getVitalSeries, getWorkouts } from "../api";
import type { VitalMetricMeta, VitalsSeriesResponse, WorkoutsResponse } from "../types";

const QUICK_METRICS = [
  { id: "BloodPressure", label: "Blood Pressure" },
  { id: "RestingHeartRate", label: "Resting HR" },
  { id: "HeartRateVariabilitySDNN", label: "HRV (SDNN)" },
  { id: "BodyMass", label: "Weight" },
  { id: "VO2Max", label: "VO₂ Max" },
  { id: "StepCount", label: "Daily Steps" },
  { id: "SleepHours", label: "Sleep Hours" },
  { id: "OxygenSaturation", label: "Blood Oxygen" },
  { id: "HeartRate", label: "Heart Rate" },
];

const RANGES = [
  { id: "30d", label: "30D" },
  { id: "90d", label: "90D" },
  { id: "1y", label: "1Y" },
  { id: "3y", label: "3Y" },
  { id: "all", label: "All" },
];

interface Props {
  selectedMetric: string;
  onSelectMetric: (metric: string) => void;
}

export const VitalsPage: React.FC<Props> = ({ selectedMetric, onSelectMetric }) => {
  const [metrics, setMetrics] = useState<VitalMetricMeta[]>([]);
  const [range, setRange] = useState("1y");
  const [series, setSeries] = useState<VitalsSeriesResponse | null>(null);
  const [workouts, setWorkouts] = useState<WorkoutsResponse | null>(null);
  const [activityFilter, setActivityFilter] = useState("");
  const [yearFilter, setYearFilter] = useState("");

  useEffect(() => {
    getVitalMetrics().then(setMetrics).catch(console.error);
  }, []);

  useEffect(() => {
    getVitalSeries(selectedMetric, range).then(setSeries).catch(console.error);
  }, [selectedMetric, range]);

  useEffect(() => {
    getWorkouts(activityFilter, yearFilter, 120).then(setWorkouts).catch(console.error);
  }, [activityFilter, yearFilter]);

  const isBP = selectedMetric === "BloodPressure";

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
      <div className="card">
        <div className="chip-row">
          {QUICK_METRICS.map((m) => (
            <button
              key={m.id}
              className={`chip ${selectedMetric === m.id ? "active" : ""}`}
              onClick={() => onSelectMetric(m.id)}
            >
              {m.label}
            </button>
          ))}
        </div>

        <div className="section-header">
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <select
              className="select"
              value={selectedMetric}
              onChange={(e) => onSelectMetric(e.target.value)}
            >
              <option value="BloodPressure">Blood Pressure (Systolic / Diastolic)</option>
              {metrics.map((m) => (
                <option key={m.metric} value={m.metric}>
                  {m.metric} ({m.days}d · {m.unit ?? ""})
                </option>
              ))}
            </select>
            {series ? (
              <span className="badge badge-teal">
                {series.granularity === "day"
                  ? "Daily"
                  : series.granularity === "week"
                  ? "Weekly avg"
                  : "Monthly avg"}
              </span>
            ) : null}
          </div>

          <div style={{ display: "flex", gap: 4 }}>
            {RANGES.map((r) => (
              <button
                key={r.id}
                className={`chip ${range === r.id ? "active" : ""}`}
                onClick={() => setRange(r.id)}
              >
                {r.label}
              </button>
            ))}
          </div>
        </div>

        {series ? (
          <div className="kpi-grid" style={{ marginBottom: 12 }}>
            {isBP ? (
              <>
                <div className="card" style={{ padding: 12, boxShadow: "none", background: "#f8fafc" }}>
                  <div className="kpi-label">Avg Systolic / Diastolic</div>
                  <div className="kpi-value mono" style={{ fontSize: 20 }}>
                    {series.stats.avg_sys ?? "—"} / {series.stats.avg_dia ?? "—"} mmHg
                  </div>
                </div>
                <div className="card" style={{ padding: 12, boxShadow: "none", background: "#f8fafc" }}>
                  <div className="kpi-label">Systolic Range</div>
                  <div className="kpi-value mono" style={{ fontSize: 20 }}>
                    {series.stats.min_sys ?? "—"} – {series.stats.max_sys ?? "—"}
                  </div>
                </div>
                <div className="card" style={{ padding: 12, boxShadow: "none", background: "#f8fafc" }}>
                  <div className="kpi-label">Diastolic Range</div>
                  <div className="kpi-value mono" style={{ fontSize: 20 }}>
                    {series.stats.min_dia ?? "—"} – {series.stats.max_dia ?? "—"}
                  </div>
                </div>
                <div className="card" style={{ padding: 12, boxShadow: "none", background: "#f8fafc" }}>
                  <div className="kpi-label">Logged Days</div>
                  <div className="kpi-value mono" style={{ fontSize: 20 }}>
                    {series.stats.days_count ?? 0}
                  </div>
                </div>
              </>
            ) : (
              <>
                <div className="card" style={{ padding: 12, boxShadow: "none", background: "#f8fafc" }}>
                  <div className="kpi-label">Latest ({series.stats.latest_day ?? ""})</div>
                  <div className="kpi-value mono" style={{ fontSize: 20, color: "#0f766e" }}>
                    {series.stats.latest_val ?? "—"} {series.unit ?? ""}
                  </div>
                </div>
                <div className="card" style={{ padding: 12, boxShadow: "none", background: "#f8fafc" }}>
                  <div className="kpi-label">Period Average</div>
                  <div className="kpi-value mono" style={{ fontSize: 20 }}>
                    {series.stats.avg_val ?? "—"} {series.unit ?? ""}
                  </div>
                </div>
                <div className="card" style={{ padding: 12, boxShadow: "none", background: "#f8fafc" }}>
                  <div className="kpi-label">Min / Max</div>
                  <div className="kpi-value mono" style={{ fontSize: 20 }}>
                    {series.stats.min_val ?? "—"} – {series.stats.max_val ?? "—"}
                  </div>
                </div>
                <div className="card" style={{ padding: 12, boxShadow: "none", background: "#f8fafc" }}>
                  <div className="kpi-label">Days in Range</div>
                  <div className="kpi-value mono" style={{ fontSize: 20 }}>
                    {series.stats.days_count ?? 0}
                  </div>
                </div>
              </>
            )}
          </div>
        ) : null}

        {series && series.points.length > 0 ? (
          <div style={{ width: "100%", height: 320 }}>
            <ResponsiveContainer>
              {isBP ? (
                <LineChart data={series.points} margin={{ top: 10, right: 20, left: 0, bottom: 8 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                  <XAxis dataKey="day" tick={{ fontSize: 11, fill: "#64748b" }} />
                  <YAxis domain={[40, "auto"]} tick={{ fontSize: 11, fill: "#64748b" }} />
                  <Tooltip />
                  <Legend />
                  <Line type="monotone" dataKey="systolic_avg" name="Systolic (mmHg)" stroke="#dc2626" strokeWidth={2} dot={{ r: 2.5 }} />
                  <Line type="monotone" dataKey="diastolic_avg" name="Diastolic (mmHg)" stroke="#2563eb" strokeWidth={2} dot={{ r: 2.5 }} />
                </LineChart>
              ) : (
                <AreaChart data={series.points} margin={{ top: 10, right: 20, left: 0, bottom: 8 }}>
                  <defs>
                    <linearGradient id="tealGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#0f766e" stopOpacity={0.28} />
                      <stop offset="95%" stopColor="#0f766e" stopOpacity={0.02} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                  <XAxis dataKey="day" tick={{ fontSize: 11, fill: "#64748b" }} />
                  <YAxis domain={["auto", "auto"]} tick={{ fontSize: 11, fill: "#64748b" }} />
                  <Tooltip
                    formatter={(val: unknown) => [`${val} ${series.unit ?? ""}`, series.metric]}
                  />
                  <Area
                    type="monotone"
                    dataKey="value"
                    stroke="#0f766e"
                    strokeWidth={2}
                    fill="url(#tealGrad)"
                  />
                </AreaChart>
              )}
            </ResponsiveContainer>
          </div>
        ) : (
          <div className="empty-state">No data points for this metric/range.</div>
        )}
      </div>

      <div className="card">
        <div className="section-header">
          <div>
            <h2 className="section-title">Workouts History</h2>
            {workouts ? (
              <div style={{ fontSize: 12, color: "#64748b", marginTop: 2 }}>
                {workouts.summary.count.toLocaleString()} sessions ·{" "}
                {(workouts.summary.total_miles ?? 0).toLocaleString()} miles ·{" "}
                {(workouts.summary.total_hours ?? 0).toLocaleString()} hours
              </div>
            ) : null}
          </div>

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <select
              className="select"
              value={activityFilter}
              onChange={(e) => setActivityFilter(e.target.value)}
            >
              <option value="">All Activities</option>
              {workouts?.activities.map((a) => (
                <option key={a.activity_type} value={a.activity_type}>
                  {a.activity_type} ({a.count})
                </option>
              ))}
            </select>

            <select
              className="select"
              value={yearFilter}
              onChange={(e) => setYearFilter(e.target.value)}
            >
              <option value="">All Years</option>
              {workouts?.years.map((y) => (
                <option key={y} value={y}>
                  {y}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="table-wrap" style={{ maxHeight: 420, overflowY: "auto" }}>
          <table>
            <thead>
              <tr>
                <th>Date</th>
                <th>Activity</th>
                <th>Duration</th>
                <th>Distance</th>
                <th>Calories</th>
                <th>Avg HR</th>
                <th>Source</th>
              </tr>
            </thead>
            <tbody>
              {workouts?.rows.map((w) => (
                <tr key={w.id}>
                  <td className="mono" style={{ whiteSpace: "nowrap" }}>
                    {w.workout_date}
                  </td>
                  <td style={{ fontWeight: 600 }}>{w.activity_type}</td>
                  <td className="mono">{w.duration_min != null ? `${w.duration_min} min` : "—"}</td>
                  <td className="mono">{w.distance_miles != null ? `${w.distance_miles} mi` : "—"}</td>
                  <td className="mono">{w.calories != null ? `${w.calories} kcal` : "—"}</td>
                  <td className="mono">{w.avg_hr != null ? `${w.avg_hr} bpm` : "—"}</td>
                  <td>
                    <span className="badge">{w.source_system}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
