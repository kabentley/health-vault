import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildEffectiveRetrievalQuery,
  buildHealthContext,
  parseHealthQuestionHints,
  previewMaskedPrompt,
} from "../server/aiService";
import { setDbPath } from "../server/db";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createTempHealthDb(): string {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hv-ai-db-"));
  tempDirs.push(tmp);
  const dbPath = path.join(tmp, "health.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT,
      filename TEXT NOT NULL,
      doc_date TEXT,
      category TEXT NOT NULL,
      doc_type TEXT NOT NULL,
      provider TEXT,
      summary TEXT,
      extracted_text TEXT
    );
    CREATE VIRTUAL TABLE documents_fts USING fts5(
      title, filename, provider, facility, doc_type, summary, extracted_text
    );
    CREATE TABLE lab_results (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      test_date TEXT,
      canonical_name TEXT NOT NULL,
      raw_name TEXT NOT NULL,
      value_text TEXT,
      unit TEXT,
      ref_text TEXT,
      flag TEXT,
      document_id INTEGER,
      page_num INTEGER
    );
    CREATE TABLE events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_date TEXT,
      category TEXT NOT NULL,
      title TEXT NOT NULL,
      provider TEXT,
      findings TEXT,
      document_id INTEGER
    );
    CREATE TABLE medications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      dosage TEXT,
      status TEXT,
      start_date TEXT,
      document_id INTEGER
    );
    CREATE TABLE immunizations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      vaccine_name TEXT NOT NULL,
      admin_date TEXT
    );
    CREATE TABLE apple_health_daily (
      metric TEXT NOT NULL,
      day TEXT NOT NULL,
      unit TEXT,
      val_min REAL,
      val_avg REAL,
      val_max REAL,
      PRIMARY KEY (metric, day)
    );
  `);

  db.prepare(
    `INSERT INTO documents (id, title, filename, doc_date, category, doc_type, provider, summary, extracted_text)
     VALUES (1, 'Quest Lipid Panel', 'quest-2026.pdf', '2026-04-01', 'clinical', 'lab_report', 'Quest', 'Annual lipid panel',
             '[Page 1]\nMRN: Q123456\nDOB: 04/12/1970\nLDL Cholesterol 128 mg/dL High')`
  ).run();
  db.prepare(
    `INSERT INTO documents_fts (rowid, title, filename, provider, facility, doc_type, summary, extracted_text)
     VALUES (1, 'Quest Lipid Panel', 'quest-2026.pdf', 'Quest', 'Quest', 'lab_report', 'Annual lipid panel',
             '[Page 1]\nMRN: Q123456\nDOB: 04/12/1970\nLDL Cholesterol 128 mg/dL High')`
  ).run();
  db.prepare(
    `INSERT INTO lab_results (test_date, canonical_name, raw_name, value_text, unit, ref_text, flag, document_id, page_num)
     VALUES ('2026-04-01', 'LDL Cholesterol', 'LDL-C', '128', 'mg/dL', '<100', 'H', 1, 1)`
  ).run();
  db.close();
  return dbPath;
}

describe("aiService retrieval & masking", () => {
  it("parses domain hints and carries context on short follow-ups", () => {
    const hints = parseHealthQuestionHints("Compare my 2025 and 2026 LDL cholesterol and flagged labs");
    expect(hints.years).toEqual([2026, 2025]);
    expect(hints.wantsLabs).toBe(true);
    expect(hints.wantsAbnormal).toBe(true);

    const eff = buildEffectiveRetrievalQuery("what about 2025?", [
      {
        id: 1,
        sessionId: 1,
        role: "user",
        content: "Summarize my LDL cholesterol",
        model: null,
        piiRedactionCount: 0,
        createdAt: "2026-01-01T00:00:00Z",
      },
    ]);
    expect(eff).toContain("LDL cholesterol");
    expect(eff).toContain("2025");
  });

  it("retrieves health context and masks PHI in preview", () => {
    const dbPath = createTempHealthDb();
    setDbPath(dbPath);

    const ctx = buildHealthContext("What is my LDL cholesterol?", undefined, []);
    expect(ctx.contextDocCount).toBe(1);
    expect(ctx.contextLabCount).toBeGreaterThanOrEqual(1);
    expect(ctx.contextText).toContain("[Doc #1, p.1]");
    expect(ctx.contextText).toContain("LDL Cholesterol: 128 mg/dL");

    const preview = previewMaskedPrompt({
      question: "What is my LDL cholesterol?",
      piiMaskingEnabled: true,
    });
    expect(preview.redactionCount).toBe(2);
    expect(preview.promptPreview).toContain("[MRN-1]");
    expect(preview.promptPreview).toContain("[DOB-1]");
    expect(preview.promptPreview).not.toContain("Q123456");
    expect(preview.promptPreview).not.toContain("04/12/1970");
  });
});
