import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import sevenBin from "7zip-bin";
import { loadVaultExtractorConfig } from "./aiExtractor.js";
import { getDbPath, withDb, withWriteDb } from "./db.js";
import { classifyHealthDocument } from "./documentClassifier.js";

const execFileAsync = promisify(execFile);

const SPARSE_RAW_METRICS = new Set([
  "BloodPressureSystolic",
  "BloodPressureDiastolic",
  "BodyMass",
  "BodyMassIndex",
  "BodyFatPercentage",
  "LeanBodyMass",
  "VO2Max",
  "RestingHeartRate",
  "HeartRateVariabilitySDNN",
  "BloodGlucose",
  "BodyTemperature",
  "AppleSleepingWristTemperature",
  "AtrialFibrillationBurden",
  "Height",
  "WaistCircumference",
]);

const ASLEEP_VALUES = new Set([
  "HKCategoryValueSleepAnalysisAsleep",
  "HKCategoryValueSleepAnalysisAsleepCore",
  "HKCategoryValueSleepAnalysisAsleepDeep",
  "HKCategoryValueSleepAnalysisAsleepREM",
  "HKCategoryValueSleepAnalysisAsleepUnspecified",
]);

const EXACT_ONLY_ALIASES = new Set([
  "protein",
  "cholesterol",
  "glucose",
  "albumin",
  "calcium",
  "creatinine",
  "bilirubin",
  "hemoglobin",
  "platelet",
  "platelets",
]);

const RE_TYPE = / type="([^"]+)"/;
const RE_START = / startDate="([^"]+)"/;
const RE_END = / endDate="([^"]+)"/;
const RE_VAL = / value="([^"]+)"/;
const RE_UNIT = / unit="([^"]+)"/;
const RE_SRC = / sourceName="([^"]+)"/;

const RE_WTYPE = / workoutActivityType="([^"]+)"/;
const RE_DUR = / duration="([^"]+)"/;
const RE_DUR_UNIT = / durationUnit="([^"]+)"/;
const RE_DIST = / totalDistance="([^"]+)"/;
const RE_DIST_UNIT = / totalDistanceUnit="([^"]+)"/;
const RE_ENERGY = / totalEnergyBurned="([^"]+)"/;
const RE_WS_SUM = / sum="([^"]+)"/;
const RE_WS_AVG = / average="([^"]+)"/;

export interface AppleHealthImportResult {
  skippedDuplicate: boolean;
  filename: string;
  source: "apple_health" | "running_csv";
  rawVitalsAdded: number;
  dailyRollupsUpdated: number;
  workoutsAdded: number;
  ecgsAdded: number;
  fhirRowsAdded: number;
  documentsAdded: number;
  eventsUpdated: number;
  totalRowsAdded: number;
}

function makeDedupKey(...parts: Array<string | number | null | undefined>): string {
  const joined = parts.map((p) => (p == null ? "" : String(p).trim())).join("|");
  return crypto.createHash("sha256").update(joined, "utf8").digest("hex");
}

function formatPyGeneralFloat(n: number): string {
  if (!Number.isFinite(n)) return String(n);
  if (n === 0) return "0";
  const abs = Math.abs(n);
  if (abs < 1e-4 || abs >= 1e6) {
    return n.toExponential(5).replace(/\.?0+e/, "e");
  }
  return Number(n.toPrecision(6)).toString();
}

function makeLabDedupKey(
  person: string,
  testDate: string | null | undefined,
  canonicalName: string,
  valueNum: number | null | undefined,
  valueText: string | null | undefined
): string {
  const valNorm =
    valueNum != null && Number.isFinite(valueNum)
      ? formatPyGeneralFloat(valueNum)
      : (valueText || "").trim().toLowerCase().replace(/\s+/g, " ");
  return makeDedupKey(person, testDate || "", canonicalName, valNorm);
}

function stripBiomarkerFootnotes(rawName: string): string {
  return rawName
    .replace(/\(\d+\)/g, "")
    .trim()
    .replace(/[*†‡^#]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function normBiomarkerKey(text: string): string {
  return stripBiomarkerFootnotes(text).toLowerCase().replace(/[,:;]+$/g, "");
}

function loadSynonymMap(): Record<string, string[]> {
  try {
    const cfgPath = path.join(path.dirname(getDbPath()), "config.json");
    if (!fs.existsSync(cfgPath)) return {};
    const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as {
      biomarker_synonyms?: Record<string, string[]>;
    };
    return parsed.biomarker_synonyms ?? {};
  } catch {
    return {};
  }
}

function canonicalizeBiomarker(rawName: string, synonymMap: Record<string, string[]>): string {
  if (!rawName) return "";
  const stripped = stripBiomarkerFootnotes(rawName);
  const norm = normBiomarkerKey(stripped);
  for (const [canonical, aliases] of Object.entries(synonymMap)) {
    if (norm === normBiomarkerKey(canonical)) return canonical;
    for (const alias of aliases) {
      if (norm === normBiomarkerKey(alias)) return canonical;
    }
  }
  for (const [canonical, aliases] of Object.entries(synonymMap)) {
    for (const alias of aliases) {
      const a = normBiomarkerKey(alias);
      if (a.length >= 6 && !EXACT_ONLY_ALIASES.has(a) && (norm.startsWith(`${a} `) || norm.startsWith(`${a},`))) {
        return canonical;
      }
    }
  }
  return stripped;
}

function streamSha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function decodeHtmlAttr(raw: string): string {
  if (!raw.includes("&")) return raw;
  return raw
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'");
}

function matchAttr(re: RegExp, line: string): string | null {
  const m = re.exec(line);
  return m ? decodeHtmlAttr(m[1]) : null;
}

function cleanHkType(raw: string): string {
  for (const prefix of [
    "HKQuantityTypeIdentifier",
    "HKCategoryTypeIdentifier",
    "HKCorrelationTypeIdentifier",
    "HKWorkoutActivityType",
    "HKDataType",
  ]) {
    if (raw.startsWith(prefix)) return raw.slice(prefix.length);
  }
  return raw;
}

function normalizeAhDt(raw: string | null): string | null {
  if (!raw) return null;
  const s = raw.trim();
  if (s.length >= 19 && s[4] === "-" && s[7] === "-" && s[10] === " ") return s.slice(0, 19);
  if (s.length >= 10 && s[4] === "-" && s[7] === "-") return s.slice(0, 10);
  const m = /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})/.exec(s);
  return m ? `${m[1]} ${m[2]}` : s;
}

function parseFloatOpt(raw: string | null): number | null {
  if (raw == null || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function parseEpochSec(dtStr: string | null): number | null {
  if (!dtStr || dtStr.length < 19) return null;
  const ms = Date.parse(dtStr.slice(0, 19).replace(" ", "T"));
  return Number.isFinite(ms) ? ms / 1000 : null;
}

function sleepWakeDay(endDtStr: string): string {
  const ep = parseEpochSec(endDtStr);
  if (ep != null) {
    const d = new Date((ep + 6 * 3600) * 1000);
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
  }
  return endDtStr.slice(0, 10);
}

function mergeIntervalHours(intervals: Array<[number, number]>): number {
  if (intervals.length === 0) return 0;
  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let [ms, me] = intervals[0];
  let totalSec = 0;
  for (let i = 1; i < intervals.length; i++) {
    const [s, e] = intervals[i];
    if (s <= me) {
      if (e > me) me = e;
    } else {
      totalSec += Math.max(0, me - ms);
      ms = s;
      me = e;
    }
  }
  totalSec += Math.max(0, me - ms);
  return Math.round(Math.min(24, totalSec / 3600) * 1000) / 1000;
}

function normalizeFhirFlag(interp: unknown): string | null {
  let raw: string | null = null;
  if (interp && typeof interp === "object" && !Array.isArray(interp)) {
    const obj = interp as { text?: string; coding?: Array<{ code?: string }> };
    raw = obj.text || obj.coding?.[0]?.code || null;
  } else if (Array.isArray(interp) && interp.length > 0) {
    const obj = interp[0] as { text?: string; coding?: Array<{ code?: string }> };
    raw = obj?.text || obj?.coding?.[0]?.code || null;
  }
  if (!raw) return null;
  const f = raw.trim().toUpperCase();
  const map: Record<string, string> = {
    H: "H",
    HIGH: "H",
    HH: "HH",
    "CRITICAL HIGH": "HH",
    L: "L",
    LOW: "L",
    LL: "LL",
    "CRITICAL LOW": "LL",
    A: "A",
    ABNORMAL: "A",
  };
  return map[f] ?? null;
}

function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function parseDurationMinutes(raw: string): number | null {
  const s = (raw || "").trim();
  if (!s) return null;
  const parts = s.split(":").map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return null;
  if (parts.length === 3) return Math.round((parts[0] * 60 + parts[1] + parts[2] / 60) * 100) / 100;
  if (parts.length === 2) return Math.round((parts[0] + parts[1] / 60) * 100) / 100;
  return null;
}

async function listArchiveEntries(zipPath: string): Promise<string[]> {
  const { stdout } = await execFileAsync(sevenBin.path7za, ["l", "-slt", zipPath], {
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });
  const paths: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith("Path = ")) {
      paths.push(line.slice(7).trim());
    }
  }
  return paths.slice(1); // skip archive header itself
}

async function streamAndIngestExportXml(
  zipPath: string,
  xmlEntry: string
): Promise<{ rawAdded: number; workoutsAdded: number; dailyUpdated: number }> {
  const child = spawn(sevenBin.path7za, ["e", "-so", zipPath, xmlEntry], {
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });

  const daily = new Map<string, { metric: string; day: string; unit: string | null; count: number; min: number; max: number; sum: number }>();
  const sleepIntervals = new Map<string, Array<[number, number]>>();
  const rawBatch: Array<Array<string | number | null>> = [];
  const workoutBatch: Array<Array<string | number | null>> = [];
  let rawAdded = 0;
  let workoutsAdded = 0;

  const flushRaw = () => {
    if (rawBatch.length === 0) return;
    withWriteDb((db) => {
      const stmt = db.prepare(
        `INSERT OR IGNORE INTO apple_health_raw (
          record_type, start_date, end_date, value_num, value_text, unit, source_name, dedup_key
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      );
      db.exec("BEGIN IMMEDIATE;");
      try {
        for (const r of rawBatch) {
          rawAdded += stmt.run(...r).changes;
        }
        db.exec("COMMIT;");
      } catch (err) {
        db.exec("ROLLBACK;");
        throw err;
      }
    });
    rawBatch.length = 0;
  };

  const flushWorkouts = () => {
    if (workoutBatch.length === 0) return;
    withWriteDb((db) => {
      const stmt = db.prepare(
        `INSERT OR IGNORE INTO workouts (
          person, workout_date, activity_type, duration_min, distance_miles,
          calories, avg_hr, source_system, source_file, dedup_key
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      db.exec("BEGIN IMMEDIATE;");
      try {
        for (const r of workoutBatch) {
          workoutsAdded += stmt.run(...r).changes;
        }
        db.exec("COMMIT;");
      } catch (err) {
        db.exec("ROLLBACK;");
        throw err;
      }
    });
    workoutBatch.length = 0;
  };

  let inWorkout = false;
  let curWo: {
    wtype: string;
    startDt: string | null;
    dur: number | null;
    dist: number | null;
    cal: number | null;
    avgHr: number | null;
    src: string;
  } | null = null;

  const finalizeWorkout = () => {
    if (curWo?.startDt) {
      const dkey = makeDedupKey(
        "apple_health",
        curWo.startDt,
        curWo.wtype,
        curWo.dur ?? "",
        curWo.dist ?? ""
      );
      workoutBatch.push([
        loadVaultExtractorConfig().defaultPerson,
        curWo.startDt,
        curWo.wtype,
        curWo.dur,
        curWo.dist,
        curWo.cal,
        curWo.avgHr,
        "apple_health",
        curWo.src,
        dkey,
      ]);
      if (workoutBatch.length >= 1000) flushWorkouts();
    }
    inWorkout = false;
    curWo = null;
  };

  for await (const line of rl) {
    if (line.includes("<Record ")) {
      const rawType = matchAttr(RE_TYPE, line);
      if (!rawType) continue;
      const rtype = cleanHkType(rawType);
      const startDt = normalizeAhDt(matchAttr(RE_START, line));
      if (!startDt) continue;
      const valRaw = matchAttr(RE_VAL, line) ?? "";

      if (rtype === "SleepAnalysis") {
        if (ASLEEP_VALUES.has(valRaw)) {
          const endDt = normalizeAhDt(matchAttr(RE_END, line));
          const sEp = parseEpochSec(startDt);
          const eEp = parseEpochSec(endDt);
          if (sEp != null && eEp != null && eEp > sEp) {
            const wake = sleepWakeDay(endDt || startDt);
            const list = sleepIntervals.get(wake);
            if (list) list.push([sEp, eEp]);
            else sleepIntervals.set(wake, [[sEp, eEp]]);
          }
        }
        continue;
      }

      const valNum = parseFloatOpt(valRaw);
      const unit = matchAttr(RE_UNIT, line);
      if (valNum != null) {
        const day = startDt.slice(0, 10);
        const key = `${rtype}\0${day}`;
        const acc = daily.get(key);
        if (!acc) {
          daily.set(key, { metric: rtype, day, unit, count: 1, min: valNum, max: valNum, sum: valNum });
        } else {
          if (!acc.unit && unit) acc.unit = unit;
          acc.count += 1;
          if (valNum < acc.min) acc.min = valNum;
          if (valNum > acc.max) acc.max = valNum;
          acc.sum += valNum;
        }
      }

      if (SPARSE_RAW_METRICS.has(rtype)) {
        const endDt = normalizeAhDt(matchAttr(RE_END, line));
        const src = matchAttr(RE_SRC, line);
        const dkey = makeDedupKey(rtype, startDt, endDt ?? "", valRaw, unit ?? "", src ?? "");
        rawBatch.push([rtype, startDt, endDt, valNum, valRaw, unit, src, dkey]);
        if (rawBatch.length >= 5000) flushRaw();
      }
    } else if (line.includes("<Workout ")) {
      if (inWorkout) finalizeWorkout();
      const wtype = cleanHkType(matchAttr(RE_WTYPE, line) || "Workout");
      const startDt = normalizeAhDt(matchAttr(RE_START, line));
      let dur = parseFloatOpt(matchAttr(RE_DUR, line));
      const durUnit = (matchAttr(RE_DUR_UNIT, line) || "min").toLowerCase();
      if (dur != null && durUnit.startsWith("s")) dur = Math.round((dur / 60) * 100) / 100;
      let dist = parseFloatOpt(matchAttr(RE_DIST, line));
      const distUnit = (matchAttr(RE_DIST_UNIT, line) || "").toLowerCase();
      if (dist != null && distUnit === "km") dist = Math.round(dist * 0.621371 * 1000) / 1000;
      const cal = parseFloatOpt(matchAttr(RE_ENERGY, line));
      const src = matchAttr(RE_SRC, line) || "apple_health";

      curWo = {
        wtype,
        startDt,
        dur: dur != null ? Math.round(dur * 100) / 100 : null,
        dist: dist != null ? Math.round(dist * 1000) / 1000 : null,
        cal: cal != null ? Math.round(cal * 10) / 10 : null,
        avgHr: null,
        src,
      };
      if (line.trimEnd().endsWith("/>")) {
        finalizeWorkout();
      } else {
        inWorkout = true;
      }
    } else if (inWorkout && curWo) {
      if (line.includes("<WorkoutStatistics ")) {
        const wsType = matchAttr(RE_TYPE, line) || "";
        if (wsType.includes("ActiveEnergyBurned") && curWo.cal == null) {
          const val = parseFloatOpt(matchAttr(RE_WS_SUM, line));
          if (val != null) curWo.cal = Math.round(val * 10) / 10;
        } else if (wsType.includes("Distance") && curWo.dist == null) {
          let val = parseFloatOpt(matchAttr(RE_WS_SUM, line));
          const unit = (matchAttr(RE_UNIT, line) || "").toLowerCase();
          if (val != null) {
            if (unit === "km") val *= 0.621371;
            else if (unit === "m") val /= 1609.344;
            curWo.dist = Math.round(val * 1000) / 1000;
          }
        } else if (wsType.includes("HeartRate") && curWo.avgHr == null) {
          const val = parseFloatOpt(matchAttr(RE_WS_AVG, line));
          if (val != null) curWo.avgHr = Math.round(val * 10) / 10;
        }
      } else if (line.includes("</Workout>")) {
        finalizeWorkout();
      }
    }
  }

  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", () => resolve());
  });

  if (inWorkout) finalizeWorkout();
  flushRaw();
  flushWorkouts();

  const dailyRows: Array<[string, string, string | null, number, number, number, number, number]> = [];
  for (const acc of daily.values()) {
    const r3 = (n: number) => Math.round(n * 1000) / 1000;
    dailyRows.push([
      acc.metric,
      acc.day,
      acc.unit,
      acc.count,
      r3(acc.min),
      r3(acc.sum / acc.count),
      r3(acc.max),
      r3(acc.sum),
    ]);
  }
  for (const [wakeDay, ivs] of sleepIntervals.entries()) {
    const hrs = mergeIntervalHours(ivs);
    if (hrs > 0) dailyRows.push(["SleepHours", wakeDay, "hr", ivs.length, hrs, hrs, hrs, hrs]);
  }

  if (dailyRows.length > 0) {
    withWriteDb((db) => {
      const stmt = db.prepare(
        `INSERT OR REPLACE INTO apple_health_daily (
          metric, day, unit, sample_count, val_min, val_avg, val_max, val_sum
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      );
      db.exec("BEGIN IMMEDIATE;");
      try {
        for (const r of dailyRows) stmt.run(...r);
        db.exec("COMMIT;");
      } catch (err) {
        db.exec("ROLLBACK;");
        throw err;
      }
    });
  }

  return { rawAdded, workoutsAdded, dailyUpdated: dailyRows.length };
}

function ingestEcgCsv(name: string, text: string): number {
  const clean = text.replace(/^\uFEFF/, "");
  const lines = clean.split(/\r?\n/).slice(0, 16);
  const meta: Record<string, string> = {};
  for (const line of lines) {
    const cols = parseCsvLine(line);
    if (cols.length >= 2 && cols[0].trim()) {
      meta[cols[0].trim()] = cols[1].trim();
    }
  }
  const recDate = normalizeAhDt(meta["Recorded Date"] ?? null) || new Date().toISOString().slice(0, 10);
  const classification = meta.Classification || "ECG Recording";
  const avgHr = meta["Average Heart Rate"] || "";
  const symptoms = meta.Symptoms || "";
  const device = meta.Device || "Apple Watch";
  const parts = [`Classification: ${classification}`];
  if (avgHr) parts.push(`Avg HR: ${avgHr}`);
  if (symptoms) parts.push(`Symptoms: ${symptoms}`);
  parts.push(`Device: ${device}`);
  parts.push(`File: ${name}`);
  const dkey = makeDedupKey("apple_ecg", recDate, name);

  return withWriteDb((db) => {
    const info = db
      .prepare(
        `INSERT OR IGNORE INTO events (
          person, event_date, category, title, provider, facility, findings, document_id, dedup_key
        ) VALUES (?, ?, 'ecg', ?, 'Apple Watch', NULL, ?, NULL, ?)`
      )
      .run(loadVaultExtractorConfig().defaultPerson, recDate.slice(0, 10), `Apple Watch ECG (${classification})`, parts.join("; "), dkey);
    return info.changes;
  });
}

function insertFhirObservation(
  db: Parameters<Parameters<typeof withWriteDb>[0]>[0],
  rawName: string,
  loinc: string | null,
  testDate: string | null,
  vq: { value?: number; unit?: string; code?: string },
  valStrFallback: string | null,
  ranges: Array<{ low?: { value?: number }; high?: { value?: number }; text?: string }>,
  flag: string | null,
  comments: string | null,
  synonymMap: Record<string, string[]>
): number {
  const valNum = typeof vq.value === "number" ? vq.value : null;
  const unit = vq.unit || vq.code || null;
  const valText = valNum != null ? String(valNum) : (valStrFallback || "");
  if (!rawName || !valText) return 0;

  let refLow: number | null = null;
  let refHigh: number | null = null;
  let refText: string | null = null;
  if (ranges.length > 0) {
    const r0 = ranges[0];
    refLow = typeof r0.low?.value === "number" ? r0.low.value : null;
    refHigh = typeof r0.high?.value === "number" ? r0.high.value : null;
    refText =
      r0.text || (refLow != null && refHigh != null ? `${refLow}-${refHigh}` : null);
    if (refLow == null && refHigh == null && refText) {
      const m = /(\d+(?:\.\d+)?)\s*[-–]\s*(\d+(?:\.\d+)?)/.exec(refText);
      if (m) {
        refLow = Number(m[1]);
        refHigh = Number(m[2]);
      }
    }
  }

  const canon = canonicalizeBiomarker(rawName, synonymMap);
  const valNumF = valNum != null ? valNum : parseFloatOpt(valText);
  const person = loadVaultExtractorConfig().defaultPerson;
  const dkey = makeLabDedupKey(person, testDate, canon, valNumF, valText);

  return db
    .prepare(
      `INSERT OR IGNORE INTO lab_results (
        person, test_date, canonical_name, raw_name, value_num, value_text, unit,
        ref_low, ref_high, ref_text, flag, loinc_code, source_system, document_id,
        page_num, notes, dedup_key
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'apple_health_fhir', NULL, NULL, ?, ?)`
    )
    .run(person, testDate, canon, rawName, valNumF, valText, unit, refLow, refHigh, refText, flag, loinc, comments, dkey)
    .changes;
}

function ingestFhirJson(
  filename: string,
  rawText: string,
  synonymMap: Record<string, string[]>
): number {
  const data = JSON.parse(rawText) as Record<string, unknown>;
  const rtype = String(data.resourceType || "");

  return withWriteDb((db) => {
    if (rtype === "Observation") {
      const codeObj = (data.code ?? {}) as { text?: string; coding?: Array<{ system?: string; code?: string; display?: string }> };
      const codings = Array.isArray(codeObj.coding) ? codeObj.coding : [];
      const rawName = codeObj.text || codings[0]?.display || filename;
      const loinc = codings.find((c) => (c.system || "").toLowerCase().includes("loinc"))?.code ?? null;
      const testDateRaw = String(
        data.effectiveDateTime ||
          ((data.effectivePeriod as { start?: string } | undefined)?.start ?? "") ||
          data.issued ||
          ""
      );
      const testDate = testDateRaw ? testDateRaw.slice(0, 10) : null;
      const flag = normalizeFhirFlag(data.interpretation);
      const notesArr = Array.isArray(data.note) ? (data.note as Array<{ text?: string }>) : [];
      const comments = (typeof data.comments === "string" ? data.comments : notesArr[0]?.text) ?? null;
      const ranges = Array.isArray(data.referenceRange)
        ? (data.referenceRange as Array<{ low?: { value?: number }; high?: { value?: number }; text?: string }>)
        : [];
      const components = Array.isArray(data.component) ? (data.component as Array<Record<string, unknown>>) : [];

      if (components.length > 0 && !data.valueQuantity && !data.valueString) {
        let added = 0;
        for (const comp of components) {
          const cObj = (comp.code ?? {}) as { text?: string; coding?: Array<{ system?: string; code?: string; display?: string }> };
          const cCodings = Array.isArray(cObj.coding) ? cObj.coding : [];
          const cName = cObj.text || cCodings[0]?.display || rawName;
          const cLoinc = cCodings.find((c) => (c.system || "").toLowerCase().includes("loinc"))?.code ?? loinc;
          const cVq = (comp.valueQuantity ?? {}) as { value?: number; unit?: string; code?: string };
          const cFb =
            (typeof comp.valueString === "string" ? comp.valueString : null) ||
            ((comp.valueCodeableConcept as { text?: string } | undefined)?.text ?? null);
          const cRanges = Array.isArray(comp.referenceRange)
            ? (comp.referenceRange as Array<{ low?: { value?: number }; high?: { value?: number }; text?: string }>)
            : ranges;
          const cFlag = normalizeFhirFlag(comp.interpretation) ?? flag;
          added += insertFhirObservation(db, cName, cLoinc, testDate, cVq, cFb, cRanges, cFlag, comments, synonymMap);
        }
        return added;
      }

      const vq = (data.valueQuantity ?? {}) as { value?: number; unit?: string; code?: string };
      const fb =
        (typeof data.valueString === "string" ? data.valueString : null) ||
        ((data.valueCodeableConcept as { text?: string } | undefined)?.text ?? null);
      return insertFhirObservation(db, rawName, loinc, testDate, vq, fb, ranges, flag, comments, synonymMap);
    }

    if (
      ["Condition", "Procedure", "DiagnosticReport", "Encounter", "DocumentReference", "AllergyIntolerance"].includes(
        rtype
      )
    ) {
      const evRaw = String(
        data.onsetDateTime ||
          data.performedDateTime ||
          data.effectiveDateTime ||
          data.recordedDate ||
          data.date ||
          ((data.context as { period?: { start?: string } } | undefined)?.period?.start ?? "") ||
          ((data.period as { start?: string } | undefined)?.start ?? "") ||
          data.dateRecorded ||
          data.issued ||
          ""
      );
      const evDate = evRaw ? evRaw.slice(0, 10) : null;
      const typeArr = Array.isArray(data.type) ? (data.type as Array<{ text?: string }>) : [];
      const catArr = Array.isArray(data.category) ? (data.category as Array<{ text?: string }>) : [];
      const title =
        ((data.code as { text?: string } | undefined)?.text) ||
        ((!Array.isArray(data.type) ? (data.type as { text?: string } | undefined)?.text : null)) ||
        typeArr[0]?.text ||
        catArr[0]?.text ||
        rtype;
      const perf = Array.isArray(data.performer) ? (data.performer as Array<{ display?: string }>)[0]?.display : null;
      const auth = Array.isArray(data.author) ? (data.author as Array<{ display?: string }>)[0]?.display : null;
      const interp = Array.isArray(data.resultsInterpreter)
        ? (data.resultsInterpreter as Array<{ display?: string }>)[0]?.display
        : null;
      const performer = perf || auth || interp || null;
      const conclusion = String(data.conclusion || data.description || `FHIR ${rtype} (${filename})`);
      const dkey = makeDedupKey("fhir_event", rtype, evDate ?? "", title, filename);
      return db
        .prepare(
          `INSERT OR IGNORE INTO events (
            person, event_date, category, title, provider, facility, findings, document_id, dedup_key
          ) VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, ?)`
        )
        .run(loadVaultExtractorConfig().defaultPerson, evDate, rtype.toLowerCase(), title, performer, conclusion, dkey).changes;
    }

    if (["MedicationOrder", "MedicationRequest", "MedicationStatement"].includes(rtype)) {
      const medName =
        ((data.medicationCodeableConcept as { text?: string } | undefined)?.text) ||
        ((data.medicationReference as { display?: string } | undefined)?.display) ||
        filename;
      const startRaw = String(data.authoredOn || data.dateWritten || "");
      const startDate = startRaw ? startRaw.slice(0, 10) : null;
      const status = typeof data.status === "string" ? data.status : null;
      const di = Array.isArray(data.dosageInstruction) ? (data.dosageInstruction as Array<{ text?: string }>) : [];
      const dosage = di[0]?.text ?? null;
      const prescriber = ((data.requester as { display?: string } | undefined)?.display) ?? null;
      const dkey = makeDedupKey("fhir_med", medName, startDate ?? "");
      return db
        .prepare(
          `INSERT OR IGNORE INTO medications (
            person, name, dosage, status, start_date, end_date, prescriber, source_system, document_id, dedup_key
          ) VALUES (?, ?, ?, ?, ?, NULL, ?, 'apple_health_fhir', NULL, ?)`
        )
        .run(loadVaultExtractorConfig().defaultPerson, medName, dosage, status, startDate, prescriber, dkey).changes;
    }

    if (rtype === "Immunization") {
      const vname = ((data.vaccineCode as { text?: string } | undefined)?.text) || filename;
      const vraw = String(data.occurrenceDateTime || data.date || "");
      const vdate = vraw ? vraw.slice(0, 10) : null;
      const dkey = makeDedupKey("fhir_imm", vname, vdate ?? "");
      return db
        .prepare(
          `INSERT OR IGNORE INTO immunizations (
            person, vaccine_name, admin_date, source_system, document_id, dedup_key
          ) VALUES (?, ?, ?, 'apple_health_fhir', NULL, ?)`
        )
        .run(loadVaultExtractorConfig().defaultPerson, vname, vdate, dkey).changes;
    }

    return 0;
  });
}

const FHIR_ACRONYMS = new Set([
  "CT",
  "MRI",
  "IV",
  "CBC",
  "BUN",
  "UA",
  "PA",
  "TIBC",
  "ECG",
  "EKG",
  "EGD",
  "ED",
  "UCU",
  "VW",
  "US",
  "PET",
  "DEXA",
]);

const FHIR_SMALL_WORDS = new Set(["without", "with", "and", "of", "to", "for", "in", "on"]);

function formatFhirTitle(raw: string): string {
  const s = (raw || "").trim();
  if (!s) return "Clinical Report";
  const letters = s.replace(/[^A-Za-z]/g, "");
  const upperCount = (letters.match(/[A-Z]/g) || []).length;
  const isMostlyAllCaps = letters.length >= 4 && upperCount / letters.length >= 0.8;

  if (!isMostlyAllCaps) {
    return s[0].toUpperCase() + s.slice(1);
  }

  return s
    .split(/\s+/)
    .map((word, idx) => {
      const upper = word.toUpperCase();
      if (upper === "X-RAY") return "X-Ray";
      if (FHIR_ACRONYMS.has(upper)) return upper;
      const lower = word.toLowerCase();
      if (idx > 0 && FHIR_SMALL_WORDS.has(lower)) return lower;
      return lower
        .split("-")
        .map((part) => {
          const pUp = part.toUpperCase();
          if (FHIR_ACRONYMS.has(pUp)) return pUp;
          return part ? part[0].toUpperCase() + part.slice(1) : "";
        })
        .join("-");
    })
    .join(" ");
}

function stripHtmlToText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function safeSlug(text: string): string {
  return (
    text
      .replace(/[^A-Za-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 60) || "report"
  );
}

function upsertFhirDocument(
  db: ReturnType<typeof withWriteDb> extends never ? never : Parameters<Parameters<typeof withWriteDb>[0]>[0],
  params: {
    filename: string;
    fileExt: string;
    content: Buffer;
    category: string;
    docType: string;
    docDate: string | null;
    provider: string | null;
    facility: string | null;
    title: string;
    extractedText: string;
    summary: string;
  }
): { docId: number; added: boolean } {
  const sha256 = crypto.createHash("sha256").update(params.content).digest("hex");
  const existing = db
    .prepare("SELECT id FROM documents WHERE sha256 = ?")
    .get(sha256) as { id: number } | undefined;
  if (existing) {
    return { docId: existing.id, added: false };
  }
  const nowIso = new Date().toISOString();
  const info = db
    .prepare(
      `INSERT INTO documents (
        sha256, source_path, source_origin, filename, file_ext,
        file_size, file_mtime, person, category, doc_type,
        doc_date, date_source, provider, facility, title,
        page_count, ocr_char_count, needs_vision_ocr,
        extracted_text, summary, extraction_status, ingested_at
      ) VALUES (?, '', 'apple_health_fhir', ?, ?, ?, ?, ?, ?, ?, ?, 'fhir', ?, ?, ?, 1, ?, 0, ?, ?, 'fhir_report', ?)`
    )
    .run(
      sha256,
      params.filename,
      params.fileExt,
      params.content.length,
      nowIso,
      loadVaultExtractorConfig().defaultPerson,
      params.category,
      params.docType,
      params.docDate,
      params.provider,
      params.facility,
      params.title,
      params.extractedText.length,
      params.extractedText,
      params.summary,
      nowIso
    );
  const docId = Number(info.lastInsertRowid);
  db.prepare("INSERT INTO document_blobs (document_id, content) VALUES (?, ?)").run(
    docId,
    params.content
  );
  return { docId, added: true };
}

function formatLabObservationLine(obs: Record<string, unknown>, fallbackName: string): string | null {
  const codeObj = (obs.code ?? {}) as { text?: string; coding?: Array<{ display?: string }> };
  const name = (codeObj.text || codeObj.coding?.[0]?.display || fallbackName || "").trim();
  if (!name) return null;

  const vq = obs.valueQuantity as { value?: number | string; unit?: string; code?: string } | undefined;
  const valStr =
    vq && vq.value !== undefined && vq.value !== null
      ? `${vq.value}${vq.unit || vq.code ? ` ${vq.unit || vq.code}` : ""}`
      : typeof obs.valueString === "string" && obs.valueString.trim()
      ? obs.valueString.trim()
      : (obs.valueCodeableConcept as { text?: string } | undefined)?.text?.trim() || "";
  if (!valStr) return null;

  const ranges = Array.isArray(obs.referenceRange)
    ? (obs.referenceRange as Array<{ low?: { value?: number }; high?: { value?: number }; text?: string }>)
    : [];
  let ref = "";
  if (ranges[0]) {
    if (ranges[0].text) {
      ref = ranges[0].text;
    } else if (ranges[0].low?.value !== undefined || ranges[0].high?.value !== undefined) {
      ref = `${ranges[0].low?.value ?? ""}-${ranges[0].high?.value ?? ""}`;
    }
  }
  const flag = normalizeFhirFlag(obs.interpretation);
  return `${name}: ${valStr}${ref ? ` [ref: ${ref}]` : ""}${flag ? ` (${flag})` : ""}`;
}

function upsertLinkedFhirEvent(
  db: Parameters<Parameters<typeof withWriteDb>[0]>[0],
  params: {
    rtype: string;
    evDate: string | null;
    rawTitle: string;
    cleanTitle: string;
    filename: string;
    performer: string | null;
    facility: string | null;
    findings: string;
    docId: number | null;
  }
): { rowsAdded: number; eventsUpdated: number } {
  const category = params.rtype.toLowerCase();
  const dkey = makeDedupKey(
    "fhir_event",
    params.rtype,
    params.evDate ?? "",
    params.rawTitle,
    params.filename
  );

  let existing = db
    .prepare("SELECT id, document_id, findings FROM events WHERE dedup_key = ?")
    .get(dkey) as { id: number; document_id: number | null; findings: string | null } | undefined;

  if (!existing) {
    existing = db
      .prepare(
        `SELECT id, document_id, findings FROM events
         WHERE category = ? AND COALESCE(event_date, '') = COALESCE(?, '') AND findings LIKE ?
         LIMIT 1`
      )
      .get(category, params.evDate, `%${params.filename}%`) as
      | { id: number; document_id: number | null; findings: string | null }
      | undefined;
  }

  if (existing) {
    const isStub = !existing.findings || existing.findings.startsWith("FHIR ");
    const needsDoc = params.docId !== null && existing.document_id === null;
    const needsFindings = isStub && params.findings && !params.findings.startsWith("FHIR ");
    if (needsDoc || needsFindings) {
      db.prepare(
        "UPDATE events SET document_id = COALESCE(?, document_id), findings = ? WHERE id = ?"
      ).run(
        needsDoc ? params.docId : null,
        needsFindings ? params.findings : existing.findings,
        existing.id
      );
      return { rowsAdded: 0, eventsUpdated: 1 };
    }
    return { rowsAdded: 0, eventsUpdated: 0 };
  }

  const changes = db
    .prepare(
      `INSERT OR IGNORE INTO events (
        person, event_date, category, title, provider, facility, findings, document_id, dedup_key
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      loadVaultExtractorConfig().defaultPerson,
      params.evDate,
      category,
      params.rawTitle,
      params.performer,
      params.facility,
      params.findings,
      params.docId,
      dkey
    ).changes;
  return { rowsAdded: changes, eventsUpdated: 0 };
}

function ingestFhirBatch(
  files: Array<{ filename: string; rawText: string }>,
  synonymMap: Record<string, string[]>,
  options?: { upgradeOnly?: boolean }
): { fhirRowsAdded: number; documentsAdded: number; eventsUpdated: number } {
  const parsed: Array<{ filename: string; rawText: string; data: Record<string, unknown> }> = [];
  const obsById = new Map<string, Record<string, unknown>>();

  for (const f of files) {
    try {
      const data = JSON.parse(f.rawText) as Record<string, unknown>;
      if (!data || typeof data !== "object") continue;
      parsed.push({ filename: f.filename, rawText: f.rawText, data });
      if (data.resourceType === "Observation" && typeof data.id === "string" && data.id.trim()) {
        const oid = data.id.trim();
        obsById.set(oid, data);
        obsById.set(`Observation/${oid}`, data);
      }
    } catch {
      // skip malformed FHIR JSON
    }
  }

  let fhirRowsAdded = 0;
  let documentsAdded = 0;
  let eventsUpdated = 0;

  // Pass 1: standard FHIR resources (skip when doing fast upgrade-only backfill)
  if (!options?.upgradeOnly) {
    for (const item of parsed) {
      const rtype = String(item.data.resourceType || "");
      if (rtype === "DiagnosticReport" || rtype === "DocumentReference") continue;
      try {
        fhirRowsAdded += ingestFhirJson(item.filename, item.rawText, synonymMap);
      } catch {
        // skip individual malformed record
      }
    }
  }

  // Pass 2: DiagnosticReport & DocumentReference with linked readable documents
  withWriteDb((db) => {
    for (const item of parsed) {
      const data = item.data;
      const rtype = String(data.resourceType || "");

      if (rtype === "DiagnosticReport") {
        const evRaw = String(
          data.effectiveDateTime ||
            ((data.effectivePeriod as { start?: string } | undefined)?.start ?? "") ||
            data.issued ||
            ""
        );
        const evDate = evRaw ? evRaw.slice(0, 10) : null;
        const catArr = Array.isArray(data.category) ? (data.category as Array<{ text?: string }>) : [];
        const rawTitle =
          ((data.code as { text?: string } | undefined)?.text) ||
          catArr[0]?.text ||
          rtype;
        const cleanTitle = formatFhirTitle(rawTitle);
        const interp = Array.isArray(data.resultsInterpreter)
          ? (data.resultsInterpreter as Array<{ display?: string }>)[0]?.display
          : null;
        const perf = Array.isArray(data.performer)
          ? (data.performer as Array<{ display?: string }>)[0]?.display
          : null;
        const performer = interp || perf || null;
        const status = typeof data.status === "string" ? data.status.trim() : "";

        const narrativeSections: Array<{ label: string; text: string }> = [];
        const labLines: string[] = [];
        const refs = Array.isArray(data.result)
          ? (data.result as Array<{ reference?: string; display?: string }>)
          : [];

        // First count quantitative labs to decide whether short valueString belongs in labLines
        const matchedObs: Array<{ ref: { reference?: string; display?: string }; obs: Record<string, unknown> }> = [];
        let quantCount = 0;
        for (const ref of refs) {
          const key = (ref.reference || "").trim();
          if (!key) continue;
          const obs = obsById.get(key) || obsById.get(key.replace(/^Observation\//, ""));
          if (!obs) continue;
          matchedObs.push({ ref, obs });
          if (obs.valueQuantity || obs.valueCodeableConcept) quantCount += 1;
        }

        for (const { ref, obs } of matchedObs) {
          const codeObj = (obs.code ?? {}) as { text?: string; coding?: Array<{ display?: string }> };
          const label = (ref.display || codeObj.text || codeObj.coding?.[0]?.display || "Report").trim();
          if (obs.valueQuantity || obs.valueCodeableConcept) {
            const line = formatLabObservationLine(obs, label);
            if (line) labLines.push(line);
          } else if (typeof obs.valueString === "string" && obs.valueString.trim()) {
            const txt = obs.valueString.trim();
            if (quantCount > 0 && txt.length < 80) {
              const line = formatLabObservationLine(obs, label);
              if (line) labLines.push(line);
            } else {
              narrativeSections.push({ label, text: txt });
            }
          }
        }

        // Put Impression before Narrative
        narrativeSections.sort((a, b) => {
          const aImp = /impression/i.test(a.label) ? 0 : /narrative/i.test(a.label) ? 1 : 2;
          const bImp = /impression/i.test(b.label) ? 0 : /narrative/i.test(b.label) ? 1 : 2;
          return aImp - bImp;
        });

        const conclusion = typeof data.conclusion === "string" ? data.conclusion.trim() : "";

        // Decode any inline presentedForm attachments
        const presentedForms = Array.isArray(data.presentedForm)
          ? (data.presentedForm as Array<{ contentType?: string; data?: string; title?: string }>)
          : [];
        let inlinePdfBuf: Buffer | null = null;
        for (const pf of presentedForms) {
          if (typeof pf.data !== "string" || !pf.data.trim()) continue;
          const ct = (pf.contentType || "").toLowerCase();
          const buf = Buffer.from(pf.data, "base64");
          if (ct.includes("pdf") && !inlinePdfBuf) {
            inlinePdfBuf = buf;
          } else if (ct.includes("html")) {
            const stripped = stripHtmlToText(buf.toString("utf8"));
            if (stripped) {
              narrativeSections.push({ label: pf.title || "Report", text: stripped });
            }
          } else if (ct.includes("text")) {
            const txt = buf.toString("utf8").trim();
            if (txt) {
              narrativeSections.push({ label: pf.title || "Report", text: txt });
            }
          }
        }

        const hasContent =
          narrativeSections.length > 0 ||
          labLines.length > 0 ||
          conclusion.length > 0 ||
          inlinePdfBuf !== null;

        if (hasContent) {
          const headerLines = [cleanTitle];
          if (evDate) headerLines.push(`Date: ${evDate}`);
          if (performer) headerLines.push(`Provider: ${performer}`);
          headerLines.push("Source: Apple Health / FHIR DiagnosticReport");
          if (status) headerLines.push(`Status: ${status}`);

          const sections: string[] = [headerLines.join("\n")];
          if (conclusion) {
            sections.push(`=== CONCLUSION ===\n${conclusion}`);
          }
          for (const ns of narrativeSections) {
            sections.push(`=== ${ns.label.toUpperCase()} ===\n${ns.text}`);
          }
          if (labLines.length > 0) {
            sections.push(`=== RESULTS ===\n${labLines.join("\n")}`);
          }
          const reportText = sections.join("\n\n");

          const impressionSec = narrativeSections.find((s) => /impression/i.test(s.label));
          const narrativeSec = narrativeSections.find((s) => /narrative/i.test(s.label)) ?? narrativeSections[0];
          let findings = "";
          if (impressionSec) {
            findings = impressionSec.text;
          } else if (conclusion) {
            findings = conclusion;
          } else if (narrativeSec) {
            findings = narrativeSec.text.slice(0, 280);
          } else if (labLines.length > 0) {
            const preview = labLines.slice(0, 4).map((l) => l.split(" [ref:")[0]).join(", ");
            findings = `${labLines.length} lab result${labLines.length === 1 ? "" : "s"} (${preview})`;
          }

          const cls = classifyHealthDocument(cleanTitle, ".txt", reportText);
          let docType = cls.docType;
          let category = cls.category;
          if (/\b(ct|mri|x-?ray|ultrasound|radiology|dexa|mammogram)\b/i.test(cleanTitle)) {
            docType = "imaging";
            category = "clinical";
          } else if (
            docType === "other" &&
            (labLines.length > 0 || /\b(cbc|metabolic|urinalysis|ua|amylase|lipase|ferritin|iron|bun|creatinine)\b/i.test(cleanTitle))
          ) {
            docType = "lab";
            category = "clinical";
          }

          const docFilename = `${evDate || "undated"}_${safeSlug(cleanTitle)}.${inlinePdfBuf ? "pdf" : "txt"}`;
          const docTitle = `${cleanTitle}${evDate ? ` (${evDate})` : ""}`;
          const contentBuf = inlinePdfBuf ?? Buffer.from(reportText, "utf8");
          const docRes = upsertFhirDocument(db, {
            filename: docFilename,
            fileExt: inlinePdfBuf ? ".pdf" : ".txt",
            content: contentBuf,
            category,
            docType,
            docDate: evDate,
            provider: performer,
            facility: cls.facility,
            title: docTitle,
            extractedText: reportText,
            summary: (findings || cleanTitle).slice(0, 400),
          });
          if (docRes.added) documentsAdded += 1;

          const evRes = upsertLinkedFhirEvent(db, {
            rtype,
            evDate,
            rawTitle,
            cleanTitle,
            filename: item.filename,
            performer,
            facility: cls.facility,
            findings: findings || `FHIR ${rtype} (${item.filename})`,
            docId: docRes.docId,
          });
          fhirRowsAdded += evRes.rowsAdded;
          eventsUpdated += evRes.eventsUpdated;
        } else {
          const evRes = upsertLinkedFhirEvent(db, {
            rtype,
            evDate,
            rawTitle,
            cleanTitle,
            filename: item.filename,
            performer,
            facility: null,
            findings: `Apple Health DiagnosticReport — no report body bundled in export.zip (${item.filename})`,
            docId: null,
          });
          fhirRowsAdded += evRes.rowsAdded;
          eventsUpdated += evRes.eventsUpdated;
        }
        continue;
      }

      if (rtype === "DocumentReference") {
        const evRaw = String(data.date || "");
        const evDate = evRaw ? evRaw.slice(0, 10) : null;
        const typeArr = Array.isArray(data.type) ? (data.type as Array<{ text?: string }>) : [];
        const rawTitle =
          (!Array.isArray(data.type) ? (data.type as { text?: string } | undefined)?.text : null) ||
          typeArr[0]?.text ||
          (typeof data.description === "string" ? data.description : null) ||
          rtype;
        const cleanTitle = formatFhirTitle(rawTitle);
        const auth = Array.isArray(data.author)
          ? (data.author as Array<{ display?: string }>)[0]?.display
          : null;
        const authn = (data.authenticator as { display?: string } | undefined)?.display ?? null;
        const performer = auth || authn || null;
        const custodian = (data.custodian as { display?: string } | undefined)?.display ?? null;

        const contents = Array.isArray(data.content)
          ? (data.content as Array<{ attachment?: { contentType?: string; data?: string; url?: string; title?: string } }>)
          : [];

        let chosenPdf: Buffer | null = null;
        let chosenText = "";
        for (const c of contents) {
          const att = c?.attachment;
          if (!att || typeof att.data !== "string" || !att.data.trim()) continue;
          const ct = (att.contentType || "").toLowerCase();
          const buf = Buffer.from(att.data, "base64");
          if (ct.includes("pdf") && !chosenPdf) {
            chosenPdf = buf;
          } else if (ct.includes("html") && !chosenText) {
            chosenText = stripHtmlToText(buf.toString("utf8"));
          } else if (ct.includes("text") && !chosenText) {
            chosenText = buf.toString("utf8").trim();
          }
        }

        if (chosenPdf || chosenText) {
          const isPdf = Boolean(chosenPdf);
          const headerLines = [cleanTitle];
          if (evDate) headerLines.push(`Date: ${evDate}`);
          if (performer) headerLines.push(`Provider: ${performer}`);
          if (custodian) headerLines.push(`Facility: ${custodian}`);
          headerLines.push("Source: Apple Health / FHIR DocumentReference");
          const docText = isPdf
            ? (typeof data.description === "string" ? data.description : cleanTitle)
            : `${headerLines.join("\n")}\n\n=== NOTE ===\n${chosenText}`;
          const cls = classifyHealthDocument(cleanTitle, isPdf ? ".pdf" : ".txt", docText);
          const docType = cls.docType === "other" ? "clinical_note" : cls.docType;
          const docFilename = `${evDate || "undated"}_${safeSlug(cleanTitle)}.${isPdf ? "pdf" : "txt"}`;
          const docTitle = `${cleanTitle}${evDate ? ` (${evDate})` : ""}`;
          const findings = chosenText ? chosenText.slice(0, 280) : cleanTitle;

          const docRes = upsertFhirDocument(db, {
            filename: docFilename,
            fileExt: isPdf ? ".pdf" : ".txt",
            content: isPdf ? chosenPdf! : Buffer.from(docText, "utf8"),
            category: cls.category,
            docType,
            docDate: evDate,
            provider: performer,
            facility: custodian || cls.facility,
            title: docTitle,
            extractedText: docText,
            summary: findings.slice(0, 400),
          });
          if (docRes.added) documentsAdded += 1;

          const evRes = upsertLinkedFhirEvent(db, {
            rtype,
            evDate,
            rawTitle,
            cleanTitle,
            filename: item.filename,
            performer,
            facility: custodian || cls.facility,
            findings,
            docId: docRes.docId,
          });
          fhirRowsAdded += evRes.rowsAdded;
          eventsUpdated += evRes.eventsUpdated;
        } else {
          const findings =
            "Apple Health reference only — full note was not bundled in export.zip (view in patient portal / MyChart)" +
            (custodian ? ` · ${custodian}` : "");
          const evRes = upsertLinkedFhirEvent(db, {
            rtype,
            evDate,
            rawTitle,
            cleanTitle,
            filename: item.filename,
            performer,
            facility: custodian,
            findings,
            docId: null,
          });
          fhirRowsAdded += evRes.rowsAdded;
          eventsUpdated += evRes.eventsUpdated;
        }
      }
    }
  });

  return { fhirRowsAdded, documentsAdded, eventsUpdated };
}

export async function importAppleHealthZip(
  zipPath: string,
  options: { force?: boolean } = {}
): Promise<AppleHealthImportResult> {
  if (!fs.existsSync(zipPath)) {
    throw new Error(`Apple Health ZIP not found: ${zipPath}`);
  }
  const filename = path.basename(zipPath);
  const zhash = await streamSha256File(zipPath);

  let upgradeOnly = false;
  if (!options.force) {
    const already = withDb(
      (db) =>
        db
          .prepare("SELECT id FROM ingest_runs WHERE source = 'apple_health' AND notes LIKE ?")
          .get(`%sha256=${zhash}%`) as { id?: number } | undefined
    );
    if (already?.id) {
      const pendingUpgrade = withDb(
        (db) =>
          (
            db
              .prepare(
                `SELECT COUNT(*) AS c FROM events
                 WHERE (category = 'diagnosticreport' AND document_id IS NULL)
                    OR (category = 'documentreference' AND findings LIKE 'FHIR DocumentReference (%')`
              )
              .get() as { c: number }
          ).c
      );
      if (pendingUpgrade === 0) {
        return {
          skippedDuplicate: true,
          filename,
          source: "apple_health",
          rawVitalsAdded: 0,
          dailyRollupsUpdated: 0,
          workoutsAdded: 0,
          ecgsAdded: 0,
          fhirRowsAdded: 0,
          documentsAdded: 0,
          eventsUpdated: 0,
          totalRowsAdded: 0,
        };
      }
      upgradeOnly = true;
    }
  }

  let rawVitalsAdded = 0;
  let workoutsAdded = 0;
  let dailyRollupsUpdated = 0;
  let ecgsAdded = 0;
  let fhirRowsAdded = 0;
  let documentsAdded = 0;
  let eventsUpdated = 0;

  if (!upgradeOnly) {
    const entries = await listArchiveEntries(zipPath);
    const xmlEntry = entries.find((n) => {
      const nl = n.replace(/\\/g, "/").toLowerCase();
      return nl === "export.xml" || nl.endsWith("/export.xml");
    });

    if (xmlEntry) {
      const xmlRes = await streamAndIngestExportXml(zipPath, xmlEntry);
      rawVitalsAdded = xmlRes.rawAdded;
      workoutsAdded = xmlRes.workoutsAdded;
      dailyRollupsUpdated = xmlRes.dailyUpdated;
    }
  }

  // Extract ECG CSVs (fresh import) & FHIR JSONs into a transient temp dir
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hv-ah-import-"));
  const synonymMap = loadSynonymMap();
  const fhirFiles: Array<{ filename: string; rawText: string }> = [];
  try {
    const extractPatterns = upgradeOnly ? ["*.json"] : ["*.csv", "*.json"];
    await execFileAsync(
      sevenBin.path7za,
      ["x", zipPath, `-o${tmpDir}`, "-y", "-r", ...extractPatterns],
      { windowsHide: true, maxBuffer: 16 * 1024 * 1024 }
    );

    const walk = (dir: string, out: string[] = []): string[] => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full, out);
        else if (ent.isFile()) out.push(full);
      }
      return out;
    };

    for (const full of walk(tmpDir)) {
      const lower = full.replace(/\\/g, "/").toLowerCase();
      if (!upgradeOnly && lower.includes("electrocardiograms/") && lower.endsWith(".csv")) {
        ecgsAdded += ingestEcgCsv(path.basename(full), fs.readFileSync(full, "utf8"));
      } else if (lower.includes("clinical-records/") && lower.endsWith(".json")) {
        fhirFiles.push({
          filename: path.basename(full),
          rawText: fs.readFileSync(full, "utf8"),
        });
      }
    }
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  }

  if (fhirFiles.length > 0) {
    const batchRes = ingestFhirBatch(fhirFiles, synonymMap, { upgradeOnly });
    fhirRowsAdded = batchRes.fhirRowsAdded;
    documentsAdded = batchRes.documentsAdded;
    eventsUpdated = batchRes.eventsUpdated;
  }

  // Rebuild daily rollups for sparse metrics present in apple_health_raw (fresh import only)
  withWriteDb((db) => {
    if (!upgradeOnly) {
      db.exec(`
        INSERT OR REPLACE INTO apple_health_daily (
          metric, day, unit, sample_count, val_min, val_avg, val_max, val_sum
        )
        SELECT
          record_type AS metric,
          substr(start_date, 1, 10) AS day,
          MAX(unit) AS unit,
          COUNT(*) AS sample_count,
          MIN(value_num) AS val_min,
          ROUND(AVG(value_num), 3) AS val_avg,
          MAX(value_num) AS val_max,
          ROUND(SUM(value_num), 3) AS val_sum
        FROM apple_health_raw
        WHERE value_num IS NOT NULL
        GROUP BY record_type, substr(start_date, 1, 10);
      `);
    }

    const total =
      rawVitalsAdded +
      dailyRollupsUpdated +
      workoutsAdded +
      ecgsAdded +
      fhirRowsAdded +
      documentsAdded +
      eventsUpdated;
    db.prepare(
      `INSERT INTO ingest_runs (run_at, source, files_scanned, files_added, rows_added, notes)
       VALUES (?, ?, 1, ?, ?, ?)`
    ).run(
      new Date().toISOString(),
      upgradeOnly ? "apple_health_fhir_upgrade" : "apple_health",
      upgradeOnly ? documentsAdded : 1,
      total,
      `file=${filename}, sha256=${zhash}` +
        (upgradeOnly ? `, docs_added=${documentsAdded}, events_updated=${eventsUpdated}` : "")
    );
  });

  const totalRowsAdded =
    rawVitalsAdded + dailyRollupsUpdated + workoutsAdded + ecgsAdded + fhirRowsAdded;

  return {
    skippedDuplicate: false,
    filename,
    source: "apple_health",
    rawVitalsAdded,
    dailyRollupsUpdated,
    workoutsAdded,
    ecgsAdded,
    fhirRowsAdded,
    documentsAdded,
    eventsUpdated,
    totalRowsAdded,
  };
}

export async function importRunningCsv(csvPath: string): Promise<AppleHealthImportResult> {
  if (!fs.existsSync(csvPath)) {
    throw new Error(`CSV file not found: ${csvPath}`);
  }
  const filename = path.basename(csvPath);
  const content = fs.readFileSync(csvPath, "utf8").replace(/^\uFEFF/, "");
  const lines = content.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) {
    return {
      skippedDuplicate: false,
      filename,
      source: "running_csv",
      rawVitalsAdded: 0,
      dailyRollupsUpdated: 0,
      workoutsAdded: 0,
      ecgsAdded: 0,
      fhirRowsAdded: 0,
      documentsAdded: 0,
      eventsUpdated: 0,
      totalRowsAdded: 0,
    };
  }

  const headers = parseCsvLine(lines[0]).map((h) => h.trim().toLowerCase());
  const colIdx = (name: string) => headers.findIndex((h) => h === name || h.includes(name));
  const iDate = colIdx("date");
  const iType = colIdx("type");
  const iDist = colIdx("distance");
  const iDur = colIdx("duration");
  const iCal = colIdx("calories");
  const iHr = colIdx("average heart rate");

  let workoutsAdded = 0;
  withWriteDb((db) => {
    const person = loadVaultExtractorConfig().defaultPerson;
    const stmt = db.prepare(
      `INSERT OR IGNORE INTO workouts (
        person, workout_date, activity_type, duration_min, distance_miles,
        calories, avg_hr, source_system, source_file, dedup_key
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'running_csv', ?, ?)`
    );
    db.exec("BEGIN IMMEDIATE;");
    try {
      for (let i = 1; i < lines.length; i++) {
        const row = parseCsvLine(lines[i]);
        const wdate = (iDate >= 0 ? row[iDate] : "").trim();
        if (!wdate) continue;
        const wtype = (iType >= 0 ? row[iType] : "Running").trim() || "Running";
        const dist = iDist >= 0 ? parseFloatOpt(row[iDist]) : null;
        const dur = iDur >= 0 ? parseDurationMinutes(row[iDur]) : null;
        const cal = iCal >= 0 ? parseFloatOpt(row[iCal]) : null;
        const avgHr = iHr >= 0 ? parseFloatOpt(row[iHr]) : null;
        const dkey = makeDedupKey("running_csv", wdate, wtype, dist ?? "", dur ?? "");
        workoutsAdded += stmt.run(person, wdate, wtype, dur, dist, cal, avgHr, filename, dkey).changes;
      }
      db.prepare(
        `INSERT INTO ingest_runs (run_at, source, files_scanned, files_added, rows_added, notes)
         VALUES (?, 'running_csv', 1, 1, ?, ?)`
      ).run(new Date().toISOString(), workoutsAdded, `file=${filename}`);
      db.exec("COMMIT;");
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    }
  });

  return {
    skippedDuplicate: false,
    filename,
    source: "running_csv",
    rawVitalsAdded: 0,
    dailyRollupsUpdated: 0,
    workoutsAdded,
    ecgsAdded: 0,
    fhirRowsAdded: 0,
    documentsAdded: 0,
    eventsUpdated: 0,
    totalRowsAdded: workoutsAdded,
  };
}

export async function importHealthDataFile(filePath: string): Promise<AppleHealthImportResult> {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".zip") return importAppleHealthZip(filePath);
  if (ext === ".csv") return importRunningCsv(filePath);
  throw new Error(`Unsupported health data file type: ${ext || "(none)"}. Choose a .zip or .csv file.`);
}
