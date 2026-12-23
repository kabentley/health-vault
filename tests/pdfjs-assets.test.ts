import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { startServer } from "../server/index";
import { isValidPdfJsAssetKind, readPdfJsAsset } from "../server/pdfjsAssets";

describe("pdfjsAssets", () => {
  it("validates asset kinds", () => {
    expect(isValidPdfJsAssetKind("cMapUrl")).toBe(true);
    expect(isValidPdfJsAssetKind("standardFontDataUrl")).toBe(true);
    expect(isValidPdfJsAssetKind("wasmUrl")).toBe(true);
    expect(isValidPdfJsAssetKind("unknown")).toBe(false);
  });

  it("blocks path traversal filenames", async () => {
    await expect(readPdfJsAsset("cMapUrl", "../package.json")).rejects.toThrow();
    await expect(readPdfJsAsset("cMapUrl", "foo/bar")).rejects.toThrow();
    await expect(readPdfJsAsset("cMapUrl", "foo\\bar")).rejects.toThrow();
  });

  it("reads an actual pdfjs standard font asset", async () => {
    const buf = await readPdfJsAsset("standardFontDataUrl", "LiberationSans-Regular.ttf");
    expect(buf.length).toBeGreaterThan(1000);
  });

  it("serves .mjs worker files with JavaScript MIME type", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hv-mime-test-"));
    fs.writeFileSync(path.join(tmp, "pdf.worker.min.mjs"), "export default 1;", "utf-8");
    const running = await startServer({ host: "127.0.0.1", port: 0, distDir: tmp });
    try {
      const res = await fetch(`${running.url}/pdf.worker.min.mjs`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
    } finally {
      await new Promise<void>((resolve) => running.server.close(() => resolve()));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("serves PDFs with Unicode en-dash filenames using RFC 5987 Content-Disposition", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hv-disp-test-"));
    const unicodeName = "Health \u2013 Test \u2013 Blood Pressure 2026-11-06.pdf";
    const pdfPath = path.join(tmp, unicodeName);
    const pdfBytes = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n");
    fs.writeFileSync(pdfPath, pdfBytes);

    const dbPath = path.join(tmp, "health.db");
    const db = new DatabaseSync(dbPath);
    db.exec(
      "CREATE TABLE documents (id INTEGER PRIMARY KEY, filename TEXT, file_ext TEXT, source_path TEXT);"
    );
    db.prepare("INSERT INTO documents (id, filename, file_ext, source_path) VALUES (1, ?, '.pdf', ?)").run(
      unicodeName,
      pdfPath
    );
    db.close();

    const running = await startServer({ host: "127.0.0.1", port: 0, dbPath, distDir: tmp });
    try {
      const res = await fetch(`${running.url}/api/documents/1/file`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/pdf");
      const disp = res.headers.get("content-disposition") || "";
      expect(disp).toContain("filename*=UTF-8''");
      expect(Buffer.from(await res.arrayBuffer())).toEqual(pdfBytes);
    } finally {
      await new Promise<void>((resolve) => running.server.close(() => resolve()));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
