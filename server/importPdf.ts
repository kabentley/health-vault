import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getDbPath, withDb } from "./db.js";

export const MAX_PDF_BYTES = 100 * 1024 * 1024; // 100 MB

export type ImportTarget = "manual" | "quest";

export interface ImportedFileResult {
  filename: string;
  status: "imported" | "duplicate" | "error";
  savedPath?: string;
  sha256?: string;
  existingDocId?: number;
  existingFilename?: string;
  error?: string;
}

export interface ImportBatchResult {
  imported: ImportedFileResult[];
  duplicates: ImportedFileResult[];
  errors: ImportedFileResult[];
}

const PDF_MAGIC = Buffer.from("%PDF-");

export function sanitizePdfFilename(rawName: string): string {
  const base = path.basename(rawName || "document.pdf");
  const stripped = base
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/, "");
  if (!stripped) return "document.pdf";
  const lower = stripped.toLowerCase();
  if (lower.endsWith(".pdf")) {
    const stem = stripped.slice(0, -4).replace(/[. ]+$/, "");
    return stem ? `${stem}.pdf` : "document.pdf";
  }
  return `${stripped}.pdf`;
}

function sha256Hex(buffer: Buffer): string {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function sha256FileHex(filePath: string): string {
  const buf = fs.readFileSync(filePath);
  return sha256Hex(buf);
}

function resolveUniquePath(destDir: string, safeName: string): string {
  const direct = path.join(destDir, safeName);
  if (!fs.existsSync(direct)) return direct;
  const stem = safeName.slice(0, -4);
  for (let i = 2; i < 10_000; i++) {
    const candidate = path.join(destDir, `${stem}-${i}.pdf`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(destDir, `${stem}-${Date.now()}.pdf`);
}

export function importPdfBuffer(
  rawFilename: string,
  buffer: Buffer,
  target: ImportTarget = "manual"
): ImportedFileResult {
  const safeName = sanitizePdfFilename(rawFilename);

  if (!buffer || buffer.length === 0) {
    return { filename: safeName, status: "error", error: "PDF file is empty." };
  }
  if (buffer.length > MAX_PDF_BYTES) {
    return { filename: safeName, status: "error", error: "PDF exceeds 100 MB limit." };
  }
  if (!buffer.subarray(0, 1024).includes(PDF_MAGIC)) {
    return { filename: safeName, status: "error", error: "File is not a valid PDF (missing %PDF- header)." };
  }

  const sha256 = sha256Hex(buffer);

  try {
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
  } catch {
    // Database may not exist yet or be temporarily unreadable; fall back to inbox hash check
  }

  const destDir = path.join(path.dirname(getDbPath()), "inbox", target);
  if (fs.existsSync(destDir)) {
    for (const entry of fs.readdirSync(destDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".pdf")) continue;
      const full = path.join(destDir, entry.name);
      try {
        if (sha256FileHex(full) === sha256) {
          return {
            filename: safeName,
            status: "duplicate",
            savedPath: full,
            sha256,
            existingFilename: entry.name,
          };
        }
      } catch {
        // Ignore unreadable sibling files
      }
    }
  }

  fs.mkdirSync(destDir, { recursive: true });
  const destPath = resolveUniquePath(destDir, safeName);
  fs.writeFileSync(destPath, buffer);

  return {
    filename: path.basename(destPath),
    status: "imported",
    savedPath: destPath,
    sha256,
  };
}

export function importPdfPaths(
  filePaths: string[],
  target: ImportTarget = "manual"
): ImportBatchResult {
  const result: ImportBatchResult = { imported: [], duplicates: [], errors: [] };

  for (const filePath of filePaths) {
    const base = path.basename(filePath);
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) {
        result.errors.push({ filename: base, status: "error", error: "Path is not a file." });
        continue;
      }
      if (stat.size > MAX_PDF_BYTES) {
        result.errors.push({ filename: base, status: "error", error: "PDF exceeds 100 MB limit." });
        continue;
      }
      const buf = fs.readFileSync(filePath);
      const item = importPdfBuffer(base, buf, target);
      if (item.status === "imported") {
        result.imported.push(item);
      } else if (item.status === "duplicate") {
        result.duplicates.push(item);
      } else {
        result.errors.push(item);
      }
    } catch (err) {
      result.errors.push({
        filename: base,
        status: "error",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return result;
}
