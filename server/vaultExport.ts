import AdmZip from "adm-zip";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { backupActiveVault, getDbPath, withDb } from "./db.js";

export interface IntegrityCheckResult {
  ok: boolean;
  integrityCheck: string;
  journalMode: string | null;
  totalDocuments: number;
  blobsPresent: number;
  blobsVerified: number;
  missingBlobs: Array<{ id: number; title: string; filename: string }>;
  hashMismatches: Array<{ id: number; title: string; filename: string; expected: string; actual: string }>;
  companionBlobsVerified: number;
  companionMismatches: Array<{ id: number; filename: string }>;
}

export interface BackupResult {
  filename: string;
  path: string;
  sizeBytes: number;
  createdAt: string;
  secondaryPath: string | null;
  secondaryError: string | null;
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function sanitizeSegment(raw: string): string {
  return raw.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/\s+/g, " ").trim() || "document";
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatBackupTimestamp(d: Date): string {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

function hasTable(db: Parameters<Parameters<typeof withDb>[0]>[0], name: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as { name?: string } | undefined;
  return Boolean(row?.name);
}

export function verifyVaultIntegrity(): IntegrityCheckResult {
  return withDb((db) => {
    const integrityRow = db.prepare("PRAGMA integrity_check").get() as Record<string, string> | undefined;
    const integrityCheck = integrityRow ? Object.values(integrityRow)[0] || "unknown" : "unknown";
    const jmRow = db.prepare("PRAGMA journal_mode").get() as { journal_mode?: string } | undefined;
    const journalMode = jmRow?.journal_mode ?? null;

    const docs = db
      .prepare("SELECT id, sha256, title, filename FROM documents ORDER BY id ASC")
      .all() as Array<{ id: number; sha256: string; title: string | null; filename: string }>;

    const missingBlobs: IntegrityCheckResult["missingBlobs"] = [];
    const hashMismatches: IntegrityCheckResult["hashMismatches"] = [];
    let blobsPresent = 0;
    let blobsVerified = 0;

    if (hasTable(db, "document_blobs")) {
      const getBlob = db.prepare("SELECT content FROM document_blobs WHERE document_id = ?");
      for (const doc of docs) {
        const blobRow = getBlob.get(doc.id) as { content: Buffer } | undefined;
        if (!blobRow || !blobRow.content) {
          missingBlobs.push({ id: doc.id, title: doc.title || doc.filename, filename: doc.filename });
          continue;
        }
        blobsPresent += 1;
        const buf = Buffer.isBuffer(blobRow.content) ? blobRow.content : Buffer.from(blobRow.content);
        const actual = sha256Hex(buf);
        if (doc.sha256 && actual.toLowerCase() !== doc.sha256.toLowerCase()) {
          hashMismatches.push({
            id: doc.id,
            title: doc.title || doc.filename,
            filename: doc.filename,
            expected: doc.sha256,
            actual,
          });
        } else {
          blobsVerified += 1;
        }
      }
    } else {
      for (const doc of docs) {
        missingBlobs.push({ id: doc.id, title: doc.title || doc.filename, filename: doc.filename });
      }
    }

    let companionBlobsVerified = 0;
    const companionMismatches: IntegrityCheckResult["companionMismatches"] = [];
    if (hasTable(db, "document_companion_blobs")) {
      const compRows = db
        .prepare("SELECT document_id, filename, sha256, content FROM document_companion_blobs")
        .all() as Array<{ document_id: number; filename: string; sha256: string; content: Buffer }>;
      for (const row of compRows) {
        const buf = Buffer.isBuffer(row.content) ? row.content : Buffer.from(row.content);
        const actual = sha256Hex(buf);
        if (row.sha256 && actual.toLowerCase() !== row.sha256.toLowerCase()) {
          companionMismatches.push({ id: row.document_id, filename: row.filename });
        } else {
          companionBlobsVerified += 1;
        }
      }
    }

    const ok =
      integrityCheck === "ok" &&
      missingBlobs.length === 0 &&
      hashMismatches.length === 0 &&
      companionMismatches.length === 0;

    return {
      ok,
      integrityCheck,
      journalMode,
      totalDocuments: docs.length,
      blobsPresent,
      blobsVerified,
      missingBlobs,
      hashMismatches,
      companionBlobsVerified,
      companionMismatches,
    };
  });
}

export async function createEncryptedBackup(secondaryDir?: string | null): Promise<BackupResult> {
  const dbPath = getDbPath();
  if (!fs.existsSync(dbPath)) {
    throw new Error(`Database file not found at ${dbPath}`);
  }
  const backupsDir = path.join(path.dirname(dbPath), "backups");
  fs.mkdirSync(backupsDir, { recursive: true });
  const stem = path.basename(dbPath, path.extname(dbPath)) || "health-vault";
  const ts = formatBackupTimestamp(new Date());
  let filename = `${stem}-${ts}.db`;
  let dest = path.join(backupsDir, filename);
  let suffix = 2;
  while (fs.existsSync(dest)) {
    filename = `${stem}-${ts}-${suffix}.db`;
    dest = path.join(backupsDir, filename);
    suffix += 1;
  }

  const sizeBytes = await backupActiveVault(dest);
  const st = fs.statSync(dest);

  let secondaryPath: string | null = null;
  let secondaryError: string | null = null;
  const trimmedSecondary = (secondaryDir || "").trim();
  if (trimmedSecondary) {
    try {
      fs.mkdirSync(trimmedSecondary, { recursive: true });
      const target = path.join(trimmedSecondary, filename);
      fs.copyFileSync(dest, target);
      secondaryPath = target;
    } catch (err) {
      secondaryError = err instanceof Error ? err.message : String(err);
    }
  }

  return {
    filename,
    path: dest,
    sizeBytes,
    createdAt: st.mtime.toISOString(),
    secondaryPath,
    secondaryError,
  };
}

export function exportVaultDocumentsAsZip(targetZipPath: string): {
  filesExported: number;
  companionArchivesExported: number;
  zipSizeBytes: number;
} {
  const zip = new AdmZip();
  const used = new Set<string>();
  let filesExported = 0;
  let companionArchivesExported = 0;

  withDb((db) => {
    const docs = db
      .prepare(
        `SELECT id, doc_date, category, filename, source_path
         FROM documents
         ORDER BY COALESCE(doc_date, '0000') DESC, id ASC`
      )
      .all() as Array<{
        id: number;
        doc_date: string | null;
        category: string;
        filename: string;
        source_path: string;
      }>;

    const getBlob = hasTable(db, "document_blobs")
      ? db.prepare("SELECT content FROM document_blobs WHERE document_id = ?")
      : null;
    const getCompanion = hasTable(db, "document_companion_blobs")
      ? db.prepare("SELECT filename, content FROM document_companion_blobs WHERE document_id = ?")
      : null;

    const uniqueEntry = (preferred: string): string => {
      if (!used.has(preferred.toLowerCase())) {
        used.add(preferred.toLowerCase());
        return preferred;
      }
      const dir = path.posix.dirname(preferred);
      const base = path.posix.basename(preferred);
      const ext = path.posix.extname(base);
      const stem = ext ? base.slice(0, -ext.length) : base;
      for (let i = 2; i < 10_000; i++) {
        const candidate = `${dir}/${stem} (${i})${ext}`;
        if (!used.has(candidate.toLowerCase())) {
          used.add(candidate.toLowerCase());
          return candidate;
        }
      }
      return `${dir}/${stem}-${Date.now()}${ext}`;
    };

    for (const doc of docs) {
      const yearFolder = doc.doc_date && /^\d{4}/.test(doc.doc_date) ? doc.doc_date.slice(0, 4) : "Undated";
      const catFolder = sanitizeSegment(doc.category || "other");
      const safeName = sanitizeSegment(doc.filename);

      let buf: Buffer | null = null;
      if (getBlob) {
        const row = getBlob.get(doc.id) as { content: Buffer } | undefined;
        if (row?.content) {
          buf = Buffer.isBuffer(row.content) ? row.content : Buffer.from(row.content);
        }
      }
      if (!buf && doc.source_path && fs.existsSync(doc.source_path)) {
        buf = fs.readFileSync(doc.source_path);
      }

      if (buf) {
        zip.addFile(uniqueEntry(`${yearFolder}/${catFolder}/${safeName}`), buf);
        filesExported += 1;
      }

      if (getCompanion) {
        const comp = getCompanion.get(doc.id) as { filename: string; content: Buffer } | undefined;
        if (comp?.content) {
          const cBuf = Buffer.isBuffer(comp.content) ? comp.content : Buffer.from(comp.content);
          zip.addFile(
            uniqueEntry(`${yearFolder}/imaging/${sanitizeSegment(comp.filename)}`),
            cBuf
          );
          companionArchivesExported += 1;
        }
      }
    }
  });

  fs.mkdirSync(path.dirname(targetZipPath), { recursive: true });
  zip.writeZip(targetZipPath);
  const zipSizeBytes = fs.statSync(targetZipPath).size;
  return { filesExported, companionArchivesExported, zipSizeBytes };
}
