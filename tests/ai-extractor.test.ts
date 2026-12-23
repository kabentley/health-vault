import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyExtractedPayloadToDb,
  canonicalizeBiomarker,
  makeLabDedupKey,
  normalizeFlag,
  parseFloatValue,
  parseJsonObjectFromText,
  parseRefBounds,
  parseValidDate,
} from "../server/aiExtractor";
import { setDbPath } from "../server/db";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createTempHealthVaultDb(): string {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hv-ai-extract-"));
  tempDirs.push(tmp);
  const dbPath = path.join(tmp, "health.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sha256 TEXT,
      title TEXT,
      filename TEXT NOT NULL,
      doc_date TEXT,
      date_source TEXT,
      category TEXT NOT NULL,
      doc_type TEXT NOT NULL,
      provider TEXT,
      facility TEXT,
      summary TEXT,
      extracted_text TEXT,
      extraction_status TEXT NOT NULL DEFAULT 'indexed'
    );
    CREATE TABLE lab_results (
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
      document_id INTEGER,
      page_num INTEGER,
      notes TEXT,
      dedup_key TEXT NOT NULL UNIQUE
    );
    CREATE TABLE events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      person TEXT NOT NULL DEFAULT 'Patient',
      event_date TEXT,
      category TEXT NOT NULL,
      title TEXT NOT NULL,
      provider TEXT,
      facility TEXT,
      findings TEXT,
      document_id INTEGER,
      dedup_key TEXT NOT NULL UNIQUE
    );
    CREATE TABLE medications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      person TEXT NOT NULL DEFAULT 'Patient',
      name TEXT NOT NULL,
      dosage TEXT,
      status TEXT,
      start_date TEXT,
      end_date TEXT,
      prescriber TEXT,
      source_system TEXT NOT NULL,
      document_id INTEGER,
      dedup_key TEXT NOT NULL UNIQUE
    );
    CREATE TABLE immunizations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      person TEXT NOT NULL DEFAULT 'Patient',
      vaccine_name TEXT NOT NULL,
      admin_date TEXT,
      source_system TEXT NOT NULL,
      document_id INTEGER,
      dedup_key TEXT NOT NULL UNIQUE
    );
    CREATE TABLE ingest_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_at TEXT NOT NULL,
      source TEXT NOT NULL,
      files_scanned INTEGER NOT NULL DEFAULT 0,
      files_added INTEGER NOT NULL DEFAULT 0,
      rows_added INTEGER NOT NULL DEFAULT 0,
      notes TEXT
    );
  `);
  db.prepare(
    `INSERT INTO documents (id, sha256, filename, doc_date, date_source, category, doc_type, extracted_text)
     VALUES (1, 'abc123', 'quest-new.pdf', '2026', 'filename_year', 'clinical', 'other', 'LDL-C 118 H')`
  ).run();
  db.close();
  return dbPath;
}

describe("aiExtractor", () => {
  it("parses JSON from plain text, fenced blocks, and prose", () => {
    expect(parseJsonObjectFromText('{"doc_type":"lab"}')).toEqual({ doc_type: "lab" });
    expect(parseJsonObjectFromText('```json\n{"summary":"ok"}\n```')).toEqual({ summary: "ok" });
    expect(parseJsonObjectFromText('Here is the result:\n{"labsAdded":2}\nDone.')).toEqual({
      labsAdded: 2,
    });
  });

  it("canonicalizes biomarkers and computes unit-insensitive dedup keys", () => {
    const synonyms = { "LDL Cholesterol": ["ldl-c", "ldl chol calc"] };
    expect(canonicalizeBiomarker("LDL-C (1)*", synonyms)).toBe("LDL Cholesterol");
    expect(makeLabDedupKey("Patient", "2026-04-01", "LDL Cholesterol", 118, "118")).toBe(
      makeLabDedupKey("Patient", "2026-04-01", "LDL Cholesterol", 118.0, "118 mg/dL")
    );
    expect(parseValidDate("1970-04-12", new Set(["1970-04-12"]))).toBeNull();
    expect(parseValidDate("2026-04-01", new Set(["1970-04-12"]))).toBe("2026-04-01");
    expect(parseFloatValue("<5.7")).toBe(5.7);
    expect(parseRefBounds("65-99")).toEqual([65, 99]);
    expect(normalizeFlag("HIGH")).toBe("H");
  });

  it("applies structured extraction to SQLite idempotently", () => {
    const dbPath = createTempHealthVaultDb();
    setDbPath(dbPath);

    const payload = {
      doc_date: "2026-04-10",
      doc_type: "lab",
      provider: "Dr. Cohen",
      facility: "Quest Diagnostics",
      summary: "Annual lipid panel with slightly elevated LDL.",
      lab_results: [
        {
          test_date: "2026-04-10",
          raw_name: "LDL-C (1)",
          value_text: "118",
          unit: "mg/dL",
          ref_text: "0-99",
          flag: "High",
          page_num: 1,
        },
      ],
      events: [
        {
          event_date: "2026-04-10",
          category: "visit",
          title: "Annual Lab Draw",
          findings: "Fasting sample",
        },
      ],
      medications: [{ name: "Atorvastatin", dosage: "10 mg daily", status: "active" }],
      immunizations: [{ vaccine_name: "Influenza", admin_date: "2026-04-10" }],
    };

    const cfg = {
      defaultPerson: "Patient",
      dobExcludeDates: new Set<string>(),
      synonymMap: { "LDL Cholesterol": ["ldl-c"] },
    };

    const first = applyExtractedPayloadToDb(1, payload, cfg);
    expect(first.labsAdded).toBe(1);
    expect(first.eventsAdded).toBe(1);
    expect(first.medsAdded).toBe(1);
    expect(first.immsAdded).toBe(1);

    // Re-applying must be idempotent (0 duplicates inserted)
    const second = applyExtractedPayloadToDb(1, payload, cfg);
    expect(second.labsAdded).toBe(0);
    expect(second.eventsAdded).toBe(0);
    expect(second.medsAdded).toBe(0);
    expect(second.immsAdded).toBe(0);

    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const doc = db
        .prepare("SELECT doc_date, doc_type, provider, facility, extraction_status FROM documents WHERE id = 1")
        .get() as Record<string, string>;
      expect(doc).toEqual({
        doc_date: "2026-04-10",
        doc_type: "lab",
        provider: "Dr. Cohen",
        facility: "Quest Diagnostics",
        extraction_status: "ai_structured",
      });
      const lab = db.prepare("SELECT canonical_name, flag, ref_low, ref_high FROM lab_results").get() as Record<string, unknown>;
      expect(lab).toEqual({
        canonical_name: "LDL Cholesterol",
        flag: "H",
        ref_low: 0,
        ref_high: 99,
      });
    } finally {
      db.close();
    }
  });
});
