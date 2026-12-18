"""Generate Markdown summaries and per-document transcripts from HealthVault SQLite DB."""

from __future__ import annotations

import datetime as dt
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from db import connect_readonly, load_config


def _file_link(path_str: str) -> str:
    try:
        return Path(path_str).resolve().as_uri()
    except Exception:
        return "file:///" + path_str.replace("\\", "/")


def _safe_slug(name: str) -> str:
    slug = re.sub(r"[^A-Za-z0-9._-]+", "_", name).strip("_")
    return slug[:60] or "document"


def _md_escape(val: str | None) -> str:
    if not val:
        return ""
    return val.replace("|", "\\|").replace("\r", " ").replace("\n", " ").strip()


def build_markdown(config_path: str | Path | None = None) -> dict[str, int]:
    cfg = load_config(config_path)
    vault_root = Path(cfg["vault_root"])
    md_dir = vault_root / "markdown"
    docs_dir = md_dir / "docs"
    docs_dir.mkdir(parents=True, exist_ok=True)

    conn = connect_readonly(cfg["db_path"])
    try:
        docs = conn.execute(
            """
            SELECT * FROM documents
            ORDER BY COALESCE(doc_date, '0000-00-00') DESC, id DESC
            """
        ).fetchall()

        labs = conn.execute(
            """
            SELECT l.*, d.source_path, d.filename
            FROM lab_results l
            LEFT JOIN documents d ON d.id = l.document_id
            ORDER BY l.canonical_name ASC, COALESCE(l.test_date, '0000-00-00') DESC, l.id DESC
            """
        ).fetchall()

        events = conn.execute(
            """
            SELECT e.*, d.source_path, d.filename
            FROM events e
            LEFT JOIN documents d ON d.id = e.document_id
            ORDER BY COALESCE(e.event_date, '0000-00-00') DESC, e.id DESC
            """
        ).fetchall()

        cat_counts = conn.execute(
            "SELECT category, COUNT(*) AS cnt FROM documents GROUP BY category ORDER BY cnt DESC"
        ).fetchall()
        type_counts = conn.execute(
            "SELECT doc_type, COUNT(*) AS cnt FROM documents GROUP BY doc_type ORDER BY cnt DESC"
        ).fetchall()
        ocr_needed = conn.execute(
            """
            SELECT id, doc_date, doc_type, filename, page_count, ocr_char_count, source_path
            FROM documents
            WHERE needs_vision_ocr = 1
            ORDER BY COALESCE(doc_date, '0000-00-00') DESC, id DESC
            """
        ).fetchall()
        workout_stats = conn.execute(
            """
            SELECT COUNT(*) AS cnt, MIN(workout_date) AS min_dt, MAX(workout_date) AS max_dt,
                   ROUND(SUM(COALESCE(distance_miles, 0)), 1) AS total_miles
            FROM workouts
            """
        ).fetchone()
        ah_metrics = conn.execute(
            """
            SELECT metric, COUNT(*) AS days, MIN(day) AS min_day, MAX(day) AS max_day, MAX(unit) AS unit
            FROM apple_health_daily
            GROUP BY metric
            ORDER BY days DESC, metric ASC
            """
        ).fetchall()
        meds = conn.execute("SELECT * FROM medications ORDER BY COALESCE(start_date, '') DESC").fetchall()

        generated_at = dt.datetime.now().strftime("%Y-%m-%d %H:%M")

        # 1. PROFILE.md
        profile_lines = [
            "# HealthVault Profile",
            "",
            f"*Last generated: {generated_at}*",
            "",
            "## Database Overview",
            "",
            f"- **Total indexed documents:** {len(docs)}",
            f"- **Structured lab rows:** {len(labs)}",
            f"- **Clinical events:** {len(events)}",
            f"- **Workouts:** {workout_stats['cnt'] if workout_stats else 0}"
            + (
                f" ({workout_stats['min_dt'][:10]} to {workout_stats['max_dt'][:10]}, {workout_stats['total_miles']} mi total)"
                if workout_stats and workout_stats["cnt"] > 0
                else ""
            ),
            f"- **Medications tracked:** {len(meds)}",
            f"- **Apple Health metrics:** {len(ah_metrics)}",
            "",
            "### Documents by Category",
            "",
            "| Category | Count |",
            "| :--- | ---: |",
        ]
        for r in cat_counts:
            profile_lines.append(f"| {r['category']} | {r['cnt']} |")

        profile_lines.extend(["", "### Documents by Type", "", "| Type | Count |", "| :--- | ---: |"])
        for r in type_counts:
            profile_lines.append(f"| {r['doc_type']} | {r['cnt']} |")

        if ah_metrics:
            profile_lines.extend(
                [
                    "",
                    "### Apple Health Metrics Available",
                    "",
                    "| Metric | Days | Date Range | Unit |",
                    "| :--- | ---: | :--- | :--- |",
                ]
            )
            for m in ah_metrics:
                profile_lines.append(
                    f"| {m['metric']} | {m['days']} | {m['min_day']} to {m['max_day']} | {m['unit'] or ''} |"
                )

        profile_lines.extend(
            [
                "",
                f"### Documents Flagged for AI Vision OCR ({len(ocr_needed)})",
                "",
                "These scanned PDFs have little or garbled embedded OCR text. They are indexed by metadata/filename and can be upgraded via a vision-LLM extraction pass.",
                "",
                "| ID | Date | Type | File | Pages | OCR Chars |",
                "| ---: | :--- | :--- | :--- | ---: | ---: |",
            ]
        )
        for r in ocr_needed:
            link = _file_link(r["source_path"])
            profile_lines.append(
                f"| {r['id']} | {r['doc_date'] or ''} | {r['doc_type']} | [{_md_escape(r['filename'])}]({link}) | {r['page_count']} | {r['ocr_char_count']} |"
            )

        (md_dir / "PROFILE.md").write_text("\n".join(profile_lines) + "\n", encoding="utf-8")

        # 2. CATALOG.md
        cat_lines = [
            "# HealthVault Document Catalog",
            "",
            f"*Last generated: {generated_at} ({len(docs)} documents)*",
            "",
            "| ID | Date | Category | Type | Provider | Pages | Status | Document |",
            "| ---: | :--- | :--- | :--- | :--- | ---: | :--- | :--- |",
        ]
        for d in docs:
            link = _file_link(d["source_path"])
            cat_lines.append(
                f"| {d['id']} | {d['doc_date'] or ''} | {d['category']} | {d['doc_type']} | "
                f"{_md_escape(d['provider'])} | {d['page_count']} | {d['extraction_status']} | "
                f"[{_md_escape(d['filename'])}]({link}) |"
            )
        (md_dir / "CATALOG.md").write_text("\n".join(cat_lines) + "\n", encoding="utf-8")

        # 3. TIMELINE.md
        tl_lines = [
            "# Clinical Timeline",
            "",
            f"*Last generated: {generated_at}*",
            "",
            "## Major Events, Procedures & Imaging",
            "",
            "| Date | Category | Event | Provider / Facility | Source |",
            "| :--- | :--- | :--- | :--- | :--- |",
        ]
        for e in events:
            src = (
                f"[{_md_escape(e['filename'])}]({_file_link(e['source_path'])})"
                if e["source_path"]
                else ""
            )
            pf = " / ".join(x for x in (e["provider"], e["facility"]) if x)
            tl_lines.append(
                f"| {e['event_date'] or ''} | {e['category']} | {_md_escape(e['title'])} | {_md_escape(pf)} | {src} |"
            )

        tl_lines.extend(
            [
                "",
                "## All Clinical Documents",
                "",
                "| Date | Type | Provider | Summary | File |",
                "| :--- | :--- | :--- | :--- | :--- |",
            ]
        )
        for d in docs:
            if d["category"] != "clinical":
                continue
            link = _file_link(d["source_path"])
            tl_lines.append(
                f"| {d['doc_date'] or ''} | {d['doc_type']} | {_md_escape(d['provider'])} | "
                f"{_md_escape((d['summary'] or '')[:140])} | [{_md_escape(d['filename'])}]({link}) |"
            )
        (md_dir / "TIMELINE.md").write_text("\n".join(tl_lines) + "\n", encoding="utf-8")

        # 4. LAB_TRENDS.md
        lab_lines = [
            "# Longitudinal Lab Trends",
            "",
            f"*Last generated: {generated_at} ({len(labs)} structured lab rows)*",
            "",
        ]
        if not labs:
            lab_lines.append(
                "No structured lab rows ingested yet. Link Quest Diagnostics / Main Line Health in Apple Health (`inbox/apple-health/export.zip`), drop MyQuest files in `inbox/quest/`, or run AI-vision extraction on scanned lab PDFs."
            )
        else:
            current_name = None
            for r in labs:
                if r["canonical_name"] != current_name:
                    current_name = r["canonical_name"]
                    lab_lines.extend(
                        [
                            "",
                            f"## {current_name}",
                            "",
                            "| Date | Value | Unit | Reference Range | Flag | Source |",
                            "| :--- | :--- | :--- | :--- | :--- | :--- |",
                        ]
                    )
                src = (
                    f"[{_md_escape(r['filename'])}]({_file_link(r['source_path'])})"
                    if r["source_path"]
                    else r["source_system"]
                )
                lab_lines.append(
                    f"| {r['test_date'] or ''} | {r['value_text'] or ''} | {r['unit'] or ''} | "
                    f"{r['ref_text'] or ''} | {r['flag'] or ''} | {src} |"
                )
        (md_dir / "LAB_TRENDS.md").write_text("\n".join(lab_lines) + "\n", encoding="utf-8")

        # 5. Per-document transcripts in markdown/docs/
        docs_written = 0
        for d in docs:
            slug = _safe_slug(Path(d["filename"]).stem)
            out_path = docs_dir / f"{d['id']:04d}_{slug}.md"
            link = _file_link(d["source_path"])
            content = [
                f"# {d['filename']}",
                "",
                f"- **Document ID:** {d['id']}",
                f"- **Date:** {d['doc_date'] or 'Unknown'} (source: {d['date_source'] or 'unknown'})",
                f"- **Category / Type:** {d['category']} / {d['doc_type']}",
                f"- **Provider / Facility:** {d['provider'] or 'Unknown'} / {d['facility'] or 'Unknown'}",
                f"- **Pages:** {d['page_count']} | **OCR Chars:** {d['ocr_char_count']} | **Status:** {d['extraction_status']}",
                f"- **Original File:** [{d['source_path']}]({link})",
                "",
                "## Extracted Content",
                "",
                d["extracted_text"] or "_No embedded text extracted._",
                "",
            ]
            out_path.write_text("\n".join(content), encoding="utf-8")
            docs_written += 1

    finally:
        conn.close()

    return {"documents": len(docs), "docs_markdown_written": docs_written, "labs": len(labs), "events": len(events)}


if __name__ == "__main__":
    print("Markdown build summary:", build_markdown())
