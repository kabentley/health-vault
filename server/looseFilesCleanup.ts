import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "./aiSettings.js";
import { findCompanionImagingDir } from "./archiveExtractor.js";
import { getDbPath, isPlaintextSqliteFile, isVaultEncrypted, withDb } from "./db.js";
import { verifyVaultIntegrity } from "./vaultExport.js";

export interface VerifiedLooseDoc {
  docId: number;
  title: string;
  filename: string;
  path: string;
  sizeBytes: number;
  sha256: string;
}

export interface VerifiedImagingFolder {
  docId: number;
  title: string;
  path: string;
  fileCount: number;
  sizeBytes: number;
}

export interface LegacySidecarItem {
  label: string;
  kind: "file" | "folder";
  path: string;
  sizeBytes: number;
}

export interface SkippedUnverifiedItem {
  docId: number;
  filename: string;
  path: string;
  reason: string;
}

export interface LooseFilesAudit {
  readyForCleanup: boolean;
  isEncrypted: boolean;
  hasEncryptedBackup: boolean;
  encryptedBackupCount: number;
  integrityOk: boolean;
  verifiedDocs: VerifiedLooseDoc[];
  verifiedImagingFolders: VerifiedImagingFolder[];
  legacySidecars: LegacySidecarItem[];
  skippedUnverified: SkippedUnverifiedItem[];
  totalReclaimableBytes: number;
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function getDirStats(dirPath: string): { fileCount: number; sizeBytes: number } {
  let fileCount = 0;
  let sizeBytes = 0;
  if (!fs.existsSync(dirPath)) return { fileCount: 0, sizeBytes: 0 };
  for (const ent of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, ent.name);
    try {
      if (ent.isDirectory()) {
        const sub = getDirStats(full);
        fileCount += sub.fileCount;
        sizeBytes += sub.sizeBytes;
      } else if (ent.isFile()) {
        fileCount += 1;
        sizeBytes += fs.statSync(full).size;
      }
    } catch {
      // ignore unreadable entries
    }
  }
  return { fileCount, sizeBytes };
}

function countEncryptedBackupsInDir(dir: string | null | undefined): number {
  if (!dir || !fs.existsSync(dir)) return 0;
  let count = 0;
  try {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.toLowerCase().endsWith(".db")) continue;
      const full = path.join(dir, ent.name);
      if (!isPlaintextSqliteFile(full)) count += 1;
    }
  } catch {
    return 0;
  }
  return count;
}

function hasTable(db: Parameters<Parameters<typeof withDb>[0]>[0], name: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as { name?: string } | undefined;
  return Boolean(row?.name);
}

/**
 * Audits loose unencrypted files on disk against the active encrypted SQLCipher vault.
 * Only files whose on-disk SHA-256 exactly matches a verified blob inside the vault
 * (plus known plaintext legacy sidecars) are marked eligible for Recycle Bin cleanup.
 */
export function auditLooseFiles(secondaryBackupDir?: string | null): LooseFilesAudit {
  const dbPath = path.resolve(getDbPath());
  const vaultDir = path.dirname(dbPath);
  const backupsDir = path.join(vaultDir, "backups");
  const isEncrypted = isVaultEncrypted();

  const encryptedBackupCount =
    countEncryptedBackupsInDir(backupsDir) + countEncryptedBackupsInDir(secondaryBackupDir);
  const hasEncryptedBackup = encryptedBackupCount > 0;
  const integrity = isEncrypted
    ? verifyVaultIntegrity()
    : { ok: false, integrityCheck: "unencrypted", missingBlobs: [], hashMismatches: [], companionMismatches: [] };

  const verifiedDocs: VerifiedLooseDoc[] = [];
  const verifiedImagingFolders: VerifiedImagingFolder[] = [];
  const legacySidecars: LegacySidecarItem[] = [];
  const skippedUnverified: SkippedUnverifiedItem[] = [];

  if (isEncrypted) {
    const compFolderPaths = new Set<string>();

    withDb((db) => {
      const hasBlobs = hasTable(db, "document_blobs");
      const hasComp = hasTable(db, "document_companion_blobs");
      const docs = db
        .prepare("SELECT id, title, filename, file_ext, sha256, source_path FROM documents ORDER BY id ASC")
        .all() as Array<{
        id: number;
        title: string | null;
        filename: string;
        file_ext: string;
        sha256: string;
        source_path: string;
      }>;

      const getBlob = hasBlobs
        ? db.prepare("SELECT content FROM document_blobs WHERE document_id = ?")
        : null;
      const getComp = hasComp
        ? db.prepare("SELECT sha256, content FROM document_companion_blobs WHERE document_id = ?")
        : null;

      // 1. Identify verified companion imaging folders first so we don't double-list sibling docs
      for (const doc of docs) {
        const ext = (doc.file_ext || path.extname(doc.source_path || "")).toLowerCase();
        if (ext === ".7z" || !doc.source_path || !fs.existsSync(doc.source_path)) continue;
        const companionDir = findCompanionImagingDir(doc.source_path);
        if (!companionDir) continue;
        if (compFolderPaths.has(companionDir.toLowerCase())) continue;

        const docBlobRow = getBlob?.get(doc.id) as { content: Buffer } | undefined;
        const compRow = getComp?.get(doc.id) as { sha256: string; content: Buffer } | undefined;
        if (!docBlobRow?.content || !compRow?.content) {
          skippedUnverified.push({
            docId: doc.id,
            filename: doc.filename,
            path: companionDir,
            reason: "Companion imaging folder or sibling report is missing an encrypted BLOB in the vault.",
          });
          continue;
        }
        const compBuf = Buffer.isBuffer(compRow.content) ? compRow.content : Buffer.from(compRow.content);
        const compSha = sha256Hex(compBuf);
        if (compRow.sha256 && compSha.toLowerCase() !== compRow.sha256.toLowerCase()) {
          skippedUnverified.push({
            docId: doc.id,
            filename: doc.filename,
            path: companionDir,
            reason: "Companion imaging BLOB SHA-256 mismatch inside vault.",
          });
          continue;
        }
        const stats = getDirStats(companionDir);
        compFolderPaths.add(companionDir.toLowerCase());
        verifiedImagingFolders.push({
          docId: doc.id,
          title: doc.title || path.basename(companionDir),
          path: companionDir,
          fileCount: stats.fileCount,
          sizeBytes: stats.sizeBytes,
        });
      }

      // 2. Identify verified loose document files
      for (const doc of docs) {
        if (!doc.source_path || !fs.existsSync(doc.source_path)) continue;
        const resolvedSource = path.resolve(doc.source_path);
        const underCompFolder = Array.from(compFolderPaths).some(
          (dir) => resolvedSource.toLowerCase().startsWith(dir + path.sep)
        );
        if (underCompFolder) continue;

        const blobRow = getBlob?.get(doc.id) as { content: Buffer } | undefined;
        if (!blobRow?.content) {
          skippedUnverified.push({
            docId: doc.id,
            filename: doc.filename,
            path: resolvedSource,
            reason: "Missing encrypted BLOB in vault.",
          });
          continue;
        }
        const blobBuf = Buffer.isBuffer(blobRow.content) ? blobRow.content : Buffer.from(blobRow.content);
        const blobSha = sha256Hex(blobBuf);
        const diskBuf = fs.readFileSync(resolvedSource);
        const diskSha = sha256Hex(diskBuf);

        if (diskSha !== blobSha) {
          skippedUnverified.push({
            docId: doc.id,
            filename: doc.filename,
            path: resolvedSource,
            reason: "File on disk differs from encrypted vault BLOB (SHA-256 mismatch).",
          });
          continue;
        }

        verifiedDocs.push({
          docId: doc.id,
          title: doc.title || doc.filename,
          filename: doc.filename,
          path: resolvedSource,
          sizeBytes: diskBuf.length,
          sha256: diskSha,
        });
      }
    });

    // 3. Identify legacy plaintext sidecars (NEVER encrypted vault or encrypted backups!)
    const legacyDbPath = path.join(vaultDir, "health.db");
    if (
      path.resolve(legacyDbPath).toLowerCase() !== dbPath.toLowerCase() &&
      fs.existsSync(legacyDbPath) &&
      isPlaintextSqliteFile(legacyDbPath)
    ) {
      legacySidecars.push({
        label: "Legacy plaintext health.db",
        kind: "file",
        path: legacyDbPath,
        sizeBytes: fs.statSync(legacyDbPath).size,
      });
    }

    if (fs.existsSync(backupsDir)) {
      for (const ent of fs.readdirSync(backupsDir, { withFileTypes: true })) {
        if (!ent.isFile() || !ent.name.toLowerCase().endsWith(".db")) continue;
        const full = path.join(backupsDir, ent.name);
        if (isPlaintextSqliteFile(full)) {
          legacySidecars.push({
            label: `Plaintext backup: ${ent.name}`,
            kind: "file",
            path: full,
            sizeBytes: fs.statSync(full).size,
          });
        }
      }
    }

    for (const [label, dirPath] of [
      ["Plaintext extractions/ folder", path.join(vaultDir, "extractions")],
      ["Plaintext markdown/ folder", path.join(vaultDir, "markdown")],
      ["Legacy inbox/ folder", path.join(vaultDir, "inbox")],
      ["Legacy persistent archive-cache/", path.join(getDataDir(), "archive-cache")],
    ] as Array<[string, string]>) {
      if (fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory()) {
        const stats = getDirStats(dirPath);
        if (stats.fileCount > 0 || stats.sizeBytes > 0) {
          legacySidecars.push({
            label,
            kind: "folder",
            path: dirPath,
            sizeBytes: stats.sizeBytes,
          });
        }
      }
    }
  }

  const totalReclaimableBytes =
    verifiedDocs.reduce((s, d) => s + d.sizeBytes, 0) +
    verifiedImagingFolders.reduce((s, f) => s + f.sizeBytes, 0) +
    legacySidecars.reduce((s, l) => s + l.sizeBytes, 0);

  return {
    readyForCleanup: isEncrypted && hasEncryptedBackup && integrity.ok,
    isEncrypted,
    hasEncryptedBackup,
    encryptedBackupCount,
    integrityOk: integrity.ok,
    verifiedDocs,
    verifiedImagingFolders,
    legacySidecars,
    skippedUnverified,
    totalReclaimableBytes,
  };
}

export function getAllowedCleanupPaths(secondaryBackupDir?: string | null): Set<string> {
  const audit = auditLooseFiles(secondaryBackupDir);
  if (!audit.readyForCleanup) {
    throw new Error(
      "Cleanup blocked: vault must be encrypted, pass SHA-256 integrity check, and have at least one encrypted backup first."
    );
  }
  const allowed = new Set<string>();
  for (const d of audit.verifiedDocs) allowed.add(path.resolve(d.path).toLowerCase());
  for (const f of audit.verifiedImagingFolders) allowed.add(path.resolve(f.path).toLowerCase());
  for (const l of audit.legacySidecars) allowed.add(path.resolve(l.path).toLowerCase());
  return allowed;
}
