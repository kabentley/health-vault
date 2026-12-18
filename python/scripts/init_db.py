"""Initialize the HealthVault SQLite database schema idempotently."""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from db import connect_write, load_config


SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS documents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sha256 TEXT NOT NULL UNIQUE,
    source_path TEXT NOT NULL,
    source_origin TEXT NOT NULL,
    filename TEXT NOT NULL,
    file_ext TEXT NOT NULL,
    file_size INTEGER NOT NULL,
    file_mtime TEXT,
    person TEXT NOT NULL DEFAULT 'Patient',
    category TEXT NOT NULL,
    doc_type TEXT NOT NULL,
    doc_date TEXT,
    date_source TEXT,
    provider TEXT,
    facility TEXT,
    title TEXT,
    page_count INTEGER NOT NULL DEFAULT 0,
    ocr_char_count INTEGER NOT NULL DEFAULT 0,
    needs_vision_ocr INTEGER NOT NULL DEFAULT 0,
    extracted_text TEXT,
    summary TEXT,
    extraction_status TEXT NOT NULL DEFAULT 'indexed',
    ingested_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_documents_category_date ON documents(category, doc_date);
CREATE INDEX IF NOT EXISTS idx_documents_doc_type ON documents(doc_type);
CREATE INDEX IF NOT EXISTS idx_documents_needs_ocr ON documents(needs_vision_ocr);

CREATE VIRTUAL TABLE IF NOT EXISTS documents_fts USING fts5(
    title,
    filename,
    provider,
    facility,
    doc_type,
    summary,
    extracted_text,
    content='documents',
    content_rowid='id'
);

CREATE TRIGGER IF NOT EXISTS documents_ai AFTER INSERT ON documents BEGIN
    INSERT INTO documents_fts(rowid, title, filename, provider, facility, doc_type, summary, extracted_text)
    VALUES (new.id, new.title, new.filename, new.provider, new.facility, new.doc_type, new.summary, new.extracted_text);
END;

CREATE TRIGGER IF NOT EXISTS documents_ad AFTER DELETE ON documents BEGIN
    INSERT INTO documents_fts(documents_fts, rowid, title, filename, provider, facility, doc_type, summary, extracted_text)
    VALUES ('delete', old.id, old.title, old.filename, old.provider, old.facility, old.doc_type, old.summary, old.extracted_text);
END;

CREATE TRIGGER IF NOT EXISTS documents_au AFTER UPDATE ON documents BEGIN
    INSERT INTO documents_fts(documents_fts, rowid, title, filename, provider, facility, doc_type, summary, extracted_text)
    VALUES ('delete', old.id, old.title, old.filename, old.provider, old.facility, old.doc_type, old.summary, old.extracted_text);
    INSERT INTO documents_fts(rowid, title, filename, provider, facility, doc_type, summary, extracted_text)
    VALUES (new.id, new.title, new.filename, new.provider, new.facility, new.doc_type, new.summary, new.extracted_text);
END;

CREATE TABLE IF NOT EXISTS lab_results (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    person TEXT NOT NULL DEFAULT 'Patient',
    test_date TEXT,
    canonical_name TEXT NOT NULL,
    raw_name TEXT NOT NULL,
    value_num REAL,
    value_text TEXT,
    unit TEXT,
    ref_low REAL,
    ref_high REAL,
    ref_text TEXT,
    flag TEXT,
    loinc_code TEXT,
    source_system TEXT NOT NULL,
    document_id INTEGER REFERENCES documents(id) ON DELETE SET NULL,
    page_num INTEGER,
    notes TEXT,
    dedup_key TEXT NOT NULL UNIQUE
);

CREATE INDEX IF NOT EXISTS idx_lab_results_canonical_date ON lab_results(canonical_name, test_date);
CREATE INDEX IF NOT EXISTS idx_lab_results_test_date ON lab_results(test_date);

CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    person TEXT NOT NULL DEFAULT 'Patient',
    event_date TEXT,
    category TEXT NOT NULL,
    title TEXT NOT NULL,
    provider TEXT,
    facility TEXT,
    findings TEXT,
    document_id INTEGER REFERENCES documents(id) ON DELETE SET NULL,
    dedup_key TEXT NOT NULL UNIQUE
);

CREATE INDEX IF NOT EXISTS idx_events_date ON events(event_date);

CREATE TABLE IF NOT EXISTS medications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    person TEXT NOT NULL DEFAULT 'Patient',
    name TEXT NOT NULL,
    dosage TEXT,
    status TEXT,
    start_date TEXT,
    end_date TEXT,
    prescriber TEXT,
    source_system TEXT NOT NULL,
    document_id INTEGER REFERENCES documents(id) ON DELETE SET NULL,
    dedup_key TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS immunizations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    person TEXT NOT NULL DEFAULT 'Patient',
    vaccine_name TEXT NOT NULL,
    admin_date TEXT,
    source_system TEXT NOT NULL,
    document_id INTEGER REFERENCES documents(id) ON DELETE SET NULL,
    dedup_key TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS apple_health_raw (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    record_type TEXT NOT NULL,
    start_date TEXT NOT NULL,
    end_date TEXT,
    value_num REAL,
    value_text TEXT,
    unit TEXT,
    source_name TEXT,
    dedup_key TEXT NOT NULL UNIQUE
);

CREATE INDEX IF NOT EXISTS idx_apple_raw_type_start ON apple_health_raw(record_type, start_date);

CREATE TABLE IF NOT EXISTS apple_health_daily (
    metric TEXT NOT NULL,
    day TEXT NOT NULL,
    unit TEXT,
    sample_count INTEGER NOT NULL,
    val_min REAL,
    val_avg REAL,
    val_max REAL,
    val_sum REAL,
    PRIMARY KEY (metric, day)
);

CREATE TABLE IF NOT EXISTS workouts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    person TEXT NOT NULL DEFAULT 'Patient',
    workout_date TEXT NOT NULL,
    activity_type TEXT NOT NULL,
    duration_min REAL,
    distance_miles REAL,
    calories REAL,
    avg_hr REAL,
    source_system TEXT NOT NULL,
    source_file TEXT,
    dedup_key TEXT NOT NULL UNIQUE
);

CREATE INDEX IF NOT EXISTS idx_workouts_date ON workouts(workout_date);

CREATE TABLE IF NOT EXISTS ingest_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_at TEXT NOT NULL,
    source TEXT NOT NULL,
    files_scanned INTEGER NOT NULL DEFAULT 0,
    files_added INTEGER NOT NULL DEFAULT 0,
    rows_added INTEGER NOT NULL DEFAULT 0,
    notes TEXT
);
"""


def init_db(config_path: str | Path | None = None) -> Path:
    cfg = load_config(config_path)
    db_path = Path(cfg["db_path"])
    conn = connect_write(db_path)
    try:
        conn.executescript(SCHEMA_SQL)
        conn.commit()
    finally:
        conn.close()
    return db_path


if __name__ == "__main__":
    path = init_db()
    print(f"Initialized database at {path}")
