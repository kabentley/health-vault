import { spawn } from "node:child_process";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { getDbPath, withDb } from "./db.js";
import { importPdfBuffer, MAX_PDF_BYTES, type ImportTarget } from "./importPdf.js";

interface SyncState {
  running: boolean;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastExitCode: number | null;
  lastOutput: string;
}

const syncState: SyncState = {
  running: false,
  lastStartedAt: null,
  lastFinishedAt: null,
  lastExitCode: null,
  lastOutput: "",
};

const CUMULATIVE_METRICS = new Set([
  "StepCount",
  "DistanceWalkingRunning",
  "DistanceCycling",
  "ActiveEnergyBurned",
  "BasalEnergyBurned",
  "FlightsClimbed",
  "AppleExerciseTime",
  "AppleStandTime",
  "TimeInDaylight",
]);

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function clampInt(raw: string | null, def: number, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function getRangeCutoff(range: string | null): string | null {
  const now = new Date();
  const daysMap: Record<string, number> = {
    "30d": 30,
    "90d": 90,
    "1y": 365,
    "3y": 365 * 3,
  };
  const d = range ? daysMap[range.toLowerCase()] : undefined;
  if (!d) return null;
  const cutoff = new Date(now.getTime() - d * 86_400_000);
  return cutoff.toISOString().slice(0, 10);
}

function mimeForExt(ext: string): string {
  switch (ext.toLowerCase()) {
    case ".pdf":
      return "application/pdf";
    case ".docx":
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    case ".txt":
    case ".md":
      return "text/plain; charset=utf-8";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    default:
      return "application/octet-stream";
  }
}

export function handleApiRequest(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
  const pathname = url.pathname;
  if (!pathname.startsWith("/api/")) return false;

  if (pathname === "/api/sync" && req.method === "POST") {
    if (syncState.running) {
      sendJson(res, 409, { error: "Sync is already running", status: syncState });
      return true;
    }
    const vaultDir = path.dirname(getDbPath());
    const syncScript = path.join(vaultDir, "sync_all.ps1");
    if (!fs.existsSync(syncScript)) {
      sendJson(res, 404, { error: `sync_all.ps1 not found at ${syncScript}` });
      return true;
    }

    syncState.running = true;
    syncState.lastStartedAt = new Date().toISOString();
    syncState.lastExitCode = null;
    syncState.lastOutput = "";

    const chunks: string[] = [];
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", syncScript],
      { cwd: vaultDir, windowsHide: true }
    );
    child.stdout.on("data", (d: Buffer) => {
      chunks.push(d.toString("utf-8"));
      syncState.lastOutput = chunks.join("").slice(-4000);
    });
    child.stderr.on("data", (d: Buffer) => {
      chunks.push(d.toString("utf-8"));
      syncState.lastOutput = chunks.join("").slice(-4000);
    });
    child.on("error", (err) => {
      syncState.running = false;
      syncState.lastFinishedAt = new Date().toISOString();
      syncState.lastExitCode = -1;
      syncState.lastOutput = String(err);
    });
    child.on("close", (code) => {
      syncState.running = false;
      syncState.lastFinishedAt = new Date().toISOString();
      syncState.lastExitCode = code ?? 0;
      syncState.lastOutput = chunks.join("").slice(-4000);
    });

    sendJson(res, 202, { ok: true, started: true, status: syncState });
    return true;
  }

  if (pathname === "/api/sync/status" && req.method === "GET") {
    sendJson(res, 200, syncState);
    return true;
  }

  if (pathname === "/api/import/pdf" && req.method === "POST") {
    if (syncState.running) {
      sendJson(res, 409, {
        ok: false,
        error: "Sync is currently running. Please wait for it to finish before importing.",
      });
      return true;
    }

    const filename = url.searchParams.get("filename") || "document.pdf";
    const target: ImportTarget = url.searchParams.get("target") === "quest" ? "quest" : "manual";
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let tooLarge = false;

    req.on("data", (chunk: Buffer) => {
      if (tooLarge) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_PDF_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        if (!res.writableEnded) {
          sendJson(res, 413, { ok: false, error: "PDF exceeds 100 MB limit." });
        }
        return;
      }
      chunks.push(chunk);
    });

    req.on("error", () => {
      if (!res.writableEnded) {
        sendJson(res, 500, { ok: false, error: "Upload stream failed" });
      }
    });

    req.on("end", () => {
      if (tooLarge || res.writableEnded) return;
      try {
        const result = importPdfBuffer(filename, Buffer.concat(chunks), target);
        sendJson(res, result.status === "error" ? 400 : 200, {
          ok: result.status !== "error",
          ...result,
        });
      } catch (err) {
        sendJson(res, 500, {
          ok: false,
          status: "error",
          filename,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });

    return true;
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    sendJson(res, 405, { error: "Method not allowed (read-only server)" });
    return true;
  }

  try {
    if (pathname === "/api/overview") {
      const data = withDb((db) => {
        const docsTotal = (db.prepare("SELECT COUNT(*) AS c FROM documents").get() as { c: number }).c;
        const labsTotal = (db.prepare("SELECT COUNT(*) AS c FROM lab_results").get() as { c: number }).c;
        const distinctBiomarkers = (
          db.prepare("SELECT COUNT(DISTINCT canonical_name) AS c FROM lab_results").get() as { c: number }
        ).c;
        const abnormalLabsCount = (
          db
            .prepare("SELECT COUNT(*) AS c FROM lab_results WHERE flag IS NOT NULL AND TRIM(flag) != ''")
            .get() as { c: number }
        ).c;
        const eventsTotal = (db.prepare("SELECT COUNT(*) AS c FROM events").get() as { c: number }).c;
        const ecgCount = (
          db.prepare("SELECT COUNT(*) AS c FROM events WHERE category = 'ecg'").get() as { c: number }
        ).c;
        const medicationsTotal = (
          db.prepare("SELECT COUNT(*) AS c FROM medications").get() as { c: number }
        ).c;
        const immunizationsTotal = (
          db.prepare("SELECT COUNT(*) AS c FROM immunizations").get() as { c: number }
        ).c;
        const workoutsTotal = (db.prepare("SELECT COUNT(*) AS c FROM workouts").get() as { c: number }).c;
        const ahMetricsCount = (
          db.prepare("SELECT COUNT(DISTINCT metric) AS c FROM apple_health_daily").get() as { c: number }
        ).c;

        const latestMetric = (metric: string) =>
          db
            .prepare(
              "SELECT metric, day, unit, val_avg, val_min, val_max, val_sum FROM apple_health_daily WHERE metric = ? ORDER BY day DESC LIMIT 1"
            )
            .get(metric) ?? null;

        const bpRecent = db
          .prepare(
            `SELECT
              ROUND(AVG(CASE WHEN metric = 'BloodPressureSystolic' THEN val_avg END), 1) AS avg_sys,
              ROUND(AVG(CASE WHEN metric = 'BloodPressureDiastolic' THEN val_avg END), 1) AS avg_dia,
              COUNT(DISTINCT day) AS days,
              MAX(day) AS last_day
             FROM apple_health_daily
             WHERE metric IN ('BloodPressureSystolic', 'BloodPressureDiastolic')
               AND day >= date((SELECT COALESCE(MAX(day), '2026-01-01') FROM apple_health_daily WHERE metric = 'BloodPressureSystolic'), '-90 days')`
          )
          .get();

        const recentAbnormals = db
          .prepare(
            `SELECT l.id, l.test_date, l.canonical_name, l.value_text, l.unit, l.ref_text, l.flag,
                    l.source_system, l.document_id, d.filename
             FROM lab_results l
             LEFT JOIN documents d ON d.id = l.document_id
             WHERE l.flag IS NOT NULL AND TRIM(l.flag) != ''
             ORDER BY COALESCE(l.test_date, '0000') DESC, l.id DESC
             LIMIT 15`
          )
          .all();

        const recentClinicalDocs = db
          .prepare(
            `SELECT id, doc_date, doc_type, provider, facility, filename, page_count, summary
             FROM documents
             WHERE category = 'clinical'
             ORDER BY COALESCE(doc_date, '0000') DESC, id DESC
             LIMIT 10`
          )
          .all();

        const docBreakdown = db
          .prepare("SELECT category, COUNT(*) AS count FROM documents GROUP BY category ORDER BY count DESC")
          .all();

        return {
          dbPath: getDbPath(),
          counts: {
            documents: docsTotal,
            lab_results: labsTotal,
            distinct_biomarkers: distinctBiomarkers,
            abnormal_labs: abnormalLabsCount,
            events: eventsTotal,
            ecg_count: ecgCount,
            medications: medicationsTotal,
            immunizations: immunizationsTotal,
            workouts: workoutsTotal,
            apple_health_metrics: ahMetricsCount,
          },
          latestVitals: {
            restingHeartRate: latestMetric("RestingHeartRate"),
            hrv: latestMetric("HeartRateVariabilitySDNN"),
            bodyMass: latestMetric("BodyMass"),
            vo2Max: latestMetric("VO2Max"),
            sleepHours: latestMetric("SleepHours"),
            bloodPressure90d: bpRecent,
          },
          recentAbnormals,
          recentClinicalDocs,
          docBreakdown,
        };
      });
      sendJson(res, 200, data);
      return true;
    }

    if (pathname === "/api/labs/biomarkers") {
      const q = (url.searchParams.get("q") || "").trim().toLowerCase();
      const abnormalOnly = url.searchParams.get("abnormalOnly") === "true";
      const rows = withDb((db) => {
        const list = db
          .prepare(
            `SELECT
               canonical_name,
               COUNT(*) AS count,
               MIN(test_date) AS min_date,
               MAX(test_date) AS max_date,
               MAX(CASE WHEN flag IS NOT NULL AND TRIM(flag) != '' THEN 1 ELSE 0 END) AS has_abnormal
             FROM lab_results
             GROUP BY canonical_name
             ORDER BY count DESC, canonical_name ASC`
          )
          .all() as Array<{
          canonical_name: string;
          count: number;
          min_date: string | null;
          max_date: string | null;
          has_abnormal: number;
        }>;

        const latestStmt = db.prepare(
          `SELECT test_date, value_text, unit, flag, ref_text
           FROM lab_results
           WHERE canonical_name = ?
           ORDER BY COALESCE(test_date, '0000') DESC, id DESC
           LIMIT 1`
        );

        return list
          .filter((item) => {
            if (abnormalOnly && !item.has_abnormal) return false;
            if (q && !item.canonical_name.toLowerCase().includes(q)) return false;
            return true;
          })
          .map((item) => {
            const latest = latestStmt.get(item.canonical_name) as
              | {
                  test_date: string | null;
                  value_text: string | null;
                  unit: string | null;
                  flag: string | null;
                  ref_text: string | null;
                }
              | undefined;
            return {
              ...item,
              has_abnormal: Boolean(item.has_abnormal),
              latest_date: latest?.test_date ?? null,
              latest_value: latest?.value_text ?? null,
              latest_unit: latest?.unit ?? null,
              latest_flag: latest?.flag ?? null,
              latest_ref: latest?.ref_text ?? null,
            };
          });
      });
      sendJson(res, 200, rows);
      return true;
    }

    if (pathname === "/api/labs/series") {
      const name = (url.searchParams.get("name") || "").trim();
      if (!name) {
        sendJson(res, 400, { error: "Missing 'name' query parameter" });
        return true;
      }
      const data = withDb((db) => {
        const rows = db
          .prepare(
            `SELECT l.id, l.test_date, l.canonical_name, l.raw_name, l.value_num, l.value_text,
                    l.unit, l.ref_low, l.ref_high, l.ref_text, l.flag, l.loinc_code,
                    l.source_system, l.document_id, l.page_num, l.notes, d.filename
             FROM lab_results l
             LEFT JOIN documents d ON d.id = l.document_id
             WHERE l.canonical_name = ?
             ORDER BY COALESCE(l.test_date, '0000') ASC, l.id ASC`
          )
          .all(name);
        return { canonical_name: name, rows };
      });
      sendJson(res, 200, data);
      return true;
    }

    if (pathname === "/api/vitals/metrics") {
      const rows = withDb((db) => {
        const metrics = db
          .prepare(
            `SELECT metric, COUNT(*) AS days, MIN(day) AS min_day, MAX(day) AS max_day, MAX(unit) AS unit
             FROM apple_health_daily
             GROUP BY metric
             ORDER BY days DESC, metric ASC`
          )
          .all() as Array<{
          metric: string;
          days: number;
          min_day: string;
          max_day: string;
          unit: string | null;
        }>;
        const latestStmt = db.prepare(
          "SELECT day, val_avg, val_sum FROM apple_health_daily WHERE metric = ? ORDER BY day DESC LIMIT 1"
        );
        return metrics.map((m) => {
          const lat = latestStmt.get(m.metric) as
            | { day: string; val_avg: number | null; val_sum: number | null }
            | undefined;
          const isCum = CUMULATIVE_METRICS.has(m.metric);
          return {
            ...m,
            is_cumulative: isCum,
            latest_day: lat?.day ?? null,
            latest_value: isCum ? (lat?.val_sum ?? lat?.val_avg ?? null) : (lat?.val_avg ?? null),
          };
        });
      });
      sendJson(res, 200, rows);
      return true;
    }

    if (pathname === "/api/vitals/series") {
      const metric = (url.searchParams.get("metric") || "BloodPressure").trim();
      const range = url.searchParams.get("range") || "1y";
      const cutoff = getRangeCutoff(range);

      const data = withDb((db) => {
        if (metric === "BloodPressure") {
          const where = cutoff ? "AND day >= ?" : "";
          const params = cutoff ? [cutoff] : [];
          const rawRows = db
            .prepare(
              `SELECT
                 day,
                 ROUND(AVG(CASE WHEN metric = 'BloodPressureSystolic' THEN val_avg END), 1) AS systolic_avg,
                 MIN(CASE WHEN metric = 'BloodPressureSystolic' THEN val_min END) AS systolic_min,
                 MAX(CASE WHEN metric = 'BloodPressureSystolic' THEN val_max END) AS systolic_max,
                 ROUND(AVG(CASE WHEN metric = 'BloodPressureDiastolic' THEN val_avg END), 1) AS diastolic_avg,
                 MIN(CASE WHEN metric = 'BloodPressureDiastolic' THEN val_min END) AS diastolic_min,
                 MAX(CASE WHEN metric = 'BloodPressureDiastolic' THEN val_max END) AS diastolic_max
               FROM apple_health_daily
               WHERE metric IN ('BloodPressureSystolic', 'BloodPressureDiastolic') ${where}
               GROUP BY day
               ORDER BY day ASC`
            )
            .all(...params) as Array<Record<string, unknown>>;

          const stats = db
            .prepare(
              `SELECT
                 COUNT(DISTINCT day) AS days_count,
                 ROUND(AVG(CASE WHEN metric = 'BloodPressureSystolic' THEN val_avg END), 1) AS avg_sys,
                 ROUND(AVG(CASE WHEN metric = 'BloodPressureDiastolic' THEN val_avg END), 1) AS avg_dia,
                 MIN(CASE WHEN metric = 'BloodPressureSystolic' THEN val_min END) AS min_sys,
                 MAX(CASE WHEN metric = 'BloodPressureSystolic' THEN val_max END) AS max_sys,
                 MIN(CASE WHEN metric = 'BloodPressureDiastolic' THEN val_min END) AS min_dia,
                 MAX(CASE WHEN metric = 'BloodPressureDiastolic' THEN val_max END) AS max_dia
               FROM apple_health_daily
               WHERE metric IN ('BloodPressureSystolic', 'BloodPressureDiastolic') ${where}`
            )
            .get(...params);

          return {
            metric: "BloodPressure",
            unit: "mmHg",
            granularity: "day",
            is_cumulative: false,
            stats,
            points: rawRows,
          };
        }

        const isCum = CUMULATIVE_METRICS.has(metric);
        const valCol = isCum ? "val_sum" : "val_avg";
        const where = cutoff ? "AND day >= ?" : "";
        const params = cutoff ? [metric, cutoff] : [metric];

        const countRow = db
          .prepare(`SELECT COUNT(*) AS cnt, MAX(unit) AS unit FROM apple_health_daily WHERE metric = ? ${where}`)
          .get(...params) as { cnt: number; unit: string | null };

        let granularity: "day" | "week" | "month" = "day";
        let points: Array<Record<string, unknown>>;

        if (countRow.cnt > 1200) {
          granularity = "month";
          points = db
            .prepare(
              `SELECT
                 substr(day, 1, 7) AS day,
                 ROUND(AVG(${valCol}), 2) AS value,
                 ROUND(MIN(val_min), 2) AS val_min,
                 ROUND(MAX(val_max), 2) AS val_max,
                 COUNT(*) AS days_in_bucket
               FROM apple_health_daily
               WHERE metric = ? ${where}
               GROUP BY substr(day, 1, 7)
               ORDER BY day ASC`
            )
            .all(...params) as Array<Record<string, unknown>>;
        } else if (countRow.cnt > 420) {
          granularity = "week";
          points = db
            .prepare(
              `SELECT
                 MIN(day) AS day,
                 ROUND(AVG(${valCol}), 2) AS value,
                 ROUND(MIN(val_min), 2) AS val_min,
                 ROUND(MAX(val_max), 2) AS val_max,
                 COUNT(*) AS days_in_bucket
               FROM apple_health_daily
               WHERE metric = ? ${where}
               GROUP BY strftime('%Y-W%W', day)
               ORDER BY day ASC`
            )
            .all(...params) as Array<Record<string, unknown>>;
        } else {
          points = db
            .prepare(
              `SELECT
                 day,
                 ROUND(${valCol}, 2) AS value,
                 ROUND(val_min, 2) AS val_min,
                 ROUND(val_max, 2) AS val_max,
                 sample_count
               FROM apple_health_daily
               WHERE metric = ? ${where}
               ORDER BY day ASC`
            )
            .all(...params) as Array<Record<string, unknown>>;
        }

        const stats = db
          .prepare(
            `SELECT
               COUNT(*) AS days_count,
               ROUND(AVG(${valCol}), 2) AS avg_val,
               ROUND(MIN(${isCum ? "val_sum" : "val_min"}), 2) AS min_val,
               ROUND(MAX(${isCum ? "val_sum" : "val_max"}), 2) AS max_val
             FROM apple_health_daily
             WHERE metric = ? ${where}`
          )
          .get(...params) as Record<string, unknown>;

        const latest = db
          .prepare(
            `SELECT day, ROUND(${valCol}, 2) AS value
             FROM apple_health_daily
             WHERE metric = ?
             ORDER BY day DESC
             LIMIT 1`
          )
          .get(metric) as { day: string; value: number } | undefined;

        return {
          metric,
          unit: countRow.unit,
          granularity,
          is_cumulative: isCum,
          stats: { ...stats, latest_day: latest?.day ?? null, latest_val: latest?.value ?? null },
          points,
        };
      });
      sendJson(res, 200, data);
      return true;
    }

    if (pathname === "/api/workouts") {
      const activity = (url.searchParams.get("activity") || "").trim();
      const year = (url.searchParams.get("year") || "").trim();
      const limit = clampInt(url.searchParams.get("limit"), 100, 1, 500);

      const data = withDb((db) => {
        const clauses: string[] = ["1=1"];
        const params: string[] = [];
        if (activity) {
          clauses.push("activity_type = ?");
          params.push(activity);
        }
        if (year) {
          clauses.push("workout_date LIKE ?");
          params.push(`${year}%`);
        }
        const whereSql = clauses.join(" AND ");

        const summary = db
          .prepare(
            `SELECT COUNT(*) AS count,
                    ROUND(SUM(COALESCE(distance_miles, 0)), 1) AS total_miles,
                    ROUND(SUM(COALESCE(duration_min, 0)) / 60.0, 1) AS total_hours,
                    ROUND(SUM(COALESCE(calories, 0)), 0) AS total_calories
             FROM workouts WHERE ${whereSql}`
          )
          .get(...params);

        const rows = db
          .prepare(
            `SELECT id, workout_date, activity_type, duration_min, distance_miles, calories, avg_hr, source_system
             FROM workouts
             WHERE ${whereSql}
             ORDER BY workout_date DESC
             LIMIT ?`
          )
          .all(...params, limit);

        const activities = db
          .prepare("SELECT activity_type, COUNT(*) AS count FROM workouts GROUP BY activity_type ORDER BY count DESC")
          .all();

        const years = db
          .prepare("SELECT DISTINCT substr(workout_date, 1, 4) AS yr FROM workouts ORDER BY yr DESC")
          .all();

        return { summary, rows, activities, years: (years as Array<{ yr: string }>).map((r) => r.yr) };
      });
      sendJson(res, 200, data);
      return true;
    }

    if (pathname === "/api/documents") {
      const q = (url.searchParams.get("q") || "").trim();
      const category = (url.searchParams.get("category") || "all").trim();
      const docType = (url.searchParams.get("doc_type") || "").trim();
      const limit = clampInt(url.searchParams.get("limit"), 100, 1, 500);

      const data = withDb((db) => {
        const clauses: string[] = [];
        const params: (string | number)[] = [];
        if (category && category !== "all") {
          clauses.push("d.category = ?");
          params.push(category);
        }
        if (docType) {
          clauses.push("d.doc_type = ?");
          params.push(docType);
        }
        const extraWhere = clauses.length > 0 ? " AND " + clauses.join(" AND ") : "";

        let rows: Array<Record<string, unknown>>;
        if (q) {
          const tokens = q.match(/[A-Za-z0-9_.-]+/g) || [];
          if (tokens.length > 0) {
            const ftsExpr = tokens.map((t) => `"${t}"`).join(" ");
            rows = db
              .prepare(
                `SELECT d.id, d.doc_date, d.category, d.doc_type, d.provider, d.facility,
                        d.filename, d.file_ext, d.page_count, d.extraction_status, d.summary,
                        snippet(documents_fts, 6, '[[', ']]', '...', 24) AS match_snippet
                 FROM documents_fts
                 JOIN documents d ON d.id = documents_fts.rowid
                 WHERE documents_fts MATCH ? ${extraWhere}
                 ORDER BY bm25(documents_fts), COALESCE(d.doc_date, '0000') DESC
                 LIMIT ?`
              )
              .all(ftsExpr, ...params, limit) as Array<Record<string, unknown>>;
          } else {
            rows = [];
          }
        } else {
          rows = db
            .prepare(
              `SELECT d.id, d.doc_date, d.category, d.doc_type, d.provider, d.facility,
                      d.filename, d.file_ext, d.page_count, d.extraction_status, d.summary,
                      d.summary AS match_snippet
               FROM documents d
               WHERE 1=1 ${extraWhere}
               ORDER BY COALESCE(d.doc_date, '0000') DESC, d.id DESC
               LIMIT ?`
            )
            .all(...params, limit) as Array<Record<string, unknown>>;
        }

        const docTypes = db
          .prepare("SELECT doc_type, COUNT(*) AS count FROM documents GROUP BY doc_type ORDER BY count DESC")
          .all();

        return { rows, docTypes };
      });
      sendJson(res, 200, data);
      return true;
    }

    const docFileMatch = /^\/api\/documents\/(\d+)\/file$/.exec(pathname);
    if (docFileMatch) {
      const id = Number(docFileMatch[1]);
      const doc = withDb(
        (db) =>
          db
            .prepare("SELECT filename, file_ext, source_path FROM documents WHERE id = ?")
            .get(id) as { filename: string; file_ext: string; source_path: string } | undefined
      );
      if (!doc || !doc.source_path || !fs.existsSync(doc.source_path)) {
        sendJson(res, 404, { error: "Source file not found" });
        return true;
      }
      const stat = fs.statSync(doc.source_path);
      if (!stat.isFile()) {
        sendJson(res, 404, { error: "Not a file" });
        return true;
      }
      const mime = mimeForExt(doc.file_ext || path.extname(doc.source_path));
      const safeName = doc.filename.replace(/["\r\n]/g, "_");
      res.writeHead(200, {
        "Content-Type": mime,
        "Content-Length": stat.size,
        "Content-Disposition": `inline; filename="${safeName}"`,
      });
      if (req.method === "HEAD") {
        res.end();
      } else {
        fs.createReadStream(doc.source_path).pipe(res);
      }
      return true;
    }

    const docDetailMatch = /^\/api\/documents\/(\d+)$/.exec(pathname);
    if (docDetailMatch) {
      const id = Number(docDetailMatch[1]);
      const data = withDb((db) => {
        const doc = db.prepare("SELECT * FROM documents WHERE id = ?").get(id);
        if (!doc) return null;
        const labs = db
          .prepare(
            `SELECT id, test_date, canonical_name, raw_name, value_text, unit, ref_text, flag, page_num
             FROM lab_results
             WHERE document_id = ?
             ORDER BY page_num ASC, id ASC`
          )
          .all(id);
        const events = db
          .prepare(
            "SELECT id, event_date, category, title, findings FROM events WHERE document_id = ? ORDER BY id ASC"
          )
          .all(id);
        return { doc, labs, events };
      });
      if (!data) {
        sendJson(res, 404, { error: "Document not found" });
        return true;
      }
      sendJson(res, 200, data);
      return true;
    }

    if (pathname === "/api/timeline") {
      const category = (url.searchParams.get("category") || "").trim();
      const q = (url.searchParams.get("q") || "").trim().toLowerCase();
      const limit = clampInt(url.searchParams.get("limit"), 250, 1, 1000);

      const data = withDb((db) => {
        const clauses: string[] = ["1=1"];
        const params: (string | number)[] = [];
        if (category) {
          clauses.push("e.category = ?");
          params.push(category);
        }
        if (q) {
          clauses.push("(LOWER(e.title) LIKE ? OR LOWER(COALESCE(e.findings, '')) LIKE ? OR LOWER(COALESCE(e.provider, '')) LIKE ?)");
          const like = `%${q}%`;
          params.push(like, like, like);
        }

        const events = db
          .prepare(
            `SELECT e.id, e.event_date, e.category, e.title, e.provider, e.facility, e.findings,
                    e.document_id, d.filename
             FROM events e
             LEFT JOIN documents d ON d.id = e.document_id
             WHERE ${clauses.join(" AND ")}
             ORDER BY COALESCE(e.event_date, '0000') DESC, e.id DESC
             LIMIT ?`
          )
          .all(...params, limit);

        const categories = db
          .prepare("SELECT category, COUNT(*) AS count FROM events GROUP BY category ORDER BY count DESC")
          .all();

        const medications = db
          .prepare(
            `SELECT m.id, m.name, m.dosage, m.status, m.start_date, m.prescriber, m.source_system,
                    m.document_id, d.filename
             FROM medications m
             LEFT JOIN documents d ON d.id = m.document_id
             ORDER BY COALESCE(m.start_date, '0000') DESC, m.id DESC`
          )
          .all();

        const immunizations = db
          .prepare(
            "SELECT id, vaccine_name, admin_date, source_system FROM immunizations ORDER BY COALESCE(admin_date, '0000') DESC"
          )
          .all();

        return { events, categories, medications, immunizations };
      });
      sendJson(res, 200, data);
      return true;
    }

    if (pathname === "/api/doctor-prep") {
      const CORE_LABS = [
        "Total Cholesterol",
        "LDL Cholesterol",
        "HDL Cholesterol",
        "Triglycerides",
        "LDL-P",
        "Hemoglobin A1c",
        "Glucose",
        "Myeloperoxidase (MPO)",
        "PSA",
        "TSH",
        "Creatinine",
        "eGFR",
        "Vitamin D, 25-OH",
        "Ferritin",
        "Hemoglobin",
        "Platelets",
      ];

      const data = withDb((db) => {
        const latestMetric = (metric: string) =>
          db
            .prepare(
              "SELECT metric, day, unit, val_avg FROM apple_health_daily WHERE metric = ? ORDER BY day DESC LIMIT 1"
            )
            .get(metric) as { metric: string; day: string; unit: string | null; val_avg: number | null } | undefined;

        const bp90d = db
          .prepare(
            `SELECT
               ROUND(AVG(CASE WHEN metric = 'BloodPressureSystolic' THEN val_avg END), 1) AS avg_sys,
               ROUND(AVG(CASE WHEN metric = 'BloodPressureDiastolic' THEN val_avg END), 1) AS avg_dia,
               MIN(CASE WHEN metric = 'BloodPressureSystolic' THEN val_min END) AS min_sys,
               MAX(CASE WHEN metric = 'BloodPressureSystolic' THEN val_max END) AS max_sys,
               MIN(CASE WHEN metric = 'BloodPressureDiastolic' THEN val_min END) AS min_dia,
               MAX(CASE WHEN metric = 'BloodPressureDiastolic' THEN val_max END) AS max_dia,
               COUNT(DISTINCT day) AS days,
               MAX(day) AS last_day
             FROM apple_health_daily
             WHERE metric IN ('BloodPressureSystolic', 'BloodPressureDiastolic')
               AND day >= date((SELECT COALESCE(MAX(day), '2026-01-01') FROM apple_health_daily WHERE metric = 'BloodPressureSystolic'), '-90 days')`
          )
          .get();

        const sleep30d = db
          .prepare(
            `SELECT ROUND(AVG(val_avg), 2) AS avg_hours, COUNT(*) AS days, MAX(day) AS last_day
             FROM apple_health_daily
             WHERE metric = 'SleepHours'
               AND day >= date((SELECT COALESCE(MAX(day), '2026-01-01') FROM apple_health_daily WHERE metric = 'SleepHours'), '-30 days')`
          )
          .get();

        const weightLatest = latestMetric("BodyMass");
        const weight1yAgo = db
          .prepare(
            `SELECT day, val_avg FROM apple_health_daily
             WHERE metric = 'BodyMass'
               AND day <= date((SELECT COALESCE(MAX(day), '2026-01-01') FROM apple_health_daily WHERE metric = 'BodyMass'), '-365 days')
             ORDER BY day DESC LIMIT 1`
          )
          .get() as { day: string; val_avg: number | null } | undefined;

        const labStmt = db.prepare(
          `SELECT test_date, value_text, unit, ref_text, flag, source_system
           FROM lab_results
           WHERE canonical_name = ?
           ORDER BY COALESCE(test_date, '0000') DESC, id DESC
           LIMIT 5`
        );
        const keyLabMatrix = CORE_LABS.map((name) => {
          const readings = labStmt.all(name) as Array<{
            test_date: string | null;
            value_text: string | null;
            unit: string | null;
            ref_text: string | null;
            flag: string | null;
            source_system: string;
          }>;
          return { canonical_name: name, readings };
        }).filter((row) => row.readings.length > 0);

        const cutoff3y = new Date(Date.now() - 3 * 365 * 86_400_000).toISOString().slice(0, 10);

        const recentAbnormals = db
          .prepare(
            `SELECT test_date, canonical_name, value_text, unit, ref_text, flag, source_system
             FROM lab_results
             WHERE flag IS NOT NULL AND TRIM(flag) != '' AND COALESCE(test_date, '') >= ?
             ORDER BY test_date DESC, canonical_name ASC
             LIMIT 25`
          )
          .all(cutoff3y);

        const recentClinicalEvents = db
          .prepare(
            `SELECT id, event_date, category, title, provider, findings, document_id
             FROM events
             WHERE category IN ('procedure', 'pathology', 'imaging', 'diagnosticreport', 'physical', 'diagnosis', 'allergyintolerance')
               AND COALESCE(event_date, '') >= ?
             ORDER BY event_date DESC, id DESC
             LIMIT 25`
          )
          .all(cutoff3y);

        const ecgTotals = db
          .prepare(
            `SELECT COUNT(*) AS total, MIN(event_date) AS min_date, MAX(event_date) AS max_date
             FROM events WHERE category = 'ecg'`
          )
          .get();
        const ecgByClass = db
          .prepare(
            `SELECT title, COUNT(*) AS count FROM events
             WHERE category = 'ecg' GROUP BY title ORDER BY count DESC`
          )
          .all();

        const medications = db
          .prepare(
            `SELECT name,
                    MAX(dosage) AS dosage,
                    MAX(status) AS status,
                    MAX(start_date) AS latest_date
             FROM medications
             GROUP BY LOWER(name)
             ORDER BY COALESCE(MAX(start_date), '0000') DESC, name ASC
             LIMIT 40`
          )
          .all();

        const immunizations = db
          .prepare(
            `SELECT vaccine_name, MAX(admin_date) AS admin_date
             FROM immunizations
             GROUP BY vaccine_name
             ORDER BY COALESCE(MAX(admin_date), '0000') DESC`
          )
          .all();

        return {
          generatedAt: new Date().toISOString().slice(0, 10),
          vitalsSnapshot: {
            bloodPressure90d: bp90d,
            restingHeartRate: latestMetric("RestingHeartRate") ?? null,
            hrv: latestMetric("HeartRateVariabilitySDNN") ?? null,
            bodyMass: weightLatest ?? null,
            weight1yDelta:
              weightLatest?.val_avg != null && weight1yAgo?.val_avg != null
                ? Number((weightLatest.val_avg - weight1yAgo.val_avg).toFixed(1))
                : null,
            vo2Max: latestMetric("VO2Max") ?? null,
            sleep30d,
          },
          keyLabMatrix,
          recentAbnormals,
          recentClinicalEvents,
          ecgSummary: {
            ...(ecgTotals as Record<string, unknown>),
            byClass: ecgByClass,
          },
          medications,
          immunizations,
        };
      });

      sendJson(res, 200, data);
      return true;
    }

    sendJson(res, 404, { error: "API route not found" });
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    sendJson(res, 500, { error: msg });
    return true;
  }
}
