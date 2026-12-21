"""Normalize biomarker names and deduplicate lab_results in HealthVault."""

from __future__ import annotations

import datetime as dt
import sys
from collections import defaultdict
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
from db import (
    canonicalize_biomarker,
    connect_write,
    load_config,
    make_lab_dedup_key,
)


SOURCE_PRIORITY = {
    "apple_health_fhir": 6,
    "quest_fhir": 5,
    "quest_ccda": 4,
    "quest_pdf": 3,
    "ai_vision_pdf": 2,
    "ai_text_md": 1,
    "dropbox_pdf": 0,
}


def _score_row(row: dict[str, Any]) -> tuple[int, int, int, int, int, int]:
    return (
        SOURCE_PRIORITY.get(row.get("source_system") or "", 0),
        1 if row.get("loinc_code") else 0,
        1 if row.get("unit") else 0,
        1 if row.get("ref_text") else 0,
        1 if row.get("flag") else 0,
        -(row.get("id") or 0),
    )


_URINE_QUAL_VALS = {
    "NEG", "NEGATIVE", "NP", "NONE SEEN", "TRACE",
    "1+", "2+", "3+", "4+", "+1", "+2", "+3", "+4",
    "0-2", "0-3", "0-4", "0-5", "0 TO 2", "0 TO 3", "0 TO 4", "0 TO 5",
}


def _reclassify_urine_analyte(canon: str, row: dict[str, Any]) -> str:
    val_num = row.get("value_num")
    val_text = (row.get("value_text") or "").strip().upper()
    unit = (row.get("unit") or "").strip().upper()
    ref_text = (row.get("ref_text") or "").strip().upper()

    if canon == "Creatinine":
        if (val_num is not None and val_num > 15.0) or "27.0 - 260.0" in ref_text:
            return "Creatinine, Urine"
    elif canon == "Glucose":
        if val_num is None and (val_text in _URINE_QUAL_VALS or "NEGATIVE" in ref_text or "GM%" in unit):
            return "Glucose, Urine"
    elif canon == "Total Protein":
        if (val_num is None and (val_text in _URINE_QUAL_VALS or "NEGATIVE" in ref_text)) or "MG%" in unit or "0 - 30" in ref_text:
            return "Protein, Urine"
    elif canon == "RBC":
        if val_num is None and ("/HPF" in unit or val_text in _URINE_QUAL_VALS or "< OR = 2" in ref_text or "0 - 4" in ref_text):
            return "RBC, Urine"
    elif canon == "WBC":
        if val_num is None and ("/HPF" in unit or val_text in _URINE_QUAL_VALS or "< OR = 5" in ref_text or "0 - 9" in ref_text):
            return "WBC, Urine"
    return canon


def normalize_labs(config_path: str | Path | None = None) -> dict[str, int]:
    cfg = load_config(config_path)
    synonym_map: dict[str, list[str]] = cfg.get("biomarker_synonyms", {})
    default_person: str = cfg.get("default_person", "Patient")
    conn = connect_write(cfg["db_path"])

    try:
        rows = [dict(r) for r in conn.execute("SELECT * FROM lab_results ORDER BY id ASC").fetchall()]
        rows_before = len(rows)
        if not rows:
            return {"rows_before": 0, "rows_after": 0, "duplicates_removed": 0, "names_updated": 0, "ratios_computed": 0}

        # First pass: canonicalize names and collect highest-priority same-day BUN & serum Creatinine
        bun_by_date: dict[tuple[str, str], tuple[tuple[int, int, int, int, int, int], float]] = {}
        cr_by_date: dict[tuple[str, str], tuple[tuple[int, int, int, int, int, int], float]] = {}
        for r in rows:
            base_name = r["raw_name"] or r["canonical_name"]
            new_canon = canonicalize_biomarker(base_name, synonym_map)
            if not new_canon:
                new_canon = r["canonical_name"]
            new_canon = _reclassify_urine_analyte(new_canon, r)
            r["_new_canon"] = new_canon
            r["_value_changed"] = False

            td = r.get("test_date")
            vn = r.get("value_num")
            if td and vn is not None:
                key = (r.get("person") or default_person, td)
                score = _score_row(r)
                if new_canon == "BUN" and vn > 0:
                    prev = bun_by_date.get(key)
                    if prev is None or score > prev[0]:
                        bun_by_date[key] = (score, float(vn))
                elif new_canon == "Creatinine" and 0.1 <= vn <= 15.0:
                    prev = cr_by_date.get(key)
                    if prev is None or score > prev[0]:
                        cr_by_date[key] = (score, float(vn))

        # Second pass: backfill numeric BUN/Creatinine Ratio when lab suppressed it as SEE NOTE / Not Applicable
        ratios_computed = 0
        for r in rows:
            if (
                r["_new_canon"] == "BUN/Creatinine Ratio"
                and r.get("value_num") is None
                and r.get("test_date")
            ):
                key = (r.get("person") or default_person, r["test_date"])
                bun_entry = bun_by_date.get(key)
                cr_entry = cr_by_date.get(key)
                if bun_entry and cr_entry:
                    bun_v = bun_entry[1]
                    cr_v = cr_entry[1]
                    ratio = round(bun_v / cr_v, 1)
                    orig_text = (r.get("value_text") or "").strip()
                    r["value_num"] = ratio
                    r["value_text"] = f"{ratio:.1f}"
                    if not r.get("unit"):
                        r["unit"] = "calc"
                    if not r.get("ref_text"):
                        r["ref_text"] = "6-22"
                        r["ref_low"] = 6.0
                        r["ref_high"] = 22.0
                    existing_notes = (r.get("notes") or "").strip()
                    if "Calculated from same-day BUN" not in existing_notes:
                        calc_note = f"Calculated from same-day BUN ({bun_v:g}) / Creatinine ({cr_v:g}); lab reported '{orig_text}'"
                        r["notes"] = f"{existing_notes} | {calc_note}" if existing_notes else calc_note
                    r["_value_changed"] = True
                    ratios_computed += 1

        grouped: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for r in rows:
            new_canon = r["_new_canon"]
            new_dkey = make_lab_dedup_key(
                r.get("person") or default_person,
                r.get("test_date"),
                new_canon,
                r.get("value_num"),
                r.get("value_text"),
            )
            r["_new_dkey"] = new_dkey
            grouped[new_dkey].append(r)

        duplicates_removed = 0
        names_updated = 0

        # Clear colliding dedup_keys first so updates cannot hit UNIQUE constraint during swap
        to_delete_ids: list[int] = []
        winners: list[dict[str, Any]] = []

        for dkey, group in grouped.items():
            group_sorted = sorted(group, key=_score_row, reverse=True)
            winner = dict(group_sorted[0])
            losers = group_sorted[1:]

            # Backfill missing fields on winner from any loser
            for field in ("loinc_code", "unit", "ref_text", "ref_low", "ref_high", "flag", "document_id", "page_num", "notes"):
                if winner.get(field) in (None, ""):
                    for loser in losers:
                        if loser.get(field) not in (None, ""):
                            winner[field] = loser[field]
                            break

            for loser in losers:
                to_delete_ids.append(loser["id"])
                duplicates_removed += 1

            winners.append(winner)

        if to_delete_ids:
            for i in range(0, len(to_delete_ids), 500):
                batch = to_delete_ids[i : i + 500]
                placeholders = ",".join("?" for _ in batch)
                conn.execute(f"DELETE FROM lab_results WHERE id IN ({placeholders})", batch)

        for w in winners:
            if (
                w["canonical_name"] != w["_new_canon"]
                or w["dedup_key"] != w["_new_dkey"]
                or w.get("_value_changed")
            ):
                if w["canonical_name"] != w["_new_canon"]:
                    names_updated += 1
                conn.execute(
                    """
                    UPDATE lab_results
                    SET canonical_name = ?,
                        dedup_key = ?,
                        value_num = ?,
                        value_text = ?,
                        loinc_code = ?,
                        unit = ?,
                        ref_text = ?,
                        ref_low = ?,
                        ref_high = ?,
                        flag = ?,
                        document_id = ?,
                        page_num = ?,
                        notes = ?
                    WHERE id = ?
                    """,
                    (
                        w["_new_canon"],
                        w["_new_dkey"],
                        w.get("value_num"),
                        w.get("value_text"),
                        w.get("loinc_code"),
                        w.get("unit"),
                        w.get("ref_text"),
                        w.get("ref_low"),
                        w.get("ref_high"),
                        w.get("flag"),
                        w.get("document_id"),
                        w.get("page_num"),
                        w.get("notes"),
                        w["id"],
                    ),
                )

        rows_after = rows_before - duplicates_removed
        if duplicates_removed > 0 or names_updated > 0 or ratios_computed > 0:
            conn.execute(
                """
                INSERT INTO ingest_runs (run_at, source, files_scanned, files_added, rows_added, notes)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (
                    dt.datetime.now().isoformat(timespec="seconds"),
                    "normalize_labs",
                    rows_before,
                    0,
                    -duplicates_removed,
                    f"duplicates_removed={duplicates_removed}, names_updated={names_updated}, ratios_computed={ratios_computed}",
                ),
            )
        conn.commit()
    finally:
        conn.close()

    return {
        "rows_before": rows_before,
        "rows_after": rows_after,
        "duplicates_removed": duplicates_removed,
        "names_updated": names_updated,
        "ratios_computed": ratios_computed,
    }


if __name__ == "__main__":
    print("Lab normalization summary:", normalize_labs())
