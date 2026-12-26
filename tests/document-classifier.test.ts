import { EventEmitter } from "node:events";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { closeVault, createEncryptedVault, withDb } from "../server/db";
import {
  classifyHealthDocument,
  isGenericDocumentTitle,
} from "../server/documentClassifier";
import {
  expandPathsForImport,
  importFileIntoEncryptedVault,
} from "../server/importVault";
import { handleApiRequest } from "../server/routes";

const tempDirs: string[] = [];

afterEach(() => {
  closeVault();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// Minimal valid 1-page blank PDF (no embedded text -> flagged needs_vision_ocr = 1)
function makeBlankPdfBuffer(): Buffer {
  const content = [
    "%PDF-1.4",
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >> endobj",
    "xref",
    "0 4",
    "0000000000 65535 f ",
    "0000000009 00000 n ",
    "0000000058 00000 n ",
    "0000000115 00000 n ",
    "trailer << /Size 4 /Root 1 0 R >>",
    "startxref",
    "184",
    "%%EOF",
  ].join("\n");
  return Buffer.from(content, "ascii");
}

function invokeApi(
  method: string,
  urlPath: string,
  body?: Record<string, unknown>
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const reqEmitter = new EventEmitter() as IncomingMessage & EventEmitter;
    reqEmitter.method = method;
    reqEmitter.url = urlPath;
    reqEmitter.headers = { "content-type": "application/json" };

    let statusCode = 200;
    const chunks: Buffer[] = [];
    const res = {
      writableEnded: false,
      get statusCode() {
        return statusCode;
      },
      set statusCode(val: number) {
        statusCode = val;
      },
      setHeader() {},
      writeHead(code: number) {
        statusCode = code;
        return this;
      },
      write(chunk: string | Buffer) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        return true;
      },
      end(chunk?: string | Buffer) {
        if (chunk) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        (this as { writableEnded: boolean }).writableEnded = true;
        const text = Buffer.concat(chunks).toString("utf8");
        try {
          resolve({ status: statusCode, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} });
        } catch (err) {
          reject(err);
        }
        return this;
      },
    } as unknown as ServerResponse;

    const url = new URL(urlPath, "http://127.0.0.1:0");
    const handled = handleApiRequest(reqEmitter, res, url);
    if (!handled) {
      reject(new Error(`Route not handled: ${method} ${urlPath}`));
      return;
    }

    process.nextTick(() => {
      if (body !== undefined) {
        reqEmitter.emit("data", Buffer.from(JSON.stringify(body), "utf8"));
      }
      reqEmitter.emit("end");
    });
  });
}

describe("documentClassifier", () => {
  it("detects generic scanner/export/OCR-garbled titles and preserves descriptive names", () => {
    expect(isGenericDocumentTitle("2026_12_26_10_40_12", "2026_12_26_10_40_12.pdf")).toBe(true);
    expect(isGenericDocumentTitle("Scan_001", "Scan_001.pdf")).toBe(true);
    expect(isGenericDocumentTitle("19700412_Quest ^yDiagnostics'", "19700412_Quest ^yDiagnostics'.pdf")).toBe(true);
    expect(isGenericDocumentTitle("visitSummary", "visitSummary.pdf")).toBe(true);
    expect(isGenericDocumentTitle("Health – Blood Pressure Readings 2026-11-06")).toBe(false);
    expect(isGenericDocumentTitle("My Custom Cardiology Packet")).toBe(false);
  });

  it("classifies Quest Diagnostics / Cleveland HeartLab lab report and skips DOB", () => {
    const text = [
      "Quest Diagnostics   Cleveland HeartLab",
      "Patient Information",
      "DOB: 04/12/1970",
      "Collected: 06/04/2026",
      "Ordering Physician: JILL B. COHEN, D.O.",
      "Lipid Panel  Cholesterol Total 178  LDL 98",
      "Reference Range: <100 mg/dL",
    ].join("\n");

    const cls = classifyHealthDocument("2026_12_26_10_40_12.pdf", ".pdf", text);
    expect(cls.category).toBe("clinical");
    expect(cls.docType).toBe("lab");
    expect(cls.facility).toBe("Quest Diagnostics / Cleveland HeartLab");
    expect(cls.provider).toBe("Jill B. Cohen, D.O.");
    expect(cls.docDate).toBe("2026-06-04");
    expect(cls.dateSource).toBe("text_labeled");
    expect(cls.suggestedTitle).toBe("Quest Diagnostics / Cleveland HeartLab — Lab Report (2026)");
  });

  it("classifies major medical document types accurately", () => {
    expect(
      classifyHealthDocument("scan01.pdf", ".pdf", "Medicare Easy Pay Statement Part B premium Date: 12/26/2025")
    ).toMatchObject({ category: "admin", docType: "medicare", docDate: "2025-12-26" });

    expect(
      classifyHealthDocument("scan02.pdf", ".pdf", "Colonoscopy Procedure Report\nAttending: Alex Rivera, MD\nService Date: Dec 8, 2025")
    ).toMatchObject({ category: "clinical", docType: "procedure", provider: "Alex Rivera, MD", docDate: "2025-12-08" });

    expect(
      classifyHealthDocument("scan03.pdf", ".pdf", "Surgical Pathology Report - Colon biopsy specimen microscopic diagnosis")
    ).toMatchObject({ category: "clinical", docType: "pathology" });

    expect(
      classifyHealthDocument("scan04.pdf", ".pdf", "MDVIP Annual Physical and Wellness Exam 2026-06-04")
    ).toMatchObject({ category: "clinical", docType: "physical" });

    expect(
      classifyHealthDocument("scan05.pdf", ".pdf", "Dental Arts Anti-inflammatory protocol CarrieAnn Broderick, DMD")
    ).toMatchObject({ category: "clinical", docType: "dental", facility: "Dental Arts" });

    expect(
      classifyHealthDocument("scan06.pdf", ".pdf", "CenterWell Pharmacy Prescription refill summary Rx #12345")
    ).toMatchObject({ category: "clinical", docType: "pharmacy", facility: "CenterWell Pharmacy" });

    expect(
      classifyHealthDocument("scan07.pdf", ".pdf", "Home Blood Pressure Readings Log\n120/74 mmHg")
    ).toMatchObject({ category: "clinical", docType: "blood_pressure" });

    expect(
      classifyHealthDocument("spine_study.7z", ".7z", "")
    ).toMatchObject({ category: "imaging", docType: "imaging" });
  });

  it("auto-reclassifies and renames a scanned PDF on PUT /api/documents/:id/ocr without overwriting user edits", async () => {
    const tmp = makeTempDir("hv-ocr-cls-");
    const dbPath = path.join(tmp, "health-vault.db");
    createEncryptedVault(dbPath, "test-pass-123");

    const importRes = await importFileIntoEncryptedVault(
      "2026_12_26_09_15_00.pdf",
      makeBlankPdfBuffer()
    );
    expect(importRes.status).toBe("imported");
    expect(importRes.docId).toBeGreaterThan(0);
    expect(importRes.needsVisionOcr).toBe(true);
    expect(importRes.docType).toBe("other");

    const docId = importRes.docId!;
    const ocrText = [
      "--- Page 1 ---",
      "Quest Diagnostics",
      "DOB: 04/12/1970",
      "Collected: 06/04/2026",
      "Ordering Physician: Jane Sample, MD",
      "Lipid Panel Cholesterol Hemoglobin A1c Reference Range",
    ].join("\n");

    const ocrRes = await invokeApi("PUT", `/api/documents/${docId}/ocr`, {
      text: ocrText,
      pageCount: 1,
    });
    expect(ocrRes.status).toBe(200);
    expect(ocrRes.json.needs_vision_ocr).toBe(0);
    expect(ocrRes.json.doc_type).toBe("lab");
    expect(ocrRes.json.category).toBe("clinical");
    expect(ocrRes.json.facility).toBe("Quest Diagnostics");
    expect(ocrRes.json.provider).toBe("Jane Sample, MD");
    expect(ocrRes.json.doc_date).toBe("2026-06-04");
    expect(ocrRes.json.title).toBe("Quest Diagnostics — Lab Report (2026)");

    const ingestRow = withDb((db) =>
      db
        .prepare("SELECT source, files_added FROM ingest_runs WHERE source = 'vault_import'")
        .get() as { source: string; files_added: number } | undefined
    );
    expect(ingestRow).toEqual({ source: "vault_import", files_added: 1 });

    // User manually edits title via PATCH; subsequent OCR must preserve the custom title
    const patchRes = await invokeApi("PATCH", `/api/documents/${docId}`, {
      title: "My Custom Summer Lab Packet",
    });
    expect(patchRes.status).toBe(200);

    const ocrRes2 = await invokeApi("PUT", `/api/documents/${docId}/ocr`, {
      text: ocrText,
      pageCount: 1,
    });
    expect(ocrRes2.status).toBe(200);
    expect(ocrRes2.json.title).toBe("My Custom Summer Lab Packet");
  });

  it("expands dropped folders recursively, skips OS junk, and deduplicates paths", () => {
    const tmp = makeTempDir("hv-expand-");
    const sub = path.join(tmp, "nested");
    fs.mkdirSync(sub, { recursive: true });
    const f1 = path.join(tmp, "alpha.pdf");
    const f2 = path.join(sub, "beta.txt");
    const junk1 = path.join(tmp, "desktop.ini");
    const junk2 = path.join(sub, ".DS_Store");
    fs.writeFileSync(f1, "a");
    fs.writeFileSync(f2, "b");
    fs.writeFileSync(junk1, "junk");
    fs.writeFileSync(junk2, "junk");

    const expanded = expandPathsForImport([f1, tmp, f1, path.join(tmp, "missing.pdf")]);
    expect(expanded.map((p) => path.basename(p)).sort()).toEqual(["alpha.pdf", "beta.txt"]);
  });

  it("imports multiple files (.pdf, .txt, .png) into encrypted vault and deduplicates repeats", async () => {
    const tmp = makeTempDir("hv-multi-imp-");
    const dbPath = path.join(tmp, "health-vault.db");
    createEncryptedVault(dbPath, "multi-pass-123");

    const pdfBuf = makeBlankPdfBuffer();
    const txtBuf = Buffer.from(
      "Quest Diagnostics\nCollected: 2026-07-10\nLipid Panel LDL 95 mg/dL Reference Range <100",
      "utf8"
    );
    const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);

    const r1 = await importFileIntoEncryptedVault("scan_01.pdf", pdfBuf);
    const r2 = await importFileIntoEncryptedVault("2026_07_10_note.txt", txtBuf);
    const r3 = await importFileIntoEncryptedVault("photo_card.png", pngBuf);
    const rDup = await importFileIntoEncryptedVault("copy_of_note.txt", txtBuf);

    expect(r1.status).toBe("imported");
    expect(r1.needsVisionOcr).toBe(true);
    expect(r2.status).toBe("imported");
    expect(r2.needsVisionOcr).toBe(false);
    expect(r2.docType).toBe("lab");
    expect(r3.status).toBe("imported");
    expect(r3.needsVisionOcr).toBe(true);
    expect(rDup.status).toBe("duplicate");
    expect(rDup.existingDocId).toBe(r2.docId);

    const counts = withDb((db) => ({
      docs: (db.prepare("SELECT COUNT(*) AS c FROM documents").get() as { c: number }).c,
      blobs: (db.prepare("SELECT COUNT(*) AS c FROM document_blobs").get() as { c: number }).c,
    }));
    expect(counts).toEqual({ docs: 3, blobs: 3 });
  });
});
