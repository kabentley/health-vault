import AdmZip from "adm-zip";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { loadVaultExtractorConfig } from "./aiExtractor.js";
import { withDb, withWriteDb } from "./db.js";
import { classifyHealthDocument } from "./documentClassifier.js";
import type { ImportedFileResult } from "./importPdf.js";
import { getPdfJsAssetDirs } from "./pdfjsAssets.js";

const MAX_DOC_BYTES = 100 * 1024 * 1024; // 100 MB
const MAX_ARCHIVE_BYTES = 350 * 1024 * 1024; // 350 MB
const SUPPORTED_EXTS = new Set([
  ".pdf",
  ".docx",
  ".txt",
  ".md",
  ".7z",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".tif",
  ".tiff",
  ".bmp",
]);
const JUNK_FILENAMES = new Set(["desktop.ini", ".ds_store", "thumbs.db"]);
const PDF_MAGIC = Buffer.from("%PDF-");

/**
 * Expands a list of dropped or picked file/folder paths into an ordered,
 * case-insensitively deduplicated list of real files (skipping OS junk files).
 */
export function expandPathsForImport(rawPaths: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();

  const walk = (target: string) => {
    if (!target || typeof target !== "string") return;
    const resolved = path.resolve(target);
    if (!fs.existsSync(resolved)) return;
    let st: fs.Stats;
    try {
      st = fs.statSync(resolved);
    } catch {
      return;
    }
    if (st.isDirectory()) {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(resolved, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        if (JUNK_FILENAMES.has(ent.name.toLowerCase())) continue;
        walk(path.join(resolved, ent.name));
      }
      return;
    }
    if (!st.isFile()) return;
    const base = path.basename(resolved).toLowerCase();
    if (JUNK_FILENAMES.has(base)) return;
    const key = resolved.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(resolved);
  };

  for (const p of rawPaths) {
    walk(p);
  }
  return out;
}

type PdfTextItem = { str?: string; hasEOL?: boolean };
type PdfJsModule = {
  getDocument: (params: Record<string, unknown>) => {
    promise: Promise<{
      numPages: number;
      getPage: (n: number) => Promise<{
        getTextContent: () => Promise<{ items: PdfTextItem[] }>;
      }>;
      destroy: () => Promise<void>;
    }>;
  };
};

function sanitizeFilename(rawName: string): string {
  const base = path.basename(rawName || "document.pdf");
  const stripped = base
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/, "");
  return stripped || "document.pdf";
}

function sha256Hex(buffer: Buffer): string {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function extractDocxText(buffer: Buffer): string {
  const zip = new AdmZip(buffer);
  const entry = zip.getEntry("word/document.xml");
  if (!entry) return "";
  const xml = entry.getData().toString("utf8");
  return decodeXmlEntities(
    xml
      .replace(/<\/w:p>/g, "\n")
      .replace(/<w:tab\/>/g, "\t")
      .replace(/<[^>]+>/g, "")
  )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function extractPdfText(
  buffer: Buffer
): Promise<{ text: string; pageCount: number; charCount: number; needsOcr: number }> {
  const pdfjs = (await import("pdfjs-dist/legacy/build/pdf.mjs")) as unknown as PdfJsModule;
  const assetDirs = await getPdfJsAssetDirs().catch(() => null);
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(buffer),
    useSystemFonts: true,
    disableFontFace: true,
    isEvalSupported: false,
    verbosity: 0,
    ...(assetDirs?.cmapsDir ? { cMapUrl: `${assetDirs.cmapsDir}/`, cMapPacked: true } : {}),
    ...(assetDirs?.standardFontsDir ? { standardFontDataUrl: `${assetDirs.standardFontsDir}/` } : {}),
  });

  const doc = await loadingTask.promise;
  try {
    const pages: string[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      let pageText = "";
      for (const item of tc.items) {
        if (item.str) {
          pageText += pageText && !pageText.endsWith(" ") && !item.str.startsWith(" ")
            ? ` ${item.str}`
            : item.str;
        }
        if (item.hasEOL) pageText += "\n";
      }
      pages.push(`--- Page ${i} ---\n${pageText.trim()}`);
    }
    const fullText = pages.join("\n\n").trim();
    const nonWs = fullText.replace(/\s+/g, "");
    const charCount = nonWs.length;
    const alnumCount = (nonWs.match(/[A-Za-z0-9.,:/()%-]/g) || []).length;
    const ratio = charCount > 0 ? alnumCount / charCount : 0;
    const charsPerPage = doc.numPages > 0 ? charCount / doc.numPages : 0;
    const needsOcr = doc.numPages > 0 && (charsPerPage < 120 || ratio < 0.72) ? 1 : 0;
    return { text: fullText, pageCount: doc.numPages, charCount, needsOcr };
  } finally {
    await doc.destroy().catch(() => {});
  }
}

export interface VaultImportResult extends ImportedFileResult {
  docId?: number;
  needsVisionOcr?: boolean;
  title?: string;
  category?: string;
  docType?: string;
  provider?: string | null;
  facility?: string | null;
  docDate?: string | null;
}

/**
 * Imports a PDF, DOCX, image, or .7z imaging archive directly into the encrypted SQLCipher
 * vault's `document_blobs` table without leaving any plaintext copy on disk.
 */
export async function importFileIntoEncryptedVault(
  rawFilename: string,
  buffer: Buffer
): Promise<VaultImportResult> {
  const safeName = sanitizeFilename(rawFilename);
  const ext = path.extname(safeName).toLowerCase();

  if (!SUPPORTED_EXTS.has(ext)) {
    return { filename: safeName, status: "error", error: `Unsupported file type: ${ext || "(none)"}` };
  }
  if (!buffer || buffer.length === 0) {
    return { filename: safeName, status: "error", error: "File is empty." };
  }
  const limit = ext === ".7z" ? MAX_ARCHIVE_BYTES : MAX_DOC_BYTES;
  if (buffer.length > limit) {
    return {
      filename: safeName,
      status: "error",
      error: `File exceeds ${Math.round(limit / (1024 * 1024))} MB limit.`,
    };
  }
  if (ext === ".pdf" && !buffer.subarray(0, 1024).includes(PDF_MAGIC)) {
    return { filename: safeName, status: "error", error: "File is not a valid PDF (missing %PDF- header)." };
  }

  const sha256 = sha256Hex(buffer);

  const existing = withDb(
    (db) =>
      db
        .prepare("SELECT id, filename FROM documents WHERE sha256 = ?")
        .get(sha256) as { id: number; filename: string } | undefined
  );
  if (existing) {
    return {
      filename: safeName,
      status: "duplicate",
      sha256,
      existingDocId: existing.id,
      existingFilename: existing.filename,
    };
  }

  let extractedText = "";
  let pageCount = 0;
  let charCount = 0;
  let needsOcr = 0;
  let status = "extracted";

  if (ext === ".pdf") {
    try {
      const pdfRes = await extractPdfText(buffer);
      extractedText = pdfRes.text;
      pageCount = pdfRes.pageCount;
      charCount = pdfRes.charCount;
      needsOcr = pdfRes.needsOcr;
      status = needsOcr ? "needs_vision_ocr" : "extracted";
    } catch {
      extractedText = "";
      pageCount = 0;
      charCount = 0;
      needsOcr = 1;
      status = "needs_vision_ocr";
    }
  } else if (ext === ".docx") {
    try {
      extractedText = extractDocxText(buffer);
      pageCount = 1;
      charCount = extractedText.replace(/\s+/g, "").length;
    } catch {
      extractedText = "";
      pageCount = 1;
    }
  } else if (ext === ".txt" || ext === ".md") {
    extractedText = buffer.toString("utf8").trim();
    pageCount = 1;
    charCount = extractedText.replace(/\s+/g, "").length;
    needsOcr = 0;
    status = "extracted";
  } else if (ext === ".7z") {
    extractedText = `Medical imaging archive (${safeName}, ${(buffer.length / (1024 * 1024)).toFixed(1)} MB) stored encrypted inside HealthVault.`;
    pageCount = 0;
    charCount = 0;
    needsOcr = 0;
    status = "imaging_index_only";
  } else {
    // Image file
    pageCount = 1;
    needsOcr = 1;
    status = "needs_vision_ocr";
  }

  const { defaultPerson, dobExcludeDates } = loadVaultExtractorConfig();
  const classification = classifyHealthDocument(safeName, ext, extractedText, { dobExcludeDates });
  const nowIso = new Date().toISOString();

  const docId = withWriteDb((db) => {
    db.exec("BEGIN IMMEDIATE;");
    try {
      const info = db
        .prepare(
          `INSERT INTO documents (
            sha256, source_path, source_origin, filename, file_ext,
            file_size, file_mtime, person, category, doc_type,
            doc_date, date_source, provider, facility, title,
            page_count, ocr_char_count, needs_vision_ocr,
            extracted_text, summary, extraction_status, ingested_at
          ) VALUES (?, '', 'vault_import', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          sha256,
          safeName,
          ext,
          buffer.length,
          nowIso,
          defaultPerson,
          classification.category,
          classification.docType,
          classification.docDate,
          classification.dateSource,
          classification.provider,
          classification.facility,
          classification.suggestedTitle,
          pageCount,
          charCount,
          needsOcr,
          extractedText,
          classification.summary,
          status,
          nowIso
        );
      const id = Number(info.lastInsertRowid);
      db.prepare("INSERT INTO document_blobs (document_id, content) VALUES (?, ?)").run(id, buffer);
      db.prepare(
        `INSERT INTO ingest_runs (run_at, source, files_scanned, files_added, rows_added, notes)
         VALUES (?, 'vault_import', 1, 1, 1, ?)`
      ).run(
        nowIso.slice(0, 19),
        `doc_id=${id}, doc_type=${classification.docType}, filename=${safeName}`
      );
      db.exec("COMMIT;");
      return id;
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    }
  });

  return {
    filename: safeName,
    status: "imported",
    sha256,
    docId,
    needsVisionOcr: needsOcr === 1,
    title: classification.suggestedTitle,
    category: classification.category,
    docType: classification.docType,
    provider: classification.provider,
    facility: classification.facility,
    docDate: classification.docDate,
  };
}
