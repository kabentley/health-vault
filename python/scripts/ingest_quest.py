"""Ingest Quest Diagnostics PDFs, FHIR JSONs, and C-CDA XMLs dropped in inbox/quest."""

from __future__ import annotations

import datetime as dt
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from db import (
    canonicalize_biomarker,
    connect_write,
    load_config,
    make_dedup_key,
    make_lab_dedup_key,
    sha256_file,
)
from ingest_apple_health import _ingest_fhir_json
from ingest_dropbox import (
    extract_doc_date,
    extract_pdf_content,
    make_summary,
    parse_clean_lab_lines,
)


def _ingest_ccda_xml(conn, path: Path, synonym_map: dict[str, list[str]], person: str = "Patient") -> int:
    tree = ET.parse(str(path))
    root = tree.getroot()
    ns_strip = lambda t: t.split("}")[-1] if "}" in t else t
    added = 0
    for elem in root.iter():
        if ns_strip(elem.tag) != "observation":
            continue
        code_el = next((c for c in elem if ns_strip(c.tag) == "code"), None)
        val_el = next((c for c in elem if ns_strip(c.tag) == "value"), None)
        time_el = next((c for c in elem if ns_strip(c.tag) == "effectiveTime"), None)
        if code_el is None or val_el is None:
            continue
        raw_name = code_el.attrib.get("displayName") or ""
        if not raw_name:
            continue
        loinc = code_el.attrib.get("code")
        val_str = val_el.attrib.get("value") or (val_el.text or "").strip()
        if not val_str:
            continue
        unit = val_el.attrib.get("unit")
        raw_dt = time_el.attrib.get("value", "") if time_el is not None else ""
        test_date = f"{raw_dt[:4]}-{raw_dt[4:6]}-{raw_dt[6:8]}" if len(raw_dt) >= 8 else None
        try:
            val_num = float(val_str)
        except ValueError:
            val_num = None
        canon = canonicalize_biomarker(raw_name, synonym_map)
        dkey = make_lab_dedup_key(person, test_date, canon, val_num, val_str)
        cur = conn.execute(
            """
            INSERT OR IGNORE INTO lab_results (
                person, test_date, canonical_name, raw_name, value_num,
                value_text, unit, ref_low, ref_high, ref_text, flag,
                loinc_code, source_system, document_id, page_num, notes, dedup_key
            ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, NULL, NULL, ?, ?)
            """,
            (
                person, test_date, canon, raw_name, val_num, val_str,
                unit, loinc, "quest_ccda", path.name, dkey,
            ),
        )
        added += cur.rowcount
    return added


def ingest_quest(config_path: str | Path | None = None) -> dict[str, int]:
    cfg = load_config(config_path)
    quest_dir = Path(cfg["vault_root"]) / "inbox" / "quest"
    dob_excludes = set(cfg.get("dob_exclude_dates", []))
    synonym_map = cfg.get("biomarker_synonyms", {})
    default_person = cfg.get("default_person", "Patient")

    if not quest_dir.exists():
        print("Quest inbox folder does not exist; skipping.")
        return {"files_scanned": 0, "files_added": 0, "rows_added": 0}

    files = [p for p in sorted(quest_dir.rglob("*")) if p.is_file() and p.suffix.lower() in {".pdf", ".json", ".xml"}]
    if not files:
        print("No Quest files found in inbox/quest; skipping.")
        return {"files_scanned": 0, "files_added": 0, "rows_added": 0}

    conn = connect_write(cfg["db_path"])
    files_scanned = 0
    files_added = 0
    rows_added = 0

    try:
        for path in files:
            files_scanned += 1
            ext = path.suffix.lower()
            if ext == ".pdf":
                fhash = sha256_file(path)
                if conn.execute("SELECT id FROM documents WHERE sha256 = ?", (fhash,)).fetchone():
                    continue
                stat = path.stat()
                mtime_iso = dt.datetime.fromtimestamp(stat.st_mtime).isoformat(timespec="seconds")
                text, pages, char_count, needs_ocr = extract_pdf_content(path)
                doc_date, date_source = extract_doc_date(text, path.name, mtime_iso, dob_excludes)
                summary = make_summary(text, path.name)
                cur = conn.execute(
                    """
                    INSERT INTO documents (
                        sha256, source_path, source_origin, filename, file_ext,
                        file_size, file_mtime, person, category, doc_type,
                        doc_date, date_source, provider, facility, title,
                        page_count, ocr_char_count, needs_vision_ocr,
                        extracted_text, summary, extraction_status, ingested_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        fhash, str(path), "inbox_quest", path.name, ext,
                        stat.st_size, mtime_iso, default_person, "clinical", "lab",
                        doc_date, date_source, "Quest Diagnostics", "Quest Diagnostics",
                        path.stem, pages, char_count, needs_ocr, text, summary,
                        "needs_vision_ocr" if needs_ocr else "extracted",
                        dt.datetime.now().isoformat(timespec="seconds"),
                    ),
                )
                doc_id = cur.lastrowid
                files_added += 1
                if not needs_ocr:
                    for lr in parse_clean_lab_lines(text, doc_date, doc_id, synonym_map, default_person):
                        lr["source_system"] = "quest_pdf"
                        lcur = conn.execute(
                            """
                            INSERT OR IGNORE INTO lab_results (
                                person, test_date, canonical_name, raw_name, value_num,
                                value_text, unit, ref_low, ref_high, ref_text, flag,
                                loinc_code, source_system, document_id, page_num, notes, dedup_key
                            ) VALUES (
                                :person, :test_date, :canonical_name, :raw_name, :value_num,
                                :value_text, :unit, :ref_low, :ref_high, :ref_text, :flag,
                                :loinc_code, :source_system, :document_id, :page_num, :notes, :dedup_key
                            )
                            """,
                            lr,
                        )
                        rows_added += lcur.rowcount
            elif ext == ".json":
                rows_added += _ingest_fhir_json(conn, path.name, path.read_bytes(), synonym_map, default_person)
            elif ext == ".xml":
                rows_added += _ingest_ccda_xml(conn, path, synonym_map, default_person)

        conn.execute(
            """
            INSERT INTO ingest_runs (run_at, source, files_scanned, files_added, rows_added, notes)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (
                dt.datetime.now().isoformat(timespec="seconds"),
                "quest_inbox",
                files_scanned,
                files_added,
                rows_added,
                None,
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


if __name__ == "__main__":
    print("Quest ingestion summary:", ingest_quest())
