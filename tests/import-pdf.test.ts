import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { setDbPath } from "../server/db";
import { importPdfBuffer, sanitizePdfFilename } from "../server/importPdf";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("importPdf", () => {
  it("sanitizes filenames and guarantees .pdf extension", () => {
    expect(sanitizePdfFilename("  Lab:Report?.pdf ")).toBe("LabReport.pdf");
    expect(sanitizePdfFilename("notes")).toBe("notes.pdf");
    expect(sanitizePdfFilename("")).toBe("document.pdf");
  });

  it("rejects empty and non-PDF buffers", () => {
    expect(importPdfBuffer("empty.pdf", Buffer.alloc(0)).status).toBe("error");
    expect(importPdfBuffer("bad.pdf", Buffer.from("not a pdf")).status).toBe("error");
  });

  it("imports a valid PDF and deduplicates by SHA-256", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hv-import-test-"));
    tempDirs.push(tmp);
    const dbPath = path.join(tmp, "health.db");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE documents (id INTEGER PRIMARY KEY, filename TEXT, sha256 TEXT);");
    db.close();
    setDbPath(dbPath);

    const pdfBytes = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n");
    const first = importPdfBuffer("quest.pdf", pdfBytes, "manual");
    expect(first.status).toBe("imported");
    expect(first.savedPath && fs.existsSync(first.savedPath)).toBe(true);

    const second = importPdfBuffer("quest-copy.pdf", pdfBytes, "manual");
    expect(second.status).toBe("duplicate");
  });
});
