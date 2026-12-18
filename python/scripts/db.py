"""Shared SQLite helpers and normalization utilities for HealthVault."""

from __future__ import annotations

import hashlib
import json
import re
import sqlite3
from pathlib import Path
from typing import Any


VAULT_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_CONFIG_PATH = VAULT_ROOT / "config.json"

_EXACT_ONLY_ALIASES = {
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
}


def load_config(config_path: str | Path | None = None) -> dict[str, Any]:
    path = Path(config_path) if config_path else DEFAULT_CONFIG_PATH
    with path.open("r", encoding="utf-8") as f:
        return json.load(f)


def connect_write(db_path: str | Path) -> sqlite3.Connection:
    """Open SQLite connection for writes with Dropbox-safe DELETE journal mode."""
    path = Path(db_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path), timeout=30.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=DELETE;")
    conn.execute("PRAGMA synchronous=FULL;")
    conn.execute("PRAGMA foreign_keys=ON;")
    return conn


def connect_readonly(db_path: str | Path) -> sqlite3.Connection:
    """Open SQLite connection strictly read-only so queries never modify the DB file."""
    path = Path(db_path).resolve()
    uri = f"file:{path.as_posix()}?mode=ro"
    conn = sqlite3.connect(uri, uri=True, timeout=15.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA query_only=ON;")
    return conn


def make_dedup_key(*parts: Any) -> str:
    joined = "|".join("" if p is None else str(p).strip() for p in parts)
    return hashlib.sha256(joined.encode("utf-8")).hexdigest()


def make_lab_dedup_key(
    person: str,
    test_date: str | None,
    canonical_name: str,
    value_num: float | None,
    value_text: str | None,
) -> str:
    """Unit-insensitive deduplication key for lab results."""
    if value_num is not None:
        val_norm = f"{float(value_num):g}"
    else:
        val_norm = re.sub(r"\s+", " ", (value_text or "").strip().lower())
    return make_dedup_key(person, test_date or "", canonical_name, val_norm)


def sha256_file(path: str | Path) -> str:
    h = hashlib.sha256()
    with Path(path).open("rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def strip_biomarker_footnotes(raw_name: str) -> str:
    """Remove Quest/lab footnote suffixes like (1), (3), *, †, ‡, ^, # while keeping Lp(a) etc."""
    cleaned = re.sub(r"\(\d+\)", "", raw_name)
    cleaned = re.sub(r"[*†‡^#]+$", "", cleaned.strip())
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned


def _norm_biomarker_key(text: str) -> str:
    cleaned = strip_biomarker_footnotes(text).lower()
    cleaned = re.sub(r"[,:;]+$", "", cleaned)
    return cleaned


def canonicalize_biomarker(raw_name: str, synonym_map: dict[str, list[str]]) -> str:
    """Map a raw lab test name to its canonical biomarker name."""
    if not raw_name:
        return ""
    stripped = strip_biomarker_footnotes(raw_name)
    norm = _norm_biomarker_key(stripped)
    for canonical, aliases in synonym_map.items():
        if norm == _norm_biomarker_key(canonical):
            return canonical
        for alias in aliases:
            if norm == _norm_biomarker_key(alias):
                return canonical
    # Safe prefix fallback only for specific non-generic multi-char aliases
    for canonical, aliases in synonym_map.items():
        for alias in aliases:
            a = _norm_biomarker_key(alias)
            if (
                len(a) >= 6
                and a not in _EXACT_ONLY_ALIASES
                and (norm.startswith(a + " ") or norm.startswith(a + ","))
            ):
                return canonical
    return stripped
