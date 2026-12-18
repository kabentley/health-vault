"""Streaming Apple Health export.zip ingester (vitals, workouts, ECGs, sleep, and FHIR clinical records)."""

from __future__ import annotations

import csv
import datetime as dt
import html
import io
import json
import re
import sys
import zipfile
from collections import defaultdict
from pathlib import Path
from typing import Any, BinaryIO

sys.path.insert(0, str(Path(__file__).resolve().parent))
from db import (
    canonicalize_biomarker,
    connect_write,
    load_config,
    make_dedup_key,
    make_lab_dedup_key,
    sha256_file,
)


SPARSE_RAW_METRICS = {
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
}

ASLEEP_VALUES = {
    "HKCategoryValueSleepAnalysisAsleep",
    "HKCategoryValueSleepAnalysisAsleepCore",
    "HKCategoryValueSleepAnalysisAsleepDeep",
    "HKCategoryValueSleepAnalysisAsleepREM",
    "HKCategoryValueSleepAnalysisAsleepUnspecified",
}

# Precompiled bytes extractors for fast streaming over multi-GB export.xml
_RE_TYPE = re.compile(rb' type="([^"]+)"')
_RE_START = re.compile(rb' startDate="([^"]+)"')
_RE_END = re.compile(rb' endDate="([^"]+)"')
_RE_VAL = re.compile(rb' value="([^"]+)"')
_RE_UNIT = re.compile(rb' unit="([^"]+)"')
_RE_SRC = re.compile(rb' sourceName="([^"]+)"')

_RE_WTYPE = re.compile(rb' workoutActivityType="([^"]+)"')
_RE_DUR = re.compile(rb' duration="([^"]+)"')
_RE_DUR_UNIT = re.compile(rb' durationUnit="([^"]+)"')
_RE_DIST = re.compile(rb' totalDistance="([^"]+)"')
_RE_DIST_UNIT = re.compile(rb' totalDistanceUnit="([^"]+)"')
_RE_ENERGY = re.compile(rb' totalEnergyBurned="([^"]+)"')
_RE_WS_SUM = re.compile(rb' sum="([^"]+)"')
_RE_WS_AVG = re.compile(rb' average="([^"]+)"')


def _battr(pat: re.Pattern[bytes], line: bytes) -> str | None:
    m = pat.search(line)
    if not m:
        return None
    s = m.group(1).decode("utf-8", errors="replace")
    return html.unescape(s) if "&" in s else s


def _clean_hk_type(raw: str) -> str:
    for prefix in (
        "HKQuantityTypeIdentifier",
        "HKCategoryTypeIdentifier",
        "HKCorrelationTypeIdentifier",
        "HKWorkoutActivityType",
        "HKDataType",
    ):
        if raw.startswith(prefix):
            return raw[len(prefix):]
    return raw


def _normalize_ah_dt(raw: str | None) -> str | None:
    if not raw:
        return None
    s = raw.strip()
    if len(s) >= 19 and s[4] == "-" and s[7] == "-" and s[10] == " ":
        return s[:19]
    if len(s) >= 10 and s[4] == "-" and s[7] == "-":
        return s[:10]
    m = re.match(r"^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})", s)
    if m:
        return f"{m.group(1)} {m.group(2)}"
    return s


def _parse_float(raw: str | None) -> float | None:
    if raw is None or raw == "":
        return None
    try:
        return float(raw)
    except ValueError:
        return None


def _parse_epoch_sec(dt_str: str | None) -> float | None:
    if not dt_str or len(dt_str) < 19:
        return None
    try:
        return dt.datetime.strptime(dt_str[:19], "%Y-%m-%d %H:%M:%S").timestamp()
    except ValueError:
        return None


def _sleep_wake_day(end_dt_str: str) -> str:
    """Bucket sleep segments ending between 18:00 and 23:59 onto the following wake-up date."""
    if len(end_dt_str) >= 19:
        try:
            d = dt.datetime.strptime(end_dt_str[:19], "%Y-%m-%d %H:%M:%S")
            return (d + dt.timedelta(hours=6)).strftime("%Y-%m-%d")
        except ValueError:
            pass
    return end_dt_str[:10]


def _merge_interval_hours(intervals: list[tuple[float, float]]) -> float:
    if not intervals:
        return 0.0
    intervals.sort()
    merged_start, merged_end = intervals[0]
    total_sec = 0.0
    for s, e in intervals[1:]:
        if s <= merged_end:
            if e > merged_end:
                merged_end = e
        else:
            total_sec += max(0.0, merged_end - merged_start)
            merged_start, merged_end = s, e
    total_sec += max(0.0, merged_end - merged_start)
    return round(min(24.0, total_sec / 3600.0), 3)


def _normalize_fhir_flag(interp: Any) -> str | None:
    raw = None
    if isinstance(interp, dict):
        ic = interp.get("coding") or []
        raw = interp.get("text") or (ic[0].get("code") if ic else None)
    elif isinstance(interp, list) and interp:
        ic = interp[0].get("coding") or []
        raw = interp[0].get("text") or (ic[0].get("code") if ic else None)
    if not raw:
        return None
    f = str(raw).strip().upper()
    mapping = {
        "H": "H",
        "HIGH": "H",
        "HH": "HH",
        "CRITICAL HIGH": "HH",
        "L": "L",
        "LOW": "L",
        "LL": "LL",
        "CRITICAL LOW": "LL",
        "A": "A",
        "ABNORMAL": "A",
    }
    return mapping.get(f)


def _stream_export_xml(conn, xml_stream: BinaryIO, person: str = "Patient") -> tuple[int, int, int]:
    """Stream export.xml line-by-line in bytes; aggregate daily rollups and insert sparse raw metrics + workouts."""
    raw_batch: list[tuple[Any, ...]] = []
    workout_batch: list[tuple[Any, ...]] = []
    # daily[(metric, day)] = [unit, count, vmin, vmax, vsum]
    daily: dict[tuple[str, str], list[Any]] = {}
    sleep_intervals: dict[str, list[tuple[float, float]]] = defaultdict(list)

    raw_inserted = 0
    workouts_inserted = 0

    def flush_raw() -> None:
        nonlocal raw_inserted
        if not raw_batch:
            return
        cur = conn.executemany(
            """
            INSERT OR IGNORE INTO apple_health_raw (
                record_type, start_date, end_date, value_num,
                value_text, unit, source_name, dedup_key
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            raw_batch,
        )
        raw_inserted += cur.rowcount if cur.rowcount >= 0 else 0
        raw_batch.clear()

    def flush_workouts() -> None:
        nonlocal workouts_inserted
        if not workout_batch:
            return
        cur = conn.executemany(
            """
            INSERT OR IGNORE INTO workouts (
                person, workout_date, activity_type, duration_min,
                distance_miles, calories, avg_hr, source_system, source_file, dedup_key
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            workout_batch,
        )
        workouts_inserted += cur.rowcount if cur.rowcount >= 0 else 0
        workout_batch.clear()

    in_workout = False
    cur_wo: dict[str, Any] = {}

    def finalize_workout() -> None:
        nonlocal in_workout, cur_wo
        if not cur_wo:
            in_workout = False
            return
        start_dt = cur_wo["start_dt"]
        wtype = cur_wo["wtype"]
        dur = cur_wo["dur"]
        dist = cur_wo["dist"]
        cal = cur_wo["cal"]
        avg_hr = cur_wo["avg_hr"]
        src = cur_wo["src"]
        if start_dt:
            dkey = make_dedup_key("apple_health", start_dt, wtype, dur or "", dist or "")
            workout_batch.append(
                (person, start_dt, wtype, dur, dist, cal, avg_hr, "apple_health", src, dkey)
            )
            if len(workout_batch) >= 1000:
                flush_workouts()
        in_workout = False
        cur_wo = {}

    for line in xml_stream:
        if b"<Record " in line:
            raw_type = _battr(_RE_TYPE, line)
            if not raw_type:
                continue
            rtype = _clean_hk_type(raw_type)
            start_dt = _normalize_ah_dt(_battr(_RE_START, line))
            if not start_dt:
                continue
            val_raw = _battr(_RE_VAL, line) or ""

            if rtype == "SleepAnalysis":
                if val_raw in ASLEEP_VALUES:
                    end_dt = _normalize_ah_dt(_battr(_RE_END, line))
                    s_ep = _parse_epoch_sec(start_dt)
                    e_ep = _parse_epoch_sec(end_dt)
                    if s_ep is not None and e_ep is not None and e_ep > s_ep:
                        wake_day = _sleep_wake_day(end_dt or start_dt)
                        sleep_intervals[wake_day].append((s_ep, e_ep))
                continue

            val_num = _parse_float(val_raw)
            unit = _battr(_RE_UNIT, line)
            if val_num is not None:
                day = start_dt[:10]
                key = (rtype, day)
                acc = daily.get(key)
                if acc is None:
                    daily[key] = [unit, 1, val_num, val_num, val_num]
                else:
                    if not acc[0] and unit:
                        acc[0] = unit
                    acc[1] += 1
                    if val_num < acc[2]:
                        acc[2] = val_num
                    if val_num > acc[3]:
                        acc[3] = val_num
                    acc[4] += val_num

            if rtype in SPARSE_RAW_METRICS:
                end_dt = _normalize_ah_dt(_battr(_RE_END, line))
                src = _battr(_RE_SRC, line)
                dkey = make_dedup_key(rtype, start_dt, end_dt or "", val_raw, unit or "", src or "")
                raw_batch.append(
                    (rtype, start_dt, end_dt, val_num, val_raw, unit, src, dkey)
                )
                if len(raw_batch) >= 10000:
                    flush_raw()

        elif b"<Workout " in line:
            if in_workout:
                finalize_workout()
            wtype_raw = _battr(_RE_WTYPE, line) or "Workout"
            wtype = _clean_hk_type(wtype_raw)
            start_dt = _normalize_ah_dt(_battr(_RE_START, line))
            dur = _parse_float(_battr(_RE_DUR, line))
            dur_unit = (_battr(_RE_DUR_UNIT, line) or "min").lower()
            if dur is not None and dur_unit.startswith("s"):
                dur = round(dur / 60.0, 2)
            dist = _parse_float(_battr(_RE_DIST, line))
            dist_unit = (_battr(_RE_DIST_UNIT, line) or "").lower()
            if dist is not None and dist_unit == "km":
                dist = round(dist * 0.621371, 3)
            cal = _parse_float(_battr(_RE_ENERGY, line))
            src = _battr(_RE_SRC, line) or "apple_health"
            cur_wo = {
                "wtype": wtype,
                "start_dt": start_dt,
                "dur": round(dur, 2) if dur is not None else None,
                "dist": round(dist, 3) if dist is not None else None,
                "cal": round(cal, 1) if cal is not None else None,
                "avg_hr": None,
                "src": src,
            }
            if line.rstrip().endswith(b"/>"):
                finalize_workout()
            else:
                in_workout = True

        elif in_workout:
            if b"<WorkoutStatistics " in line:
                ws_type = _battr(_RE_TYPE, line) or ""
                if "ActiveEnergyBurned" in ws_type and cur_wo["cal"] is None:
                    val = _parse_float(_battr(_RE_WS_SUM, line))
                    if val is not None:
                        cur_wo["cal"] = round(val, 1)
                elif "Distance" in ws_type and cur_wo["dist"] is None:
                    val = _parse_float(_battr(_RE_WS_SUM, line))
                    unit = (_battr(_RE_UNIT, line) or "").lower()
                    if val is not None:
                        if unit == "km":
                            val *= 0.621371
                        elif unit == "m":
                            val /= 1609.344
                        cur_wo["dist"] = round(val, 3)
                elif "HeartRate" in ws_type and cur_wo["avg_hr"] is None:
                    val = _parse_float(_battr(_RE_WS_AVG, line))
                    if val is not None:
                        cur_wo["avg_hr"] = round(val, 1)
            elif b"</Workout>" in line:
                finalize_workout()

    if in_workout:
        finalize_workout()
    flush_raw()
    flush_workouts()

    daily_rows = [
        (metric, day, acc[0], acc[1], round(acc[2], 3), round(acc[4] / acc[1], 3), round(acc[3], 3), round(acc[4], 3))
        for (metric, day), acc in daily.items()
    ]
    # Add merged SleepHours directly so nightly total hours are NOT divided by sleep-stage count
    for wake_day, ivs in sleep_intervals.items():
        hrs = _merge_interval_hours(ivs)
        if hrs > 0:
            daily_rows.append(("SleepHours", wake_day, "hr", len(ivs), hrs, hrs, hrs, hrs))
    for i in range(0, len(daily_rows), 10000):
        conn.executemany(
            """
            INSERT OR REPLACE INTO apple_health_daily (
                metric, day, unit, sample_count, val_min, val_avg, val_max, val_sum
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            daily_rows[i : i + 10000],
        )

    return raw_inserted, workouts_inserted, len(daily_rows)


def _rebuild_daily_rollups(conn) -> None:
    """Recompute daily rollups only for metrics present in apple_health_raw (never wipes XML-only daily metrics)."""
    conn.execute(
        """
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
        """
    )


def _ingest_ecg_csv(conn, name: str, raw_bytes: bytes, person: str = "Patient") -> int:
    text = raw_bytes.decode("utf-8-sig", errors="replace")
    meta: dict[str, str] = {}
    reader = csv.reader(io.StringIO(text))
    for i, row in enumerate(reader):
        if i > 15 or len(row) < 2:
            break
        if row[0].strip():
            meta[row[0].strip()] = row[1].strip()
    rec_date = _normalize_ah_dt(meta.get("Recorded Date")) or dt.date.today().isoformat()
    classification = meta.get("Classification", "ECG Recording")
    symptoms = meta.get("Symptoms", "")
    device = meta.get("Device", "Apple Watch")
    avg_hr = meta.get("Average Heart Rate", "")
    parts = [f"Classification: {classification}"]
    if avg_hr:
        parts.append(f"Avg HR: {avg_hr}")
    if symptoms:
        parts.append(f"Symptoms: {symptoms}")
    parts.append(f"Device: {device}")
    parts.append(f"File: {name}")
    findings = "; ".join(parts)
    dkey = make_dedup_key("apple_ecg", rec_date, name)
    cur = conn.execute(
        """
        INSERT OR IGNORE INTO events (
            person, event_date, category, title, provider, facility, findings, document_id, dedup_key
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
        """,
        (person, rec_date[:10], "ecg", f"Apple Watch ECG ({classification})", "Apple Watch", None, findings, dkey),
    )
    return cur.rowcount


def _insert_fhir_observation(
    conn,
    raw_name: str,
    loinc: str | None,
    test_date: str | None,
    vq: dict[str, Any],
    val_str_fallback: str | None,
    ranges: list[Any],
    flag: str | None,
    comments: str | None,
    synonym_map: dict[str, list[str]],
    person: str = "Patient",
) -> int:
    val_num = vq.get("value")
    unit = vq.get("unit") or vq.get("code")
    val_text = str(val_num) if val_num is not None else (val_str_fallback or "")
    if not raw_name or not val_text:
        return 0

    ref_low = ref_high = None
    ref_text = None
    if ranges and isinstance(ranges, list):
        r0 = ranges[0]
        ref_low = (r0.get("low") or {}).get("value")
        ref_high = (r0.get("high") or {}).get("value")
        ref_text = r0.get("text") or (
            f"{ref_low}-{ref_high}" if ref_low is not None and ref_high is not None else None
        )
        if ref_low is None and ref_high is None and ref_text:
            m = re.search(r"(\d+(?:\.\d+)?)\s*[-–]\s*(\d+(?:\.\d+)?)", str(ref_text))
            if m:
                ref_low, ref_high = float(m.group(1)), float(m.group(2))

    canon = canonicalize_biomarker(raw_name, synonym_map)
    val_num_f = float(val_num) if val_num is not None else _parse_float(val_text)
    dkey = make_lab_dedup_key(person, test_date, canon, val_num_f, val_text)
    cur = conn.execute(
        """
        INSERT OR IGNORE INTO lab_results (
            person, test_date, canonical_name, raw_name, value_num,
            value_text, unit, ref_low, ref_high, ref_text, flag,
            loinc_code, source_system, document_id, page_num, notes, dedup_key
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
        """,
        (
            person,
            test_date,
            canon,
            raw_name,
            val_num_f,
            val_text,
            unit,
            ref_low,
            ref_high,
            ref_text,
            flag,
            loinc,
            "apple_health_fhir",
            comments,
            dkey,
        ),
    )
    return cur.rowcount


def _ingest_fhir_json(
    conn, filename: str, raw_bytes: bytes, synonym_map: dict[str, list[str]], person: str = "Patient"
) -> int:
    data = json.loads(raw_bytes.decode("utf-8", errors="replace"))
    rtype = data.get("resourceType", "")
    added = 0

    if rtype == "Observation":
        code_obj = data.get("code", {})
        codings = code_obj.get("coding", []) if isinstance(code_obj, dict) else []
        raw_name = (
            code_obj.get("text")
            or (codings[0].get("display") if codings else None)
            or filename
        )
        loinc = next(
            (c.get("code") for c in codings if "loinc" in (c.get("system") or "").lower()),
            None,
        )
        test_date = (
            data.get("effectiveDateTime")
            or (data.get("effectivePeriod") or {}).get("start")
            or data.get("issued")
            or ""
        )[:10] or None
        flag = _normalize_fhir_flag(data.get("interpretation"))
        comments = data.get("comments") or (
            data.get("note", [{}])[0].get("text") if isinstance(data.get("note"), list) and data.get("note") else None
        )
        ranges = data.get("referenceRange") or []

        components = data.get("component") or []
        if components and not data.get("valueQuantity") and not data.get("valueString"):
            for comp in components:
                c_obj = comp.get("code") or {}
                c_codings = c_obj.get("coding") or []
                c_name = c_obj.get("text") or (c_codings[0].get("display") if c_codings else raw_name)
                c_loinc = next(
                    (c.get("code") for c in c_codings if "loinc" in (c.get("system") or "").lower()),
                    loinc,
                )
                c_vq = comp.get("valueQuantity") or {}
                c_fb = comp.get("valueString") or ((comp.get("valueCodeableConcept") or {}).get("text"))
                c_flag = _normalize_fhir_flag(comp.get("interpretation")) or flag
                added += _insert_fhir_observation(
                    conn, c_name, c_loinc, test_date, c_vq, c_fb,
                    comp.get("referenceRange") or ranges, c_flag, comments, synonym_map,
                    person,
                )
        else:
            vq = data.get("valueQuantity") or {}
            fb = data.get("valueString") or ((data.get("valueCodeableConcept") or {}).get("text"))
            added += _insert_fhir_observation(
                conn, raw_name, loinc, test_date, vq, fb, ranges, flag, comments, synonym_map,
                person,
            )

    elif rtype in ("Condition", "Procedure", "DiagnosticReport", "Encounter", "DocumentReference", "AllergyIntolerance"):
        ev_date = (
            data.get("onsetDateTime")
            or data.get("performedDateTime")
            or data.get("effectiveDateTime")
            or data.get("recordedDate")
            or data.get("date")
            or (data.get("context") or {}).get("period", {}).get("start")
            or (data.get("period") or {}).get("start")
            or data.get("dateRecorded")
            or data.get("issued")
            or ""
        )[:10] or None
        title = (
            (data.get("code") or {}).get("text")
            or ((data.get("type") or {}).get("text") if isinstance(data.get("type"), dict) else None)
        )
        if not title and isinstance(data.get("type"), list) and data.get("type"):
            title = data["type"][0].get("text")
        if not title and isinstance(data.get("category"), list) and data.get("category"):
            title = data["category"][0].get("text")
        title = title or rtype

        performer = None
        if isinstance(data.get("performer"), list) and data.get("performer"):
            performer = data["performer"][0].get("display")
        elif isinstance(data.get("author"), list) and data.get("author"):
            performer = data["author"][0].get("display")
        elif isinstance(data.get("resultsInterpreter"), list) and data.get("resultsInterpreter"):
            performer = data["resultsInterpreter"][0].get("display")

        conclusion = data.get("conclusion") or data.get("description") or f"FHIR {rtype} ({filename})"
        dkey = make_dedup_key("fhir_event", rtype, ev_date or "", title, filename)
        cur = conn.execute(
            """
            INSERT OR IGNORE INTO events (
                person, event_date, category, title, provider, facility, findings, document_id, dedup_key
            ) VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, ?)
            """,
            (person, ev_date, rtype.lower(), title, performer, conclusion, dkey),
        )
        added += cur.rowcount

    elif rtype in ("MedicationOrder", "MedicationRequest", "MedicationStatement"):
        med_name = (
            (data.get("medicationCodeableConcept") or {}).get("text")
            or (data.get("medicationReference") or {}).get("display")
            or filename
        )
        start_d = (data.get("authoredOn") or data.get("dateWritten") or "")[:10] or None
        status = data.get("status")
        dosage = None
        di = data.get("dosageInstruction")
        if isinstance(di, list) and di:
            dosage = di[0].get("text")
        prescriber = (data.get("requester") or {}).get("display") if isinstance(data.get("requester"), dict) else None
        dkey = make_dedup_key("fhir_med", med_name, start_d or "")
        cur = conn.execute(
            """
            INSERT OR IGNORE INTO medications (
                person, name, dosage, status, start_date, end_date, prescriber, source_system, document_id, dedup_key
            ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?)
            """,
            (person, med_name, dosage, status, start_d, prescriber, "apple_health_fhir", dkey),
        )
        added += cur.rowcount

    elif rtype == "Immunization":
        vname = (data.get("vaccineCode") or {}).get("text") or filename
        vdate = (data.get("occurrenceDateTime") or data.get("date") or "")[:10] or None
        dkey = make_dedup_key("fhir_imm", vname, vdate or "")
        cur = conn.execute(
            """
            INSERT OR IGNORE INTO immunizations (
                person, vaccine_name, admin_date, source_system, document_id, dedup_key
            ) VALUES (?, ?, ?, ?, NULL, ?)
            """,
            (person, vname, vdate, "apple_health_fhir", dkey),
        )
        added += cur.rowcount

    return added


def ingest_apple_health(
    config_path: str | Path | None = None, force: bool = False
) -> dict[str, int]:
    cfg = load_config(config_path)
    inbox_dir = Path(cfg["vault_root"]) / "inbox" / "apple-health"
    synonym_map = cfg.get("biomarker_synonyms", {})
    default_person = cfg.get("default_person", "Patient")
    if not inbox_dir.exists():
        print("Apple Health inbox folder does not exist; skipping.")
        return {"files_scanned": 0, "files_added": 0, "rows_added": 0}

    zips = sorted(inbox_dir.glob("*.zip"))
    if not zips:
        print("No Apple Health export.zip files found in inbox/apple-health; skipping.")
        return {"files_scanned": 0, "files_added": 0, "rows_added": 0}

    conn = connect_write(cfg["db_path"])
    files_scanned = 0
    files_added = 0
    rows_added = 0

    try:
        for zpath in zips:
            files_scanned += 1
            zhash = sha256_file(zpath)
            if not force:
                prev = conn.execute(
                    "SELECT id FROM ingest_runs WHERE source = 'apple_health' AND notes LIKE ?",
                    (f"%sha256={zhash}%",),
                ).fetchone()
                if prev:
                    continue

            files_added += 1
            with zipfile.ZipFile(zpath, "r") as zf:
                names = zf.namelist()
                xml_name = next(
                    (n for n in names if n.lower().endswith("/export.xml") or n.lower() == "export.xml"),
                    None,
                )
                if xml_name:
                    with zf.open(xml_name, "r") as xml_f:
                        rec_cnt, wo_cnt, daily_cnt = _stream_export_xml(conn, xml_f, default_person)
                        rows_added += rec_cnt + wo_cnt + daily_cnt

                for n in names:
                    nl = n.lower()
                    if "electrocardiograms/" in nl and nl.endswith(".csv"):
                        rows_added += _ingest_ecg_csv(conn, Path(n).name, zf.read(n), default_person)
                    elif "clinical-records/" in nl and nl.endswith(".json"):
                        rows_added += _ingest_fhir_json(conn, Path(n).name, zf.read(n), synonym_map, default_person)

            _rebuild_daily_rollups(conn)
            conn.execute(
                """
                INSERT INTO ingest_runs (run_at, source, files_scanned, files_added, rows_added, notes)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (
                    dt.datetime.now().isoformat(timespec="seconds"),
                    "apple_health",
                    1,
                    1,
                    rows_added,
                    f"file={zpath.name}, sha256={zhash}",
                ),
            )
        conn.commit()
    finally:
        conn.close()

    return {
        "files_scanned": files_scanned,
        "files_added": files_added,
        "rows_added": rows_added,
    }


def refresh_sleep_hours(config_path: str | Path | None = None) -> dict[str, int]:
    """Recompute only SleepHours nightly rollups from export.zip files in inbox/apple-health."""
    cfg = load_config(config_path)
    inbox_dir = Path(cfg["vault_root"]) / "inbox" / "apple-health"
    zips = sorted(inbox_dir.glob("*.zip")) if inbox_dir.exists() else []
    if not zips:
        return {"files_scanned": 0, "nights_written": 0}

    sleep_intervals: dict[str, list[tuple[float, float]]] = defaultdict(list)
    for zpath in zips:
        with zipfile.ZipFile(zpath, "r") as zf:
            xml_name = next(
                (n for n in zf.namelist() if n.lower().endswith("/export.xml") or n.lower() == "export.xml"),
                None,
            )
            if not xml_name:
                continue
            with zf.open(xml_name, "r") as xml_f:
                for line in xml_f:
                    if b"SleepAnalysis" not in line or b"<Record " not in line:
                        continue
                    val_raw = _battr(_RE_VAL, line) or ""
                    if val_raw not in ASLEEP_VALUES:
                        continue
                    start_dt = _normalize_ah_dt(_battr(_RE_START, line))
                    end_dt = _normalize_ah_dt(_battr(_RE_END, line))
                    if not start_dt:
                        continue
                    s_ep = _parse_epoch_sec(start_dt)
                    e_ep = _parse_epoch_sec(end_dt)
                    if s_ep is not None and e_ep is not None and e_ep > s_ep:
                        wake_day = _sleep_wake_day(end_dt or start_dt)
                        sleep_intervals[wake_day].append((s_ep, e_ep))

    rows = []
    for wake_day, ivs in sorted(sleep_intervals.items()):
        hrs = _merge_interval_hours(ivs)
        if hrs > 0:
            rows.append(("SleepHours", wake_day, "hr", len(ivs), hrs, hrs, hrs, hrs))

    conn = connect_write(cfg["db_path"])
    try:
        conn.execute("DELETE FROM apple_health_daily WHERE metric = 'SleepHours'")
        conn.executemany(
            """
            INSERT OR REPLACE INTO apple_health_daily (
                metric, day, unit, sample_count, val_min, val_avg, val_max, val_sum
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            rows,
        )
        conn.commit()
    finally:
        conn.close()

    return {"files_scanned": len(zips), "nights_written": len(rows)}


if __name__ == "__main__":
    if "--sleep-only" in sys.argv:
        print("SleepHours refresh summary:", refresh_sleep_hours())
    else:
        print("Apple Health ingestion summary:", ingest_apple_health())
