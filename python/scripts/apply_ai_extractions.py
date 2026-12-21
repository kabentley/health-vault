"""Apply persisted AI extraction JSONs from HealthVault/extractions into SQLite."""

from __future__ import annotations

import datetime as dt
import json
import re
import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
from db import (
    canonicalize_biomarker,
    connect_write,
    load_config,
    make_dedup_key,
    make_lab_dedup_key,
)
from ingest_apple_health import _rebuild_daily_rollups


VALID_DOC_TYPES = {
    "lab",
    "physical",
    "procedure",
    "pathology",
    "imaging",
    "blood_pressure",
    "dental",
    "pharmacy",
    "clinical_note",
    "insurance",
    "medicare",
    "receipt",
    "prep",
    "other",
}


def _valid_date(raw: str | None, dob_excludes: set[str] | None = None) -> str | None:
    if not raw:
        return None
    s = str(raw).strip()
    if dob_excludes and any(s.startswith(d) for d in dob_excludes):
        return None
    m = re.match(
        r"^(199\d|20[0-2]\d|2030)(?:-(0[1-9]|1[0-2])(?:-(0[1-9]|[12]\d|3[01]))?)?",
        s,
    )
    if not m:
        return None
    return m.group(0)


def _valid_bp_datetime(raw: str | None, dob_excludes: set[str] | None = None) -> str | None:
    if not raw:
        return None
    s = str(raw).strip()
    if dob_excludes and any(s.startswith(d) for d in dob_excludes):
        return None
    m = re.match(
        r"^(199\d|20[0-2]\d|2030)-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?",
        s,
    )
    if not m:
        return None
    date_part = f"{m.group(1)}-{m.group(2)}-{m.group(3)}"
    if m.group(4) and m.group(5):
        sec = m.group(6) or "00"
        return f"{date_part} {m.group(4)}:{m.group(5)}:{sec}"
    return f"{date_part} 08:00:00"


def _parse_float(val: str | None) -> float | None:
    if not val:
        return None
    cleaned = str(val).strip().lstrip("<>=").replace(",", "")
    m = re.match(r"^-?\d+(?:\.\d+)?", cleaned)
    if not m:
        return None
    try:
        return float(m.group(0))
    except ValueError:
        return None


def _parse_ref_bounds(ref_text: str | None) -> tuple[float | None, float | None]:
    if not ref_text:
        return None, None
    m = re.search(r"(\d+(?:\.\d+)?)\s*[-–]\s*(\d+(?:\.\d+)?)", str(ref_text))
    if not m:
        return None, None
    try:
        return float(m.group(1)), float(m.group(2))
    except ValueError:
        return None, None


def _normalize_flag(raw_flag: str | None) -> str | None:
    if not raw_flag:
        return None
    f = str(raw_flag).strip().upper()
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


def apply_ai_extractions(config_path: str | Path | None = None) -> dict[str, int]:
    cfg = load_config(config_path)
    vault_root = Path(cfg["vault_root"])
    extractions_dir = vault_root / "extractions"
    if not extractions_dir.exists():
        return {"files_scanned": 0, "docs_updated": 0, "labs_added": 0, "bp_added": 0, "events_added": 0, "meds_added": 0, "imms_added": 0}

    json_files = sorted(extractions_dir.glob("*.json"))
    if not json_files:
        return {"files_scanned": 0, "docs_updated": 0, "labs_added": 0, "bp_added": 0, "events_added": 0, "meds_added": 0, "imms_added": 0}

    synonym_map: dict[str, list[str]] = cfg.get("biomarker_synonyms", {})
    default_person: str = cfg.get("default_person", "Patient")
    dob_excludes: set[str] = set(cfg.get("dob_exclude_dates", []))
    conn = connect_write(cfg["db_path"])

    files_scanned = 0
    docs_updated = 0
    labs_added = 0
    bp_added = 0
    events_added = 0
    meds_added = 0
    imms_added = 0

    try:
        for jf in json_files:
            files_scanned += 1
            data: dict[str, Any] = json.loads(jf.read_text(encoding="utf-8"))
            sha256 = data.get("sha256")
            if not sha256:
                continue
            doc_row = conn.execute(
                "SELECT id, doc_date, date_source, doc_type, provider, facility, summary FROM documents WHERE sha256 = ?",
                (sha256,),
            ).fetchone()
            if not doc_row:
                continue

            doc_id = doc_row["id"]
            mode = data.get("mode", "")
            ai_date = _valid_date(data.get("doc_date"), dob_excludes)
            ai_type = (data.get("doc_type") or "").strip().lower()
            if ai_type not in VALID_DOC_TYPES:
                ai_type = ""
            ai_provider = (data.get("provider") or "").strip()
            ai_facility = (data.get("facility") or "").strip()
            ai_summary = (data.get("summary") or "").strip()

            if mode == "vision_pdf":
                ext_text = (data.get("extracted_text") or "").strip()
                char_count = len(re.sub(r"\s+", "", ext_text))
                partial_fails = int(data.get("partial_chunk_failures") or 0)
                new_date = ai_date or doc_row["doc_date"]
                new_date_src = "ai_vision" if ai_date else doc_row["date_source"]
                new_type = ai_type if (ai_type and ai_type != "other") else doc_row["doc_type"]
                new_provider = ai_provider or doc_row["provider"]
                new_facility = ai_facility or doc_row["facility"]
                new_summary = ai_summary or doc_row["summary"]
                needs_ocr = 1 if (char_count == 0 or partial_fails > 0) else 0
                status = "ai_vision_partial" if partial_fails > 0 else "ai_vision_extracted"

                conn.execute(
                    """
                    UPDATE documents
                    SET extracted_text = ?,
                        ocr_char_count = ?,
                        summary = ?,
                        doc_date = ?,
                        date_source = ?,
                        doc_type = ?,
                        provider = ?,
                        facility = ?,
                        needs_vision_ocr = ?,
                        extraction_status = ?
                    WHERE id = ?
                    """,
                    (
                        ext_text,
                        char_count,
                        new_summary,
                        new_date,
                        new_date_src,
                        new_type,
                        new_provider,
                        new_facility,
                        needs_ocr,
                        status,
                        doc_id,
                    ),
                )
                docs_updated += 1
                effective_doc_date = new_date
            else:
                # text_md: preserve existing extracted_text
                existing_date = doc_row["doc_date"] or ""
                existing_src = doc_row["date_source"] or ""
                improve_date = bool(
                    ai_date
                    and (
                        len(ai_date) > len(existing_date)
                        or existing_src in ("file_mtime", "filename", "filename_year", "text_year")
                    )
                )
                new_date = ai_date if improve_date else existing_date
                new_date_src = "ai_structured" if improve_date else existing_src
                new_type = ai_type if (ai_type and ai_type != "other") else doc_row["doc_type"]
                new_provider = ai_provider or doc_row["provider"]
                new_facility = ai_facility or doc_row["facility"]
                new_summary = ai_summary or doc_row["summary"]

                conn.execute(
                    """
                    UPDATE documents
                    SET summary = ?,
                        doc_date = ?,
                        date_source = ?,
                        doc_type = ?,
                        provider = ?,
                        facility = ?,
                        extraction_status = 'ai_structured'
                    WHERE id = ?
                    """,
                    (new_summary, new_date or None, new_date_src or None, new_type, new_provider, new_facility, doc_id),
                )
                docs_updated += 1
                effective_doc_date = new_date

            # Structured lab results
            for lr in data.get("lab_results") or []:
                raw_name = (lr.get("raw_name") or "").strip()
                value_text = str(lr.get("value_text") or "").strip()
                if not raw_name or not value_text:
                    continue
                test_date = _valid_date(lr.get("test_date"), dob_excludes) or effective_doc_date
                canon = canonicalize_biomarker(raw_name, synonym_map)
                unit = (lr.get("unit") or "").strip() or None
                ref_text = (lr.get("ref_text") or "").strip() or None
                ref_low, ref_high = _parse_ref_bounds(ref_text)
                val_num = _parse_float(value_text)
                flag = _normalize_flag(lr.get("flag"))
                page_num = lr.get("page_num")
                dkey = make_lab_dedup_key(default_person, test_date, canon, val_num, value_text)

                cur = conn.execute(
                    """
                    INSERT OR IGNORE INTO lab_results (
                        person, test_date, canonical_name, raw_name, value_num,
                        value_text, unit, ref_low, ref_high, ref_text, flag,
                        loinc_code, source_system, document_id, page_num, notes, dedup_key
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)
                    """,
                    (
                        default_person,
                        test_date,
                        canon,
                        raw_name,
                        val_num,
                        value_text,
                        unit,
                        ref_low,
                        ref_high,
                        ref_text,
                        flag,
                        f"ai_{mode or 'extract'}",
                        doc_id,
                        page_num,
                        None,
                        dkey,
                    ),
                )
                labs_added += cur.rowcount

            # Blood pressure readings
            for bp in data.get("bp_readings") or []:
                bp_dt = _valid_bp_datetime(bp.get("date"), dob_excludes)
                if not bp_dt:
                    continue
                sys_val = bp.get("systolic")
                dia_val = bp.get("diastolic")
                pulse_val = bp.get("pulse")
                for metric, val, unit in (
                    ("BloodPressureSystolic", sys_val, "mmHg"),
                    ("BloodPressureDiastolic", dia_val, "mmHg"),
                    ("HeartRate", pulse_val, "count/min"),
                ):
                    if val is None:
                        continue
                    try:
                        fval = float(val)
                    except (TypeError, ValueError):
                        continue
                    if metric == "BloodPressureSystolic" and not (40 <= fval <= 300):
                        continue
                    if metric == "BloodPressureDiastolic" and not (20 <= fval <= 200):
                        continue
                    if metric == "HeartRate" and not (25 <= fval <= 250):
                        continue
                    dkey = make_dedup_key(metric, bp_dt, bp_dt, fval, unit, "dropbox_bp_pdf")
                    cur = conn.execute(
                        """
                        INSERT OR IGNORE INTO apple_health_raw (
                            record_type, start_date, end_date, value_num,
                            value_text, unit, source_name, dedup_key
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (metric, bp_dt, bp_dt, fval, str(fval), unit, "dropbox_bp_pdf", dkey),
                    )
                    bp_added += cur.rowcount

            # Events
            for ev in data.get("events") or []:
                title = (ev.get("title") or "").strip()
                if not title:
                    continue
                ev_date = _valid_date(ev.get("event_date"), dob_excludes) or effective_doc_date
                cat = (ev.get("category") or ai_type or "clinical").strip().lower()
                findings = (ev.get("findings") or "").strip() or None
                dkey = make_dedup_key("ai_event", ev_date or "", title.lower(), doc_id)
                cur = conn.execute(
                    """
                    INSERT OR IGNORE INTO events (
                        person, event_date, category, title, provider, facility, findings, document_id, dedup_key
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (default_person, ev_date, cat, title, ai_provider or None, ai_facility or None, findings, doc_id, dkey),
                )
                events_added += cur.rowcount

            # Medications
            for md in data.get("medications") or []:
                mname = (md.get("name") or "").strip()
                if not mname:
                    continue
                dosage = (md.get("dosage") or "").strip() or None
                status = (md.get("status") or "").strip() or None
                start_d = _valid_date(md.get("start_date"), dob_excludes) or effective_doc_date
                dkey = make_dedup_key("ai_med", mname.lower(), dosage or "", start_d or "")
                cur = conn.execute(
                    """
                    INSERT OR IGNORE INTO medications (
                        person, name, dosage, status, start_date, end_date, prescriber, source_system, document_id, dedup_key
                    ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)
                    """,
                    (default_person, mname, dosage, status, start_d, ai_provider or None, f"ai_{mode or 'extract'}", doc_id, dkey),
                )
                meds_added += cur.rowcount

            # Immunizations
            for imm in data.get("immunizations") or []:
                vname = (imm.get("vaccine_name") or "").strip()
                if not vname:
                    continue
                admin_d = _valid_date(imm.get("admin_date"), dob_excludes) or effective_doc_date
                dkey = make_dedup_key("ai_imm", vname.lower(), admin_d or "")
                cur = conn.execute(
                    """
                    INSERT OR IGNORE INTO immunizations (
                        person, vaccine_name, admin_date, source_system, document_id, dedup_key
                    ) VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    (default_person, vname, admin_d, f"ai_{mode or 'extract'}", doc_id, dkey),
                )
                imms_added += cur.rowcount

        if bp_added > 0:
            _rebuild_daily_rollups(conn)

        conn.execute(
            """
            INSERT INTO ingest_runs (run_at, source, files_scanned, files_added, rows_added, notes)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (
                dt.datetime.now().isoformat(timespec="seconds"),
                "ai_extractions",
                files_scanned,
                docs_updated,
                labs_added + bp_added + events_added + meds_added + imms_added,
                f"labs={labs_added}, bp_rows={bp_added}, events={events_added}, meds={meds_added}, imms={imms_added}",
            ),
        )
        conn.commit()
    finally:
        conn.close()

    return {
        "files_scanned": files_scanned,
        "docs_updated": docs_updated,
        "labs_added": labs_added,
        "bp_added": bp_added,
        "events_added": events_added,
        "meds_added": meds_added,
        "imms_added": imms_added,
    }


if __name__ == "__main__":
    print("AI extractions apply summary:", apply_ai_extractions())
