import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { configureAiSettingsStore } from "../server/aiSettings";
import {
  extractReportTextFromMht,
  findCompanionImagingDir,
  getCachedArchiveManifest,
  resolveArchiveFilePath,
  scanImagingDirectory,
} from "../server/archiveExtractor";
import { setDbPath } from "../server/db";
import { extractEncapsulatedFrame, parseDicom, renderDicomToRgba } from "../src/utils/dicom";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function writeExplicitTag(
  chunks: Buffer[],
  group: number,
  elem: number,
  vr: string,
  val: Buffer
): void {
  const longVr = ["OB", "OW", "OF", "OD", "SQ", "UN", "UT"].includes(vr);
  const hdr = Buffer.alloc(longVr ? 12 : 8);
  hdr.writeUInt16LE(group, 0);
  hdr.writeUInt16LE(elem, 2);
  hdr.write(vr, 4, "ascii");
  if (longVr) {
    hdr.writeUInt16LE(0, 6);
    hdr.writeUInt32LE(val.length, 8);
  } else {
    hdr.writeUInt16LE(val.length, 6);
  }
  chunks.push(hdr, val);
}

function makeSyntheticExplicitDicom(
  width: number,
  height: number,
  bitsAllocated: 8 | 16,
  photometric = "MONOCHROME2"
): ArrayBuffer {
  const chunks: Buffer[] = [Buffer.alloc(128), Buffer.from("DICM", "ascii")];
  writeExplicitTag(chunks, 0x0002, 0x0010, "UI", Buffer.from("1.2.840.10008.1.2.1\0", "ascii"));
  writeExplicitTag(chunks, 0x0008, 0x0060, "CS", Buffer.from("DX", "ascii"));

  const photoBuf = Buffer.from(photometric.length % 2 === 1 ? `${photometric} ` : photometric, "ascii");
  writeExplicitTag(chunks, 0x0028, 0x0004, "CS", photoBuf);

  const u16 = (n: number) => {
    const b = Buffer.alloc(2);
    b.writeUInt16LE(n, 0);
    return b;
  };
  writeExplicitTag(chunks, 0x0028, 0x0010, "US", u16(height));
  writeExplicitTag(chunks, 0x0028, 0x0011, "US", u16(width));
  writeExplicitTag(chunks, 0x0028, 0x0100, "US", u16(bitsAllocated));
  writeExplicitTag(chunks, 0x0028, 0x0101, "US", u16(bitsAllocated));
  writeExplicitTag(chunks, 0x0028, 0x0103, "US", u16(0));

  const px = Buffer.alloc(width * height * (bitsAllocated === 16 ? 2 : 1));
  if (bitsAllocated === 16) {
    px.writeUInt16LE(0, 0);
    px.writeUInt16LE(2000, 2);
    px.writeUInt16LE(4000, 4);
    px.writeUInt16LE(1000, 6);
  } else {
    px[0] = 0;
    px[1] = 128;
    px[2] = 255;
    px[3] = 64;
  }
  writeExplicitTag(chunks, 0x7fe0, 0x0010, bitsAllocated === 16 ? "OW" : "OB", px);

  const full = Buffer.concat(chunks);
  return full.buffer.slice(full.byteOffset, full.byteOffset + full.byteLength);
}

describe("archiveExtractor & DICOM", () => {
  it("extracts clean plain text from MHT radiology reports", () => {
    const mht = [
      "MIME-Version: 1.0",
      "Content-Type: text/html; charset=utf-8",
      "",
      "<style>body{font-size:12pt;}</style>",
      "<table><tr><td><b>Exam:</b></td><td>Lumbar Spine</td></tr></table>",
      "<br>Impression:&nbsp;Normal&amp;unremarkable.",
    ].join("\r\n");

    const text = extractReportTextFromMht(mht);
    expect(text).toContain("Exam: Lumbar Spine");
    expect(text).toContain("Impression: Normal&unremarkable.");
    expect(text).not.toContain("<style>");
    expect(text).not.toContain("MIME-Version");
  });

  it("parses and renders 8-bit and 16-bit Explicit VR DICOM buffers", () => {
    const img16 = parseDicom(makeSyntheticExplicitDicom(2, 2, 16));
    expect(img16.width).toBe(2);
    expect(img16.height).toBe(2);
    expect(img16.modality).toBe("DX");
    expect(img16.minPixel).toBe(0);
    expect(img16.maxPixel).toBe(4000);

    const rgba = renderDicomToRgba(img16, { windowCenter: 2000, windowWidth: 4000 });
    expect(rgba[0]).toBe(0); // pixel 0
    expect(rgba[4]).toBe(128); // pixel 2000
    expect(rgba[8]).toBe(255); // pixel 4000

    const inverted = renderDicomToRgba(img16, { windowCenter: 2000, windowWidth: 4000, invert: true });
    expect(inverted[0]).toBe(255);
    expect(inverted[8]).toBe(0);
  });

  it("blocks path traversal in resolveArchiveFilePath", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hv-arch-test-"));
    tempDirs.push(tmp);
    configureAiSettingsStore({ dataDir: tmp });
    const dbPath = path.join(tmp, "health.db");
    const db = new DatabaseSync(dbPath);
    db.exec(
      "CREATE TABLE documents (id INTEGER PRIMARY KEY, sha256 TEXT, filename TEXT, file_ext TEXT, source_path TEXT, extraction_status TEXT);"
    );
    db.prepare(
      "INSERT INTO documents VALUES (1, 'deadbeefdeadbeef', 'scan.7z', '.7z', 'C:\\\\fake\\\\scan.7z', 'imaging_index_only')"
    ).run();
    db.close();
    setDbPath(dbPath);

    expect(() => resolveArchiveFilePath(1, "../secret.txt")).toThrow();
    expect(() => resolveArchiveFilePath(1, "..\\secret.txt")).toThrow();
  });

  it("detects companion imaging folders only when CD markers exist", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hv-companion-test-"));
    tempDirs.push(tmp);

    const regularDir = path.join(tmp, "regular");
    fs.mkdirSync(regularDir, { recursive: true });
    const regularDoc = path.join(regularDir, "note.docx");
    fs.writeFileSync(regularDoc, "hello");
    expect(findCompanionImagingDir(regularDoc)).toBeNull();

    const studyDir = path.join(tmp, "spine-mri");
    fs.mkdirSync(studyDir, { recursive: true });
    const studyDoc = path.join(studyDir, "Study Result.docx");
    fs.writeFileSync(studyDoc, "report");
    fs.writeFileSync(path.join(studyDir, "DICOMDIR"), "DICM");
    expect(findCompanionImagingDir(studyDoc)).toBe(path.resolve(studyDir));

    const iheDir = path.join(tmp, "ihe-study");
    fs.mkdirSync(path.join(iheDir, "IHE_PDI"), { recursive: true });
    const iheDoc = path.join(iheDir, "summary.pdf");
    fs.writeFileSync(iheDoc, "%PDF");
    expect(findCompanionImagingDir(iheDoc)).toBe(path.resolve(iheDir));
  });

  it("scans unpacked companion folders, filters McKesson/viewer chrome, and leaves no manifest.json", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hv-folder-scan-"));
    tempDirs.push(tmp);

    configureAiSettingsStore({ dataDir: path.join(tmp, "appdata") });
    const studyDir = path.join(tmp, "study");
    fs.mkdirSync(path.join(studyDir, "data", "16201427"), { recursive: true });
    fs.mkdirSync(path.join(studyDir, "data", "ali"), { recursive: true });
    fs.mkdirSync(path.join(studyDir, "data", "VIEWER"), { recursive: true });

    const studyDoc = path.join(studyDir, "Study Result.docx");
    fs.writeFileSync(studyDoc, "docx");
    fs.writeFileSync(path.join(studyDir, "DICOMDIR"), "DICM");
    fs.writeFileSync(path.join(studyDir, "data", "16201427", "EXP0000.jpg"), Buffer.from([0xff, 0xd8, 0xff]));
    fs.writeFileSync(path.join(studyDir, "data", "ali", "icon.png"), Buffer.from([0x89, 0x50]));
    fs.writeFileSync(path.join(studyDir, "data", "VIEWER", "ui.png"), Buffer.from([0x89, 0x50]));
    fs.writeFileSync(
      path.join(studyDir, "data", "16201427", "Study.htm"),
      "<html><frameset rows='100,*'></frameset></html>"
    );

    const dbPath = path.join(tmp, "health.db");
    const db = new DatabaseSync(dbPath);
    db.exec(
      "CREATE TABLE documents (id INTEGER PRIMARY KEY, sha256 TEXT, filename TEXT, file_ext TEXT, source_path TEXT, extraction_status TEXT);"
    );
    db.prepare(
      "INSERT INTO documents VALUES (7, 'abcdef0123456789', 'Study Result.docx', '.docx', ?, 'extracted')"
    ).run(studyDoc);
    db.close();
    setDbPath(dbPath);

    const manifest = getCachedArchiveManifest(7);
    expect(manifest).not.toBeNull();
    expect(manifest!.sourceKind).toBe("folder");
    expect(manifest!.counts).toEqual({ images: 1, dicoms: 0, pdfs: 0, reports: 0 });
    expect(manifest!.items[0].name).toBe("EXP0000.jpg");
    expect(fs.existsSync(path.join(studyDir, "manifest.json"))).toBe(false);

    const resolved = resolveArchiveFilePath(7, "data/16201427/EXP0000.jpg");
    expect(resolved.mimeType).toBe("image/jpeg");
    expect(() => resolveArchiveFilePath(7, "../outside.txt")).toThrow();
  });

  it("filters eFilm/Jefferson splash images, metadata txt, and empty report placeholders", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hv-chrome-filter-"));
    tempDirs.push(tmp);

    fs.mkdirSync(path.join(tmp, "ST001", "SE000001"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "Reports"), { recursive: true });

    fs.writeFileSync(path.join(tmp, "efSplash.bmp"), "BM");
    fs.writeFileSync(path.join(tmp, "JeffBack88.jpg"), "JPG");
    fs.writeFileSync(path.join(tmp, "RoundedRect_Blue1.png"), "PNG");
    fs.writeFileSync(path.join(tmp, "loadingScreen.jpg"), "JPG");
    fs.writeFileSync(path.join(tmp, "ThirdParties.txt"), "Copyright notices for bundled viewer libs");
    fs.writeFileSync(
      path.join(tmp, "Reports", "Index.htm"),
      "<html><body><h2>No reports are available.</h2></body></html>"
    );

    const dicomBuf = Buffer.from(makeSyntheticExplicitDicom(2, 2, 16));
    fs.writeFileSync(path.join(tmp, "ST001", "SE000001", "I000001"), dicomBuf);

    const manifest = scanImagingDirectory(tmp, {
      docId: 99,
      filename: "brain.7z",
      sha256: "0011223344556677",
      sourceKind: "archive",
    });

    expect(manifest.counts).toEqual({ images: 0, dicoms: 1, pdfs: 0, reports: 0 });
    expect(manifest.items[0].relPath).toBe("ST001/SE000001/I000001");
    expect(manifest.items[0].series).toBe("SE000001");
  });

  it("extracts multi-fragment encapsulated JPEG frames and skips the Basic Offset Table", () => {
    const itemHdr = (elem: number, len: number) => {
      const b = Buffer.alloc(8);
      b.writeUInt16LE(0xfffe, 0);
      b.writeUInt16LE(elem, 2);
      b.writeUInt32LE(len, 4);
      return b;
    };
    const bot = Buffer.from([0x00, 0x00, 0x00, 0x00]);
    const frag1 = Buffer.from([0xff, 0xd8, 0x11, 0x22]);
    const frag2 = Buffer.from([0x33, 0x44, 0xff, 0xd9]);
    const buf = Buffer.concat([
      itemHdr(0xe000, bot.length),
      bot,
      itemHdr(0xe000, frag1.length),
      frag1,
      itemHdr(0xe000, frag2.length),
      frag2,
      itemHdr(0xe0dd, 0),
    ]);
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    const frame = extractEncapsulatedFrame(ab, new DataView(ab), 0);
    expect(Array.from(frame)).toEqual([0xff, 0xd8, 0x11, 0x22, 0x33, 0x44, 0xff, 0xd9]);
  });

  it("throws a friendly error for unsupported compressed transfer syntaxes", () => {
    const chunks: Buffer[] = [Buffer.alloc(128), Buffer.from("DICM", "ascii")];
    writeExplicitTag(chunks, 0x0002, 0x0010, "UI", Buffer.from("1.2.840.10008.1.2.4.90", "ascii"));
    const full = Buffer.concat(chunks);
    const ab = full.buffer.slice(full.byteOffset, full.byteOffset + full.byteLength);
    expect(() => parseDicom(ab)).toThrow(
      "Compressed DICOM (1.2.840.10008.1.2.4.90) is not decoded inline. Use the Previews tab to view rendered slices."
    );
  });

  it("skips undefined-length sequences with item delimitation before reading image tags", () => {
    const u16 = (n: number) => {
      const b = Buffer.alloc(2);
      b.writeUInt16LE(n, 0);
      return b;
    };
    const tagHdr = (group: number, elem: number, len: number) => {
      const b = Buffer.alloc(8);
      b.writeUInt16LE(group, 0);
      b.writeUInt16LE(elem, 2);
      b.writeUInt32LE(len, 4);
      return b;
    };
    const chunks: Buffer[] = [Buffer.alloc(128), Buffer.from("DICM", "ascii")];
    // Implicit VR Little Endian
    writeExplicitTag(chunks, 0x0002, 0x0010, "UI", Buffer.from("1.2.840.10008.1.2\0", "ascii"));
    // Undefined-length sequence (0008,1140) containing an undefined-length item (fffe,e000)
    const innerTagVal = Buffer.from("1.2.840.10008.5.1.4.1.1.4\0", "ascii");
    chunks.push(
      tagHdr(0x0008, 0x1140, 0xffffffff),
      tagHdr(0xfffe, 0xe000, 0xffffffff),
      tagHdr(0x0008, 0x1150, innerTagVal.length),
      innerTagVal,
      tagHdr(0xfffe, 0xe00d, 0),
      tagHdr(0xfffe, 0xe0dd, 0),
      tagHdr(0x0028, 0x0010, 2),
      u16(1),
      tagHdr(0x0028, 0x0011, 2),
      u16(2),
      tagHdr(0x0028, 0x0100, 2),
      u16(16),
      tagHdr(0x0028, 0x0101, 2),
      u16(12),
      tagHdr(0x0028, 0x0103, 2),
      u16(0),
      tagHdr(0x7fe0, 0x0010, 4),
      u16(100),
      u16(2000)
    );
    const full = Buffer.concat(chunks);
    const ab = full.buffer.slice(full.byteOffset, full.byteOffset + full.byteLength);
    const img = parseDicom(ab);
    expect(img.width).toBe(2);
    expect(img.height).toBe(1);
    expect(img.bitsStored).toBe(12);
    expect(img.minPixel).toBe(100);
    expect(img.maxPixel).toBe(2000);
  });
});
