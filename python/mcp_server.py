"""Read-only local MCP server exposing a local HealthVault SQLite database."""

from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path
from typing import Any

from mcp.server.mcpserver import MCPServer

VAULT_ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(VAULT_ROOT / "scripts"))
from db import canonicalize_biomarker, connect_readonly, load_config  # noqa: E402


DB_PATH = Path(os.environ.get("HEALTH_VAULT_DB", str(VAULT_ROOT / "health.db")))
CFG = load_config(VAULT_ROOT / "config.json")
SYNONYM_MAP: dict[str, list[str]] = CFG.get("biomarker_synonyms", {})

mcp = MCPServer("health-vault")


def _file_uri(path_str: str | None) -> str | None:
    if not path_str:
        return None
    try:
        return Path(path_str).resolve().as_uri()
    except Exception:
        return "file:///" + path_str.replace("\\", "/")


def _rows_to_dicts(rows: list[Any]) -> list[dict[str, Any]]:
    return [dict(r) for r in rows]


@mcp.tool()
def get_health_overview() -> dict[str, Any]:
    """Return a high-level summary of HealthVault contents, date ranges, recent clinical docs, abnormal labs, and OCR status."""
    conn = connect_readonly(DB_PATH)
    try:
        doc_counts = _rows_to_dicts(
            conn.execute(
                "SELECT category, doc_type, COUNT(*) AS count FROM documents GROUP BY category, doc_type ORDER BY count DESC"
            ).fetchall()
        )
        date_span = dict(
            conn.execute(
                "SELECT MIN(doc_date) AS earliest_doc, MAX(doc_date) AS latest_doc, COUNT(*) AS total_docs FROM documents"
            ).fetchone()
        )
        recent_clinical = _rows_to_dicts(
            conn.execute(
                """
                SELECT id, doc_date, doc_type, provider, filename, source_path
                FROM documents
                WHERE category = 'clinical'
                ORDER BY COALESCE(doc_date, '0000-00-00') DESC, id DESC
                LIMIT 10
                """
            ).fetchall()
        )
        for r in recent_clinical:
            r["file_uri"] = _file_uri(r.get("source_path"))

        lab_count = conn.execute("SELECT COUNT(*) FROM lab_results").fetchone()[0]
        recent_abnormals = _rows_to_dicts(
            conn.execute(
                """
                SELECT l.test_date, l.canonical_name, l.value_text, l.unit, l.ref_text, l.flag, d.source_path
                FROM lab_results l
                LEFT JOIN documents d ON d.id = l.document_id
                WHERE l.flag IS NOT NULL AND TRIM(l.flag) != ''
                ORDER BY COALESCE(l.test_date, '0000-00-00') DESC
                LIMIT 15
                """
            ).fetchall()
        )
        for r in recent_abnormals:
            r["file_uri"] = _file_uri(r.get("source_path"))

        workout_summary = dict(
            conn.execute(
                """
                SELECT COUNT(*) AS count, MIN(workout_date) AS earliest, MAX(workout_date) AS latest,
                       ROUND(SUM(COALESCE(distance_miles, 0)), 1) AS total_miles
                FROM workouts
                """
            ).fetchone()
        )
        ah_metrics = _rows_to_dicts(
            conn.execute(
                """
                SELECT metric, COUNT(*) AS days, MIN(day) AS min_day, MAX(day) AS max_day, MAX(unit) AS unit
                FROM apple_health_daily
                GROUP BY metric
                ORDER BY days DESC
                LIMIT 20
                """
            ).fetchall()
        )
        needs_ocr = _rows_to_dicts(
            conn.execute(
                """
                SELECT id, doc_date, doc_type, filename, page_count, source_path
                FROM documents
                WHERE needs_vision_ocr = 1
                ORDER BY COALESCE(doc_date, '0000-00-00') DESC
                """
            ).fetchall()
        )
        for r in needs_ocr:
            r["file_uri"] = _file_uri(r.get("source_path"))

        return {
            "db_path": str(DB_PATH),
            "documents_summary": date_span,
            "document_breakdown": doc_counts,
            "recent_clinical_documents": recent_clinical,
            "total_lab_results": lab_count,
            "recent_abnormal_labs": recent_abnormals,
            "workouts": workout_summary,
            "apple_health_metrics": ah_metrics,
            "needs_vision_ocr_count": len(needs_ocr),
            "needs_vision_ocr_docs": needs_ocr,
        }
    finally:
        conn.close()


@mcp.tool()
def search_documents(
    query: str,
    category: str = "all",
    doc_type: str = "",
    year: str = "",
    limit: int = 15,
) -> list[dict[str, Any]]:
    """Full-text search across all ingested health documents (returns metadata, snippet, and file:// URI)."""
    limit = max(1, min(limit, 50))
    conn = connect_readonly(DB_PATH)
    try:
        where_clauses = []
        params: list[Any] = []
        if category and category != "all":
            where_clauses.append("d.category = ?")
            params.append(category)
        if doc_type:
            where_clauses.append("d.doc_type = ?")
            params.append(doc_type)
        if year:
            where_clauses.append("d.doc_date LIKE ?")
            params.append(f"{year}%")

        extra_where = (" AND " + " AND ".join(where_clauses)) if where_clauses else ""

        if query and query.strip():
            # Sanitize FTS5 query safely by quoting individual terms unless user passed explicit FTS operators
            tokens = [t.strip() for t in re.findall(r"[A-Za-z0-9_.-]+", query) if t.strip()]
            fts_expr = " ".join(f'"{t}"' for t in tokens) if tokens else '""'
            sql = f"""
                SELECT d.id, d.doc_date, d.category, d.doc_type, d.provider, d.facility,
                       d.filename, d.page_count, d.needs_vision_ocr, d.source_path,
                       snippet(documents_fts, 6, '[', ']', '...', 24) AS match_snippet,
                       d.summary
                FROM documents_fts
                JOIN documents d ON d.id = documents_fts.rowid
                WHERE documents_fts MATCH ? {extra_where}
                ORDER BY bm25(documents_fts), COALESCE(d.doc_date, '0000-00-00') DESC
                LIMIT ?
            """
            rows = conn.execute(sql, [fts_expr, *params, limit]).fetchall()
        else:
            sql = f"""
                SELECT d.id, d.doc_date, d.category, d.doc_type, d.provider, d.facility,
                       d.filename, d.page_count, d.needs_vision_ocr, d.source_path,
                       d.summary AS match_snippet, d.summary
                FROM documents d
                WHERE 1=1 {extra_where}
                ORDER BY COALESCE(d.doc_date, '0000-00-00') DESC, d.id DESC
                LIMIT ?
            """
            rows = conn.execute(sql, [*params, limit]).fetchall()

        results = _rows_to_dicts(rows)
        for r in results:
            r["file_uri"] = _file_uri(r.get("source_path"))
        return results
    finally:
        conn.close()


@mcp.tool()
def get_document(document_id: int, max_chars: int = 12000) -> dict[str, Any]:
    """Fetch full metadata and extracted text for a specific document ID."""
    max_chars = max(500, min(max_chars, 50000))
    conn = connect_readonly(DB_PATH)
    try:
        row = conn.execute("SELECT * FROM documents WHERE id = ?", (document_id,)).fetchone()
        if not row:
            return {"error": f"Document ID {document_id} not found."}
        data = dict(row)
        data["file_uri"] = _file_uri(data.get("source_path"))
        text = data.get("extracted_text") or ""
        data["total_chars"] = len(text)
        data["truncated"] = len(text) > max_chars
        data["extracted_text"] = text[:max_chars]
        return data
    finally:
        conn.close()


@mcp.tool()
def query_labs(
    analyte: str = "",
    start_date: str = "",
    end_date: str = "",
    abnormal_only: bool = False,
    limit: int = 100,
) -> list[dict[str, Any]]:
    """Query structured lab results by biomarker name (with synonym resolution), date range, or abnormal flag."""
    limit = max(1, min(limit, 500))
    conn = connect_readonly(DB_PATH)
    try:
        clauses = ["1=1"]
        params: list[Any] = []
        if analyte and analyte.strip():
            canon = canonicalize_biomarker(analyte.strip(), SYNONYM_MAP)
            like_raw = f"%{analyte.strip()}%"
            like_canon = f"%{canon}%"
            clauses.append(
                "(LOWER(l.canonical_name) = LOWER(?) OR l.canonical_name LIKE ? OR l.raw_name LIKE ?)"
            )
            params.extend([canon, like_canon, like_raw])
        if start_date:
            clauses.append("l.test_date >= ?")
            params.append(start_date)
        if end_date:
            clauses.append("l.test_date <= ?")
            params.append(end_date)
        if abnormal_only:
            clauses.append("l.flag IS NOT NULL AND TRIM(l.flag) != ''")

        sql = f"""
            SELECT l.id, l.test_date, l.canonical_name, l.raw_name, l.value_num, l.value_text,
                   l.unit, l.ref_low, l.ref_high, l.ref_text, l.flag, l.loinc_code,
                   l.source_system, l.document_id, l.page_num, d.filename, d.source_path
            FROM lab_results l
            LEFT JOIN documents d ON d.id = l.document_id
            WHERE {' AND '.join(clauses)}
            ORDER BY COALESCE(l.test_date, '0000-00-00') DESC, l.canonical_name ASC
            LIMIT ?
        """
        rows = _rows_to_dicts(conn.execute(sql, [*params, limit]).fetchall())
        for r in rows:
            r["file_uri"] = _file_uri(r.get("source_path"))
        return rows
    finally:
        conn.close()


@mcp.tool()
def query_vitals(
    metric: str = "",
    start_date: str = "",
    end_date: str = "",
    limit: int = 90,
) -> dict[str, Any]:
    """Query Apple Health daily vitals/metrics or workouts. Leave metric empty to list available metrics."""
    limit = max(1, min(limit, 500))
    conn = connect_readonly(DB_PATH)
    try:
        if not metric or not metric.strip():
            metrics = _rows_to_dicts(
                conn.execute(
                    """
                    SELECT metric, COUNT(*) AS days, MIN(day) AS min_day, MAX(day) AS max_day, MAX(unit) AS unit
                    FROM apple_health_daily
                    GROUP BY metric
                    ORDER BY days DESC, metric ASC
                    """
                ).fetchall()
            )
            workout_cnt = conn.execute("SELECT COUNT(*) FROM workouts").fetchone()[0]
            return {
                "available_metrics": metrics,
                "workouts_count": workout_cnt,
                "hint": "Pass a metric name (or 'workouts') to retrieve time-series rows.",
            }

        if metric.strip().lower() == "workouts":
            clauses = ["1=1"]
            params: list[Any] = []
            if start_date:
                clauses.append("workout_date >= ?")
                params.append(start_date)
            if end_date:
                clauses.append("workout_date <= ?")
                params.append(end_date + " 23:59:59")
            rows = _rows_to_dicts(
                conn.execute(
                    f"""
                    SELECT workout_date, activity_type, duration_min, distance_miles, calories, avg_hr, source_system
                    FROM workouts
                    WHERE {' AND '.join(clauses)}
                    ORDER BY workout_date DESC
                    LIMIT ?
                    """,
                    [*params, limit],
                ).fetchall()
            )
            return {"metric": "workouts", "rows": rows}

        clauses = ["LOWER(metric) LIKE ?"]
        params = [f"%{metric.strip().lower()}%"]
        if start_date:
            clauses.append("day >= ?")
            params.append(start_date)
        if end_date:
            clauses.append("day <= ?")
            params.append(end_date)
        rows = _rows_to_dicts(
            conn.execute(
                f"""
                SELECT metric, day, unit, sample_count, val_min, val_avg, val_max, val_sum
                FROM apple_health_daily
                WHERE {' AND '.join(clauses)}
                ORDER BY day DESC
                LIMIT ?
                """,
                [*params, limit],
            ).fetchall()
        )
        return {"metric": metric, "rows": rows}
    finally:
        conn.close()


@mcp.tool()
def run_readonly_sql(sql: str) -> dict[str, Any]:
    """Run a read-only SELECT, WITH, or PRAGMA table_info/table_list query against HealthVault (max 200 rows)."""
    cleaned = (sql or "").strip()
    if not cleaned:
        return {"error": "Empty SQL query."}

    # Disallow multi-statement queries (strip trailing semicolon only)
    no_trailing = cleaned.rstrip(";").strip()
    if ";" in no_trailing:
        return {"error": "Only single read-only SQL statements are allowed."}

    upper = no_trailing.upper()
    allowed_start = (
        upper.startswith("SELECT ")
        or upper.startswith("SELECT\n")
        or upper.startswith("WITH ")
        or upper.startswith("WITH\n")
        or upper.startswith("PRAGMA TABLE_INFO")
        or upper.startswith("PRAGMA TABLE_LIST")
    )
    if not allowed_start:
        return {
            "error": "Rejected: only SELECT, WITH, PRAGMA table_info, or PRAGMA table_list queries are permitted."
        }

    forbidden = re.search(
        r"\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|ATTACH|DETACH|VACUUM|REINDEX)\b",
        upper,
    )
    if forbidden:
        return {"error": f"Rejected: forbidden SQL keyword '{forbidden.group(1)}'."}

    conn = connect_readonly(DB_PATH)
    try:
        rows = conn.execute(no_trailing).fetchmany(200)
        return {"row_count": len(rows), "rows": _rows_to_dicts(rows)}
    except Exception as exc:
        return {"error": str(exc)}
    finally:
        conn.close()


if __name__ == "__main__":
    mcp.run(transport="stdio")
