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


def normalize_labs(config_path: str | Path | None = None) -> dict[str, int]:
    cfg = load_config(config_path)
    synonym_map: dict[str, list[str]] = cfg.get("biomarker_synonyms", {})
    default_person: str = cfg.get("default_person", "Patient")
    conn = connect_write(cfg["db_path"])

    try:
        rows = [dict(r) for r in conn.execute("SELECT * FROM lab_results ORDER BY id ASC").fetchall()]
        rows_before = len(rows)
        if not rows:
            return {"rows_before": 0, "rows_after": 0, "duplicates_removed": 0, "names_updated": 0}

        grouped: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for r in rows:
            base_name = r["raw_name"] or r["canonical_name"]
            new_canon = canonicalize_biomarker(base_name, synonym_map)
            # Also normalize if canonical_name already differs from stripped raw_name
            if not new_canon:
                new_canon = r["canonical_name"]
            new_dkey = make_lab_dedup_key(
                r.get("person") or default_person,
                r.get("test_date"),
                new_canon,
                r.get("value_num"),
                r.get("value_text"),
            )
            r["_new_canon"] = new_canon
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
            ):
                if w["canonical_name"] != w["_new_canon"]:
                    names_updated += 1
                conn.execute(
                    """
                    UPDATE lab_results
                    SET canonical_name = ?,
                        dedup_key = ?,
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
        if duplicates_removed > 0 or names_updated > 0:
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
                    f"duplicates_removed={duplicates_removed}, names_updated={names_updated}",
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
    }


if __name__ == "__main__":
    print("Lab normalization summary:", normalize_labs())
