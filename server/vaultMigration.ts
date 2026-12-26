import Database from "better-sqlite3-multiple-ciphers";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import sevenBin from "7zip-bin";
import { findCompanionImagingDir, scanImagingDirectory } from "./archiveExtractor.js";
import {
  applySqlCipherPragmas,
  closeVault,
  HEALTH_VAULT_SCHEMA_SQL,
  isPlaintextSqliteFile,
  openEncryptedVault,
} from "./db.js";
import { verifyVaultIntegrity } from "./vaultExport.js";

const execFileAsync = promisify(execFile);

export interface MigrationOptions {
  sourceDbPath: string;
  targetDbPath: string;
  passphrase: string;
}

export interface MigrationResult {
  ok: boolean;
  sourceDbPath: string;
  targetDbPath: string;
  sizeBytes: number;
  totalDocs: number;
  blobsStored: number;
  companionBlobsStored: number;
  blobsVerified: number;
  missingSourceFiles: Array<{ id: number; filename: string; sourcePath: string }>;
  hashMismatches: Array<{ id: number; filename: string; expected: string; actual: string }>;
  rowsCopied: Record<string, number>;
}

const TABLES_TO_COPY = [
  "documents",
  "lab_results",
  "events",
  "medications",
  "immunizations",
  "workouts",
  "apple_health_daily",
  "apple_health_raw",
  "ingest_runs",
  "ai_chat_sessions",
  "ai_chat_messages",
];

function sha256Hex(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function tableExists(db: Database.Database, name: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as { name?: string } | undefined;
  return Boolean(row?.name);
}

function getColumnNames(db: Database.Database, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.map((r) => r.name);
}

async function packCompanionFolderTo7z(
  companionDir: string,
  docId: number,
  docFilename: string
): Promise<{ filename: string; sha256: string; content: Buffer } | null> {
  const manifest = scanImagingDirectory(companionDir, {
    docId,
    filename: docFilename,
    sha256: null,
    sourceKind: "folder",
  });
  const clinicalRelPaths = manifest.items.map((it) => it.relPath);
  if (clinicalRelPaths.length === 0) return null;

  // Include DICOMDIR if present
  const dicomDirPath = path.join(companionDir, "DICOMDIR");
  if (fs.existsSync(dicomDirPath)) {
    clinicalRelPaths.push("DICOMDIR");
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hv-pack-"));
  const listFile = path.join(tmpRoot, "files.txt");
  const safeBase = path
    .basename(companionDir)
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .trim() || `imaging-doc-${docId}`;
  const outName = `${safeBase}.7z`;
  const outArchive = path.join(tmpRoot, outName);

  try {
    fs.writeFileSync(listFile, clinicalRelPaths.join("\n"), "utf8");
    await execFileAsync(sevenBin.path7za, ["a", "-t7z", "-mx=1", "-y", outArchive, `@${listFile}`], {
      cwd: companionDir,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
    const content = fs.readFileSync(outArchive);
    return {
      filename: outName,
      sha256: sha256Hex(content),
      content,
    };
  } finally {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup failure
    }
  }
}

/**
 * Copies a plaintext HealthVault SQLite database + all loose documents + companion imaging
 * study folders into a new AES-256 SQLCipher 4 encrypted vault, verifies SHA-256 checksums,
 * and opens the encrypted vault. Never modifies or deletes source files.
 */
export async function migratePlaintextToEncrypted(
  options: MigrationOptions
): Promise<MigrationResult> {
  const sourcePath = path.resolve(options.sourceDbPath);
  const targetPath = path.resolve(options.targetDbPath);
  const passphrase = options.passphrase;

  if (!passphrase || passphrase.length < 4) {
    throw new Error("Passphrase must be at least 4 characters.");
  }
  if (!fs.existsSync(sourcePath)) {
    throw new Error(`Source plaintext database not found: ${sourcePath}`);
  }
  if (!isPlaintextSqliteFile(sourcePath)) {
    throw new Error("Source database is not a plaintext SQLite file.");
  }
  if (fs.existsSync(targetPath) && fs.statSync(targetPath).size > 0) {
    throw new Error(`Target vault already exists at ${targetPath}. Choose a new filename.`);
  }

  closeVault();
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });

  const src = new Database(sourcePath, { readonly: true, fileMustExist: true });
  const dst = new Database(targetPath);

  const rowsCopied: Record<string, number> = {};
  const missingSourceFiles: MigrationResult["missingSourceFiles"] = [];
  const hashMismatches: MigrationResult["hashMismatches"] = [];
  let totalDocs = 0;
  let blobsStored = 0;
  let companionBlobsStored = 0;

  try {
    applySqlCipherPragmas(dst, passphrase);
    dst.pragma("journal_mode = DELETE");
    dst.pragma("synchronous = FULL");
    dst.pragma("foreign_keys = OFF"); // temporarily off during bulk ID-preserving copy
    dst.pragma("temp_store = MEMORY");
    dst.exec(HEALTH_VAULT_SCHEMA_SQL);

    const docs = src
      .prepare("SELECT id, sha256, filename, file_ext, source_path FROM documents ORDER BY id ASC")
      .all() as Array<{
      id: number;
      sha256: string;
      filename: string;
      file_ext: string;
      source_path: string;
    }>;
    totalDocs = docs.length;

    // Pre-pack companion imaging folders BEFORE starting the SQLite transaction
    const packedCompanions = new Map<number, { filename: string; sha256: string; content: Buffer }>();
    for (const doc of docs) {
      const ext = (doc.file_ext || path.extname(doc.source_path)).toLowerCase();
      if (ext === ".7z") continue;
      const companionDir = findCompanionImagingDir(doc.source_path);
      if (!companionDir) continue;
      const packed = await packCompanionFolderTo7z(companionDir, doc.id, doc.filename);
      if (packed) {
        packedCompanions.set(doc.id, packed);
      }
    }

    dst.exec("BEGIN IMMEDIATE;");
    try {
      for (const table of TABLES_TO_COPY) {
        if (!tableExists(src, table) || !tableExists(dst, table)) continue;
        const srcCols = getColumnNames(src, table);
        const dstColsSet = new Set(getColumnNames(dst, table));
        const commonCols = srcCols.filter((c) => dstColsSet.has(c));
        if (commonCols.length === 0) continue;

        const placeholders = commonCols.map(() => "?").join(", ");
        const insertStmt = dst.prepare(
          `INSERT INTO ${table} (${commonCols.join(", ")}) VALUES (${placeholders})`
        );
        const rows = src.prepare(`SELECT ${commonCols.join(", ")} FROM ${table}`).all() as Array<
          Record<string, unknown>
        >;
        for (const row of rows) {
          insertStmt.run(...commonCols.map((c) => row[c]));
        }
        rowsCopied[table] = rows.length;
      }

      const insertBlob = dst.prepare(
        "INSERT OR REPLACE INTO document_blobs (document_id, content) VALUES (?, ?)"
      );
      for (const doc of docs) {
        if (!doc.source_path || !fs.existsSync(doc.source_path)) {
          missingSourceFiles.push({
            id: doc.id,
            filename: doc.filename,
            sourcePath: doc.source_path || "",
          });
          continue;
        }
        const buf = fs.readFileSync(doc.source_path);
        const actual = sha256Hex(buf);
        if (doc.sha256 && actual.toLowerCase() !== doc.sha256.toLowerCase()) {
          hashMismatches.push({
            id: doc.id,
            filename: doc.filename,
            expected: doc.sha256,
            actual,
          });
        }
        insertBlob.run(doc.id, buf);
        blobsStored += 1;
      }

      const insertCompanion = dst.prepare(
        `INSERT OR REPLACE INTO document_companion_blobs (document_id, format, filename, sha256, content)
         VALUES (?, '7z', ?, ?, ?)`
      );
      for (const [docId, packed] of packedCompanions.entries()) {
        insertCompanion.run(docId, packed.filename, packed.sha256, packed.content);
        companionBlobsStored += 1;
      }

      const now = new Date().toISOString();
      const setMeta = dst.prepare(
        "INSERT INTO vault_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
      );
      setMeta.run("schema_version", "1");
      setMeta.run("encryption", "sqlcipher4");
      setMeta.run("created_at", now);
      setMeta.run("migrated_from", sourcePath);
      setMeta.run("migrated_at", now);

      dst.exec("COMMIT;");
    } catch (err) {
      dst.exec("ROLLBACK;");
      throw err;
    }

    dst.pragma("foreign_keys = ON");
  } catch (err) {
    try {
      src.close();
    } catch {
      // ignore
    }
    try {
      dst.close();
    } catch {
      // ignore
    }
    // Remove incomplete encrypted file so the user can retry cleanly
    try {
      if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
    } catch {
      // ignore
    }
    throw err;
  }

  src.close();
  dst.close();

  // Open the new encrypted vault and run full SHA-256 verification
  openEncryptedVault(targetPath, passphrase, { forceUnlock: true });
  const check = verifyVaultIntegrity();
  const sizeBytes = fs.statSync(targetPath).size;

  return {
    ok: check.integrityCheck === "ok" && check.companionMismatches.length === 0,
    sourceDbPath: sourcePath,
    targetDbPath: targetPath,
    sizeBytes,
    totalDocs,
    blobsStored,
    companionBlobsStored,
    blobsVerified: check.blobsVerified,
    missingSourceFiles,
    hashMismatches,
    rowsCopied,
  };
}
