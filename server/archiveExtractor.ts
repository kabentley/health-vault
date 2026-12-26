import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import sevenBin from "7zip-bin";
import { getDataDir } from "./aiSettings.js";
import { onVaultClose, withDb, withWriteDb } from "./db.js";

const execFileAsync = promisify(execFile);

export type ArchiveEntryKind = "image" | "dicom" | "pdf" | "report";

export interface ArchiveItem {
  relPath: string;
  name: string;
  series: string;
  kind: ArchiveEntryKind;
  sizeBytes: number;
  mimeType: string;
}

export interface ArchiveReport {
  relPath: string;
  name: string;
  text: string;
}

export interface ArchiveManifest {
  docId: number;
  filename: string;
  sha256: string | null;
  sourceKind?: "archive" | "folder";
  extractedDir: string;
  extractedAt: string;
  items: ArchiveItem[];
  reports: ArchiveReport[];
  counts: {
    images: number;
    dicoms: number;
    pdfs: number;
    reports: number;
  };
}

const IMAGE_EXT_MIME: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
};

const SKIP_REPORT_NAMES = new Set([
  "index.htm",
  "index.html",
  "linkpage.htm",
  "readme.txt",
  "autorun.inf",
  "colourmapping.txt",
  "contents.txt",
  "eftitle.txt",
  "thirdparties.txt",
  "advancedviewerlocation.txt",
  "baginfo.txt",
  "interface.txt",
  "locale.txt",
  "quickviewer.txt",
]);

const IGNORED_DIR_SEGMENTS = new Set([
  "RESOURCE",
  "PREREQUISITES",
  "MPT",
  "ALI",
  "VIEWER",
  "PROFILES",
]);

const VIEWER_IMAGE_NAME_RE = /^(efsplash|voxlogo|oia|loading|roundedrect|jeff)/i;
const VIEWER_BACK_IMAGE_RE = /background\d*\.|back\d*\.(jpg|jpeg|png|bmp)$/i;
const VIEWER_HTML_NAME_RE = /^(ainfo|cine|doc|doch|img|pinfo|sinfo|study|print|viewdocs)[a-z0-9_-]*\.html?$/i;

const folderManifestCache = new Map<string, ArchiveManifest>();
const ephemeralManifestCache = new Map<number, ArchiveManifest>();

export function getEphemeralImagingRoot(): string {
  return path.join(os.tmpdir(), `healthvault-imaging-${process.pid}`);
}

export function getEphemeralDocDir(docId: number): string {
  return path.join(getEphemeralImagingRoot(), `doc-${docId}`);
}

export function cleanupEphemeralImaging(): void {
  ephemeralManifestCache.clear();
  folderManifestCache.clear();
  const root = getEphemeralImagingRoot();
  try {
    if (fs.existsSync(root)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  } catch {
    // ignore OS-locked temp files on shutdown
  }
}

onVaultClose(() => {
  cleanupEphemeralImaging();
});

function hasTable(db: Parameters<Parameters<typeof withDb>[0]>[0], name: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as { name?: string } | undefined;
  return Boolean(row?.name);
}

function getEmbeddedArchiveBlob(docId: number, fileExt: string): { content: Buffer; filename: string } | null {
  return withDb((db) => {
    if (fileExt !== ".7z" && hasTable(db, "document_companion_blobs")) {
      const comp = db
        .prepare("SELECT filename, content FROM document_companion_blobs WHERE document_id = ?")
        .get(docId) as { filename: string; content: Buffer } | undefined;
      if (comp?.content) {
        return {
          filename: comp.filename,
          content: Buffer.isBuffer(comp.content) ? comp.content : Buffer.from(comp.content),
        };
      }
    }
    if (fileExt === ".7z" && hasTable(db, "document_blobs")) {
      const blob = db
        .prepare("SELECT content FROM document_blobs WHERE document_id = ?")
        .get(docId) as { content: Buffer } | undefined;
      if (blob?.content) {
        return {
          filename: `doc-${docId}.7z`,
          content: Buffer.isBuffer(blob.content) ? blob.content : Buffer.from(blob.content),
        };
      }
    }
    return null;
  });
}

export function hasCompanionImagingForDoc(
  docId: number,
  fileExt: string | null | undefined,
  sourcePath: string | null | undefined
): boolean {
  const ext = (fileExt || "").toLowerCase();
  if (ext === ".7z") return false;
  try {
    const hasBlob = withDb((db) => {
      if (!hasTable(db, "document_companion_blobs")) return false;
      const row = db
        .prepare("SELECT 1 AS ok FROM document_companion_blobs WHERE document_id = ?")
        .get(docId) as { ok?: number } | undefined;
      return Boolean(row?.ok);
    });
    if (hasBlob) return true;
  } catch {
    // ignore
  }
  return Boolean(findCompanionImagingDir(sourcePath));
}

export function getArchiveCacheRoot(): string {
  return path.join(getDataDir(), "archive-cache");
}

export function getArchiveCacheDir(docId: number, sha256?: string | null): string {
  const key = sha256 && /^[a-f0-9]{16,}$/i.test(sha256) ? sha256.toLowerCase() : `doc-${docId}`;
  return path.join(getArchiveCacheRoot(), key);
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => {
      const code = Number(n);
      return Number.isFinite(code) && code > 0 ? String.fromCharCode(code) : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCharCode(code) : "";
    });
}

function decodeQuotedPrintable(input: string): string {
  const unfolded = input.replace(/=\r?\n/g, "");
  return unfolded.replace(/=([0-9A-Fa-f]{2})/g, (_m, hex) =>
    String.fromCharCode(Number.parseInt(hex, 16))
  );
}

export function extractReportTextFromMht(raw: string): string {
  let body = raw;
  const headerSplit = raw.match(/\r?\n\r?\n/);
  if (headerSplit && headerSplit.index !== undefined) {
    const headers = raw.slice(0, headerSplit.index);
    const rest = raw.slice(headerSplit.index + headerSplit[0].length);
    if (/^MIME-Version:/im.test(headers) || /^Content-Type:/im.test(headers)) {
      body = /quoted-printable/i.test(headers) ? decodeQuotedPrintable(rest) : rest;
    }
  }

  const cleaned = body
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<\/(?:td|th)>/gi, "  ")
    .replace(/<[^>]+>/g, "");

  return decodeHtmlEntities(cleaned)
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line, idx, arr) => line.length > 0 || (idx > 0 && arr[idx - 1].length > 0))
    .join("\n")
    .trim();
}

export function isDicomFile(filePath: string): boolean {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(132);
    const bytesRead = fs.readSync(fd, buf, 0, 132, 0);
    return bytesRead === 132 && buf.subarray(128, 132).toString("ascii") === "DICM";
  } catch {
    return false;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

function walkFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function seriesLabelFor(relPath: string, kind: ArchiveEntryKind): string {
  const parts = relPath.split("/").filter(Boolean);
  const parent = parts.length >= 2 ? parts[parts.length - 2] : "";
  if (kind === "image" && parts[0]?.toUpperCase() === "IHE_PDI") {
    return parent ? `Previews (${parent})` : "Previews";
  }
  if (parent) return parent;
  return kind === "dicom" ? "DICOM" : kind === "image" ? "Images" : kind === "pdf" ? "PDFs" : "Reports";
}

function naturalCompare(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

function loadDocRecord(docId: number): {
  id: number;
  sha256: string | null;
  filename: string;
  file_ext: string;
  source_path: string;
  extraction_status: string;
} {
  const doc = withDb(
    (db) =>
      db
        .prepare(
          "SELECT id, sha256, filename, file_ext, source_path, extraction_status FROM documents WHERE id = ?"
        )
        .get(docId) as
        | {
            id: number;
            sha256: string | null;
            filename: string;
            file_ext: string;
            source_path: string;
            extraction_status: string;
          }
        | undefined
  );
  if (!doc) {
    throw Object.assign(new Error(`Document #${docId} not found.`), { statusCode: 404 });
  }
  return doc;
}

export function findCompanionImagingDir(sourcePath: string | null | undefined): string | null {
  if (!sourcePath) return null;
  try {
    if (!fs.existsSync(sourcePath)) return null;
    const dir = path.dirname(sourcePath);
    if (!fs.existsSync(dir)) return null;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      const upper = ent.name.toUpperCase();
      if (ent.isFile() && upper === "DICOMDIR") {
        return path.resolve(dir);
      }
      if (ent.isDirectory() && (upper === "IHE_PDI" || upper === "DICOM")) {
        return path.resolve(dir);
      }
    }
    return null;
  } catch {
    return null;
  }
}

function isIgnoredImagingRelPath(relPath: string): boolean {
  const segments = relPath.split("/").filter(Boolean);
  for (let i = 0; i < segments.length - 1; i++) {
    const upper = segments[i].toUpperCase();
    if (IGNORED_DIR_SEGMENTS.has(upper) || upper.startsWith("OSIRIX")) {
      return true;
    }
  }
  return false;
}

export function scanImagingDirectory(
  rootDir: string,
  opts: {
    docId: number;
    filename: string;
    sha256: string | null;
    sourceKind: "archive" | "folder";
    excludeSelfPath?: string;
  }
): ArchiveManifest {
  const resolvedRoot = path.resolve(rootDir);
  const excludeResolved = opts.excludeSelfPath ? path.resolve(opts.excludeSelfPath).toLowerCase() : null;
  const allFiles = walkFiles(resolvedRoot);
  const items: ArchiveItem[] = [];
  const reports: ArchiveReport[] = [];

  for (const fullPath of allFiles) {
    if (excludeResolved && path.resolve(fullPath).toLowerCase() === excludeResolved) continue;
    const relPath = path.relative(resolvedRoot, fullPath).replace(/\\/g, "/");
    if (relPath === "manifest.json") continue;
    if (isIgnoredImagingRelPath(relPath)) continue;

    const name = path.basename(fullPath);
    const lowerName = name.toLowerCase();
    const fext = path.extname(name).toLowerCase();
    const stat = fs.statSync(fullPath);

    if (IMAGE_EXT_MIME[fext]) {
      if (VIEWER_IMAGE_NAME_RE.test(name) || VIEWER_BACK_IMAGE_RE.test(name)) {
        continue;
      }
      items.push({
        relPath,
        name,
        series: seriesLabelFor(relPath, "image"),
        kind: "image",
        sizeBytes: stat.size,
        mimeType: IMAGE_EXT_MIME[fext],
      });
    } else if (fext === ".pdf") {
      items.push({
        relPath,
        name,
        series: seriesLabelFor(relPath, "pdf"),
        kind: "pdf",
        sizeBytes: stat.size,
        mimeType: "application/pdf",
      });
    } else if (fext === ".mht" || fext === ".htm" || fext === ".html" || fext === ".txt") {
      if (SKIP_REPORT_NAMES.has(lowerName)) continue;
      if ((fext === ".htm" || fext === ".html") && VIEWER_HTML_NAME_RE.test(name)) continue;
      try {
        const raw = fs.readFileSync(fullPath, "utf-8");
        if (fext !== ".txt" && /<frameset\b|<hta:application\b/i.test(raw)) continue;
        const text = fext === ".txt" ? raw.trim() : extractReportTextFromMht(raw);
        if (text.length < 20 || /no reports are available/i.test(text)) continue;
        reports.push({ relPath, name, text });
        items.push({
          relPath,
          name,
          series: seriesLabelFor(relPath, "report"),
          kind: "report",
          sizeBytes: stat.size,
          mimeType: "text/plain; charset=utf-8",
        });
      } catch {
        // ignore unreadable report files
      }
    } else if (lowerName !== "dicomdir" && (fext === ".dcm" || fext === "" || isDicomFile(fullPath))) {
      if (isDicomFile(fullPath)) {
        items.push({
          relPath,
          name,
          series: seriesLabelFor(relPath, "dicom"),
          kind: "dicom",
          sizeBytes: stat.size,
          mimeType: "application/dicom",
        });
      }
    }
  }

  items.sort((a, b) => naturalCompare(a.series, b.series) || naturalCompare(a.name, b.name));

  const counts = {
    images: items.filter((i) => i.kind === "image").length,
    dicoms: items.filter((i) => i.kind === "dicom").length,
    pdfs: items.filter((i) => i.kind === "pdf").length,
    reports: reports.length,
  };

  return {
    docId: opts.docId,
    filename: opts.filename,
    sha256: opts.sha256,
    sourceKind: opts.sourceKind,
    extractedDir: resolvedRoot,
    extractedAt: new Date().toISOString(),
    items,
    reports,
    counts,
  };
}

export function getCachedArchiveManifest(docId: number): ArchiveManifest | null {
  const doc = loadDocRecord(docId);
  const ext = (doc.file_ext || path.extname(doc.source_path)).toLowerCase();

  // Check ephemeral decrypted cache first (encrypted vault mode)
  const ephCached = ephemeralManifestCache.get(doc.id);
  if (ephCached && fs.existsSync(ephCached.extractedDir)) {
    return ephCached;
  }

  // If this doc has an encrypted blob archive, require extract call to populate ephemeral dir
  const hasBlob = Boolean(getEmbeddedArchiveBlob(doc.id, ext));
  if (hasBlob) return null;

  if (ext !== ".7z") {
    const companionDir = findCompanionImagingDir(doc.source_path);
    if (!companionDir) return null;
    const cached = folderManifestCache.get(companionDir);
    if (cached && cached.docId === doc.id) return cached;
    const manifest = scanImagingDirectory(companionDir, {
      docId: doc.id,
      filename: doc.filename,
      sha256: doc.sha256,
      sourceKind: "folder",
      excludeSelfPath: doc.source_path,
    });
    folderManifestCache.set(companionDir, manifest);
    return manifest;
  }

  const cacheDir = getArchiveCacheDir(doc.id, doc.sha256);
  const manifestPath = path.join(cacheDir, "manifest.json");
  if (!fs.existsSync(manifestPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as ArchiveManifest;
  } catch {
    return null;
  }
}

export async function extractArchiveForDocument(
  docId: number,
  options?: { force?: boolean; allowDbUpdate?: boolean }
): Promise<ArchiveManifest> {
  const doc = loadDocRecord(docId);
  const ext = (doc.file_ext || path.extname(doc.source_path)).toLowerCase();

  // 1. Encrypted vault blob path (extracts into ephemeral session temp dir, wiped on Lock/Quit)
  const embedded = getEmbeddedArchiveBlob(doc.id, ext);
  if (embedded) {
    const ephDir = path.resolve(getEphemeralDocDir(doc.id));
    if (!options?.force) {
      const existing = ephemeralManifestCache.get(doc.id);
      if (existing && fs.existsSync(existing.extractedDir)) {
        return existing;
      }
    }
    if (fs.existsSync(ephDir)) {
      fs.rmSync(ephDir, { recursive: true, force: true });
    }
    fs.mkdirSync(ephDir, { recursive: true });
    const tmpArchive = path.join(getEphemeralImagingRoot(), `.tmp-${doc.id}-${Date.now()}.7z`);
    fs.mkdirSync(path.dirname(tmpArchive), { recursive: true });
    try {
      fs.writeFileSync(tmpArchive, embedded.content);
      await execFileAsync(
        sevenBin.path7za,
        [
          "x",
          tmpArchive,
          `-o${ephDir}`,
          "-y",
          "-x!*.exe",
          "-x!*.dll",
          "-x!*.cab",
          "-x!*.ico",
          "-x!*.gif",
          "-x!*PREREQUISITES*",
          "-x!*MPT*",
          "-x!*OsiriX*",
          "-x!*RESOURCE*",
        ],
        { windowsHide: true, maxBuffer: 16 * 1024 * 1024 }
      );
    } finally {
      try {
        if (fs.existsSync(tmpArchive)) fs.unlinkSync(tmpArchive);
      } catch {
        // ignore
      }
    }

    const manifest = scanImagingDirectory(ephDir, {
      docId: doc.id,
      filename: doc.filename,
      sha256: doc.sha256,
      sourceKind: "archive",
    });
    ephemeralManifestCache.set(doc.id, manifest);

    if (
      options?.allowDbUpdate !== false &&
      manifest.reports.length > 0 &&
      doc.extraction_status === "imaging_index_only"
    ) {
      const combinedText = manifest.reports.map((r) => `--- Report: ${r.name} ---\n${r.text}`).join("\n\n");
      const summaryLine = manifest.reports[0].text
        .split(/\r?\n/)
        .filter((l) => l.length > 3)
        .slice(0, 6)
        .join(" | ")
        .slice(0, 400);
      const charCount = combinedText.replace(/\s+/g, "").length;
      try {
        withWriteDb((db) => {
          db.prepare(
            `UPDATE documents
             SET extracted_text = ?,
                 ocr_char_count = ?,
                 summary = ?,
                 extraction_status = 'archive_extracted'
             WHERE id = ?`
          ).run(combinedText, charCount, summaryLine || `Extracted ${doc.filename}`, doc.id);
        });
      } catch {
        // ignore
      }
    }

    return manifest;
  }

  // 2. Legacy plaintext companion folder path
  if (ext !== ".7z") {
    const companionDir = findCompanionImagingDir(doc.source_path);
    if (!companionDir) {
      throw Object.assign(
        new Error("Only .7z medical imaging archives or unpacked imaging study folders are supported."),
        { statusCode: 400 }
      );
    }
    const manifest = scanImagingDirectory(companionDir, {
      docId: doc.id,
      filename: doc.filename,
      sha256: doc.sha256,
      sourceKind: "folder",
      excludeSelfPath: doc.source_path,
    });
    folderManifestCache.set(companionDir, manifest);
    return manifest;
  }
  if (!doc.source_path || !fs.existsSync(doc.source_path)) {
    throw Object.assign(new Error(`Archive file not found at ${doc.source_path}`), { statusCode: 404 });
  }

  const cacheDir = getArchiveCacheDir(doc.id, doc.sha256);
  const manifestPath = path.join(cacheDir, "manifest.json");
  if (!options?.force && fs.existsSync(manifestPath)) {
    try {
      return JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as ArchiveManifest;
    } catch {
      // fall through and re-extract
    }
  }

  if (options?.force && fs.existsSync(cacheDir)) {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
  fs.mkdirSync(cacheDir, { recursive: true });

  const args = [
    "x",
    doc.source_path,
    `-o${cacheDir}`,
    "-y",
    "-x!*.exe",
    "-x!*.dll",
    "-x!*.cab",
    "-x!*.ico",
    "-x!*.gif",
    "-x!*PREREQUISITES*",
    "-x!*MPT*",
    "-x!*OsiriX*",
    "-x!*RESOURCE*",
  ];

  await execFileAsync(sevenBin.path7za, args, {
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });

  const manifest = scanImagingDirectory(cacheDir, {
    docId: doc.id,
    filename: doc.filename,
    sha256: doc.sha256,
    sourceKind: "archive",
  });
  const reports = manifest.reports;

  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf-8");

  if (
    options?.allowDbUpdate !== false &&
    reports.length > 0 &&
    doc.extraction_status === "imaging_index_only"
  ) {
    const combinedText = reports.map((r) => `--- Report: ${r.name} ---\n${r.text}`).join("\n\n");
    const summaryLine = reports[0].text
      .split(/\r?\n/)
      .filter((l) => l.length > 3)
      .slice(0, 6)
      .join(" | ")
      .slice(0, 400);
    const charCount = combinedText.replace(/\s+/g, "").length;
    try {
      withWriteDb((db) => {
        db.prepare(
          `UPDATE documents
           SET extracted_text = ?,
               ocr_char_count = ?,
               summary = ?,
               extraction_status = 'archive_extracted'
           WHERE id = ?`
        ).run(combinedText, charCount, summaryLine || `Extracted ${doc.filename}`, doc.id);
      });
    } catch {
      // ignore if DB is temporarily locked
    }
  }

  return manifest;
}

export function getImagingFolderForDocument(docId: number): string | null {
  const ephCached = ephemeralManifestCache.get(docId);
  if (ephCached && fs.existsSync(ephCached.extractedDir)) {
    return ephCached.extractedDir;
  }
  const doc = loadDocRecord(docId);
  const ext = (doc.file_ext || path.extname(doc.source_path)).toLowerCase();
  if (ext === ".7z") {
    const cacheDir = path.resolve(getArchiveCacheDir(doc.id, doc.sha256));
    const root = path.resolve(getArchiveCacheRoot());
    if (!cacheDir.startsWith(root + path.sep) || !fs.existsSync(cacheDir)) return null;
    return cacheDir;
  }
  const companionDir = findCompanionImagingDir(doc.source_path);
  return companionDir && fs.existsSync(companionDir) ? companionDir : null;
}

export function resolveArchiveFilePath(
  docId: number,
  relPath: string
): { fullPath: string; mimeType: string; filename: string } {
  const doc = loadDocRecord(docId);
  const extDoc = (doc.file_ext || path.extname(doc.source_path)).toLowerCase();
  const ephCached = ephemeralManifestCache.get(doc.id);
  const baseDir =
    ephCached && fs.existsSync(ephCached.extractedDir)
      ? path.resolve(ephCached.extractedDir)
      : extDoc === ".7z"
        ? path.resolve(getArchiveCacheDir(doc.id, doc.sha256))
        : findCompanionImagingDir(doc.source_path);
  if (!baseDir) {
    throw Object.assign(new Error("Imaging folder not found for this document."), { statusCode: 404 });
  }
  const cleanRel = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleanRel || cleanRel.includes("..") || cleanRel.includes("\0")) {
    throw Object.assign(new Error("Invalid archive file path."), { statusCode: 400 });
  }
  const fullPath = path.resolve(baseDir, cleanRel);
  if (!fullPath.startsWith(baseDir + path.sep)) {
    throw Object.assign(new Error("Blocked archive path traversal."), { statusCode: 400 });
  }
  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
    throw Object.assign(new Error("Extracted archive file not found."), { statusCode: 404 });
  }

  const ext = path.extname(fullPath).toLowerCase();
  let mimeType = IMAGE_EXT_MIME[ext] || "application/octet-stream";
  if (ext === ".pdf") mimeType = "application/pdf";
  else if (ext === ".dcm" || (ext === "" && isDicomFile(fullPath))) mimeType = "application/dicom";
  else if (ext === ".txt") mimeType = "text/plain; charset=utf-8";

  return { fullPath, mimeType, filename: path.basename(fullPath) };
}
