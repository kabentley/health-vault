import Database from "better-sqlite3-multiple-ciphers";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type SqlDbLike = Database.Database;

export interface LockInfo {
  hostname: string;
  pid: number;
  openedAt: string;
}

export class InvalidPassphraseError extends Error {
  constructor(message = "Incorrect passphrase or corrupted encrypted database.") {
    super(message);
    this.name = "InvalidPassphraseError";
  }
}

export class VaultLockedByOtherProcessError extends Error {
  public readonly lockInfo: LockInfo;
  constructor(lockInfo: LockInfo) {
    super(
      `Vault appears to be open on ${lockInfo.hostname} (PID ${lockInfo.pid}) since ${lockInfo.openedAt}.`
    );
    this.name = "VaultLockedByOtherProcessError";
    this.lockInfo = lockInfo;
  }
}

export class VaultLockedError extends Error {
  public readonly statusCode = 423;
  public readonly locked = true;
  constructor(message = "Vault is locked. Unlock the vault to access health records.") {
    super(message);
    this.name = "VaultLockedError";
  }
}

const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "ascii");

export const DEFAULT_LEGACY_DB_PATH =
  process.env.HEALTH_VAULT_DB ||
  path.join(os.homedir(), "Dropbox", "Medical", "HealthVault", "health.db");

export const DEFAULT_ENCRYPTED_VAULT_PATH = path.join(
  path.dirname(DEFAULT_LEGACY_DB_PATH),
  "health-vault.db"
);

export const HEALTH_VAULT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS vault_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sha256 TEXT NOT NULL UNIQUE,
  source_path TEXT NOT NULL,
  source_origin TEXT NOT NULL,
  filename TEXT NOT NULL,
  file_ext TEXT NOT NULL,
  file_size INTEGER NOT NULL,
  file_mtime TEXT,
  person TEXT NOT NULL DEFAULT 'Patient',
  category TEXT NOT NULL,
  doc_type TEXT NOT NULL,
  doc_date TEXT,
  date_source TEXT,
  provider TEXT,
  facility TEXT,
  title TEXT,
  page_count INTEGER NOT NULL DEFAULT 0,
  ocr_char_count INTEGER NOT NULL DEFAULT 0,
  needs_vision_ocr INTEGER NOT NULL DEFAULT 0,
  extracted_text TEXT,
  summary TEXT,
  extraction_status TEXT NOT NULL DEFAULT 'indexed',
  ingested_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_documents_category_date ON documents(category, doc_date);
CREATE INDEX IF NOT EXISTS idx_documents_doc_type ON documents(doc_type);
CREATE INDEX IF NOT EXISTS idx_documents_needs_ocr ON documents(needs_vision_ocr);

CREATE TABLE IF NOT EXISTS document_blobs (
  document_id INTEGER PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
  content BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS document_companion_blobs (
  document_id INTEGER PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
  format TEXT NOT NULL,
  filename TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  content BLOB NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS documents_fts USING fts5(
  title,
  filename,
  provider,
  facility,
  doc_type,
  summary,
  extracted_text,
  content='documents',
  content_rowid='id'
);

CREATE TRIGGER IF NOT EXISTS documents_ai AFTER INSERT ON documents BEGIN
  INSERT INTO documents_fts(rowid, title, filename, provider, facility, doc_type, summary, extracted_text)
  VALUES (new.id, new.title, new.filename, new.provider, new.facility, new.doc_type, new.summary, new.extracted_text);
END;

CREATE TRIGGER IF NOT EXISTS documents_ad AFTER DELETE ON documents BEGIN
  INSERT INTO documents_fts(documents_fts, rowid, title, filename, provider, facility, doc_type, summary, extracted_text)
  VALUES ('delete', old.id, old.title, old.filename, old.provider, old.facility, old.doc_type, old.summary, old.extracted_text);
END;

CREATE TRIGGER IF NOT EXISTS documents_au AFTER UPDATE ON documents BEGIN
  INSERT INTO documents_fts(documents_fts, rowid, title, filename, provider, facility, doc_type, summary, extracted_text)
  VALUES ('delete', old.id, old.title, old.filename, old.provider, old.facility, old.doc_type, old.summary, old.extracted_text);
  INSERT INTO documents_fts(rowid, title, filename, provider, facility, doc_type, summary, extracted_text)
  VALUES (new.id, new.title, new.filename, new.provider, new.facility, new.doc_type, new.summary, new.extracted_text);
END;

CREATE TABLE IF NOT EXISTS lab_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  person TEXT NOT NULL DEFAULT 'Patient',
  test_date TEXT,
  canonical_name TEXT NOT NULL,
  raw_name TEXT NOT NULL,
  value_num REAL,
  value_text TEXT,
  unit TEXT,
  ref_low REAL,
  ref_high REAL,
  ref_text TEXT,
  flag TEXT,
  loinc_code TEXT,
  source_system TEXT NOT NULL,
  document_id INTEGER REFERENCES documents(id) ON DELETE SET NULL,
  page_num INTEGER,
  notes TEXT,
  dedup_key TEXT NOT NULL UNIQUE
);

CREATE INDEX IF NOT EXISTS idx_lab_results_canonical_date ON lab_results(canonical_name, test_date);
CREATE INDEX IF NOT EXISTS idx_lab_results_test_date ON lab_results(test_date);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  person TEXT NOT NULL DEFAULT 'Patient',
  event_date TEXT,
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  provider TEXT,
  facility TEXT,
  findings TEXT,
  document_id INTEGER REFERENCES documents(id) ON DELETE SET NULL,
  dedup_key TEXT NOT NULL UNIQUE
);

CREATE INDEX IF NOT EXISTS idx_events_date ON events(event_date);

CREATE TABLE IF NOT EXISTS medications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  person TEXT NOT NULL DEFAULT 'Patient',
  name TEXT NOT NULL,
  dosage TEXT,
  status TEXT,
  start_date TEXT,
  end_date TEXT,
  prescriber TEXT,
  source_system TEXT NOT NULL,
  document_id INTEGER REFERENCES documents(id) ON DELETE SET NULL,
  dedup_key TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS immunizations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  person TEXT NOT NULL DEFAULT 'Patient',
  vaccine_name TEXT NOT NULL,
  admin_date TEXT,
  source_system TEXT NOT NULL,
  document_id INTEGER REFERENCES documents(id) ON DELETE SET NULL,
  dedup_key TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS workouts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  person TEXT NOT NULL DEFAULT 'Patient',
  workout_date TEXT NOT NULL,
  activity_type TEXT NOT NULL,
  duration_min REAL,
  distance_miles REAL,
  calories REAL,
  avg_hr REAL,
  source_system TEXT NOT NULL,
  source_file TEXT,
  dedup_key TEXT NOT NULL UNIQUE
);

CREATE INDEX IF NOT EXISTS idx_workouts_date ON workouts(workout_date);

CREATE TABLE IF NOT EXISTS apple_health_daily (
  metric TEXT NOT NULL,
  day TEXT NOT NULL,
  unit TEXT,
  sample_count INTEGER NOT NULL,
  val_min REAL,
  val_avg REAL,
  val_max REAL,
  val_sum REAL,
  PRIMARY KEY (metric, day)
);

CREATE TABLE IF NOT EXISTS apple_health_raw (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  record_type TEXT NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT,
  value_num REAL,
  value_text TEXT,
  unit TEXT,
  source_name TEXT,
  dedup_key TEXT NOT NULL UNIQUE
);

CREATE INDEX IF NOT EXISTS idx_apple_raw_type_start ON apple_health_raw(record_type, start_date);

CREATE TABLE IF NOT EXISTS ingest_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_at TEXT NOT NULL,
  source TEXT NOT NULL,
  files_scanned INTEGER NOT NULL DEFAULT 0,
  files_added INTEGER NOT NULL DEFAULT 0,
  rows_added INTEGER NOT NULL DEFAULT 0,
  notes TEXT
);

CREATE TABLE IF NOT EXISTS ai_chat_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES ai_chat_sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  model TEXT,
  pii_redaction_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ai_chat_messages_session ON ai_chat_messages(session_id, id);
`;

export function escapeSqlString(val: string): string {
  return val.replace(/'/g, "''");
}

export function getLockFilePath(dbPath: string): string {
  return `${dbPath}.lock`;
}

export function readLockFile(dbPath: string): LockInfo | null {
  const lockPath = getLockFilePath(dbPath);
  try {
    if (!fs.existsSync(lockPath)) return null;
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<LockInfo>;
    if (
      typeof parsed.hostname === "string" &&
      typeof parsed.pid === "number" &&
      typeof parsed.openedAt === "string"
    ) {
      return {
        hostname: parsed.hostname,
        pid: parsed.pid,
        openedAt: parsed.openedAt,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function isPlaintextSqliteFile(filePath: string): boolean {
  let fd: number | null = null;
  try {
    if (!fs.existsSync(filePath)) return false;
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size < 16) return false;
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, buf, 0, 16, 0);
    return bytesRead === 16 && buf.equals(SQLITE_MAGIC);
  } catch {
    return false;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

let currentDbPath = DEFAULT_LEGACY_DB_PATH;
let activeDb: Database.Database | null = null;
let activeEncrypted = false;
let activeLockPath: string | null = null;
let dropboxWarning: string | null = null;
const closeListeners = new Set<() => void>();

export function onVaultClose(listener: () => void): () => void {
  closeListeners.add(listener);
  return () => {
    closeListeners.delete(listener);
  };
}

function acquireLock(dbPath: string): void {
  const lockInfo: LockInfo = {
    hostname: os.hostname(),
    pid: process.pid,
    openedAt: new Date().toISOString(),
  };
  const lockPath = getLockFilePath(dbPath);
  fs.writeFileSync(lockPath, JSON.stringify(lockInfo, null, 2), "utf8");
  activeLockPath = lockPath;
}

function releaseLock(): void {
  if (!activeLockPath) return;
  try {
    if (fs.existsSync(activeLockPath)) {
      fs.unlinkSync(activeLockPath);
    }
  } catch {
    // ignore cleanup failures
  } finally {
    activeLockPath = null;
  }
}

export function getDbPath(): string {
  return currentDbPath;
}

export function setDbPath(nextPath: string): void {
  const resolved = path.resolve(nextPath);
  if (activeDb && resolved !== currentDbPath) {
    closeVault();
  }
  currentDbPath = resolved;
}

export function isVaultOpen(): boolean {
  return activeDb !== null;
}

export function isVaultEncrypted(): boolean {
  return activeDb !== null && activeEncrypted;
}

export function getDropboxWarning(): string | null {
  return dropboxWarning;
}

export function closeVault(): void {
  if (activeDb) {
    try {
      activeDb.close();
    } catch {
      // ignore close errors
    }
    activeDb = null;
  }
  activeEncrypted = false;
  dropboxWarning = null;
  releaseLock();
  for (const listener of Array.from(closeListeners)) {
    try {
      listener();
    } catch {
      // ignore listener errors
    }
  }
}

export function applySqlCipherPragmas(db: Database.Database, passphrase: string): void {
  db.pragma("cipher = 'sqlcipher'");
  db.pragma("legacy = 4");
  db.pragma(`key = '${escapeSqlString(passphrase)}'`);
}

function ensureAuxiliaryTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS vault_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS document_blobs (
      document_id INTEGER PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
      content BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS document_companion_blobs (
      document_id INTEGER PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
      format TEXT NOT NULL,
      filename TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      content BLOB NOT NULL
    );
  `);
}

export function createEncryptedVault(dbPath: string, passphrase: string): void {
  if (!passphrase || passphrase.length < 4) {
    throw new Error("Passphrase must be at least 4 characters.");
  }
  const resolved = path.resolve(dbPath);
  if (fs.existsSync(resolved) && fs.statSync(resolved).size > 0) {
    throw new Error("A vault file already exists at this path. Choose Open Vault instead.");
  }
  closeVault();
  fs.mkdirSync(path.dirname(resolved), { recursive: true });

  const db = new Database(resolved);
  try {
    applySqlCipherPragmas(db, passphrase);
    db.pragma("journal_mode = DELETE");
    db.pragma("synchronous = FULL");
    db.pragma("foreign_keys = ON");
    db.pragma("temp_store = MEMORY");
    db.exec(HEALTH_VAULT_SCHEMA_SQL);

    const now = new Date().toISOString();
    const setMeta = db.prepare(
      "INSERT INTO vault_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    );
    setMeta.run("schema_version", "1");
    setMeta.run("encryption", "sqlcipher4");
    setMeta.run("created_at", now);

    currentDbPath = resolved;
    activeDb = db;
    activeEncrypted = true;
    dropboxWarning = null;
    acquireLock(resolved);
  } catch (err) {
    try {
      db.close();
    } catch {
      // ignore
    }
    throw err;
  }
}

export function openEncryptedVault(
  dbPath: string,
  passphrase: string,
  options: { forceUnlock?: boolean } = {}
): void {
  const resolved = path.resolve(dbPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Vault file not found: ${resolved}`);
  }
  if (isPlaintextSqliteFile(resolved)) {
    throw new Error(
      "This file is an unencrypted SQLite database. Use the Migrate tab to encrypt it."
    );
  }

  const existingLock = readLockFile(resolved);
  let nextWarning: string | null = null;
  if (existingLock && !options.forceUnlock) {
    throw new VaultLockedByOtherProcessError(existingLock);
  }
  if (existingLock && options.forceUnlock) {
    nextWarning = `Took over lock previously held by ${existingLock.hostname} (PID ${existingLock.pid}) at ${existingLock.openedAt}.`;
  }

  const db = new Database(resolved, { fileMustExist: true });
  try {
    applySqlCipherPragmas(db, passphrase);
    try {
      db.prepare("SELECT count(*) AS cnt FROM sqlite_master").get();
    } catch {
      throw new InvalidPassphraseError();
    }

    db.pragma("journal_mode = DELETE");
    db.pragma("synchronous = FULL");
    db.pragma("foreign_keys = ON");
    db.pragma("temp_store = MEMORY");
    ensureAuxiliaryTables(db);

    closeVault();
    currentDbPath = resolved;
    activeDb = db;
    activeEncrypted = true;
    dropboxWarning = nextWarning;
    acquireLock(resolved);
  } catch (err) {
    try {
      db.close();
    } catch {
      // ignore
    }
    throw err;
  }
}

export function openPlaintextVault(dbPath: string): void {
  const resolved = path.resolve(dbPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Database file not found: ${resolved}`);
  }
  if (!isPlaintextSqliteFile(resolved)) {
    throw new Error("This file is encrypted. Enter your passphrase to unlock it.");
  }

  const db = new Database(resolved, { fileMustExist: true });
  try {
    db.pragma("journal_mode = DELETE");
    db.pragma("synchronous = FULL");
    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 5000");

    closeVault();
    currentDbPath = resolved;
    activeDb = db;
    activeEncrypted = false;
    dropboxWarning = null;
  } catch (err) {
    try {
      db.close();
    } catch {
      // ignore
    }
    throw err;
  }
}

export function verifyCurrentPassphrase(passphrase: string): boolean {
  if (!activeDb || !activeEncrypted) return false;
  const check = new Database(currentDbPath, { readonly: true, fileMustExist: true });
  try {
    applySqlCipherPragmas(check, passphrase);
    check.prepare("SELECT count(*) AS cnt FROM sqlite_master").get();
    return true;
  } catch {
    return false;
  } finally {
    check.close();
  }
}

export function rekeyVault(newPassphrase: string): void {
  if (!activeDb || !activeEncrypted) {
    throw new Error("Cannot change passphrase on an unencrypted or locked vault.");
  }
  if (!newPassphrase || newPassphrase.length < 4) {
    throw new Error("New passphrase must be at least 4 characters.");
  }
  activeDb.pragma(`rekey = '${escapeSqlString(newPassphrase)}'`);
  activeDb.exec("VACUUM;");
  activeDb.pragma("synchronous = FULL");
  activeDb
    .prepare(
      "INSERT INTO vault_meta (key, value) VALUES ('rekeyed_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    )
    .run(new Date().toISOString());
}

export function compactVault(): { sizeBeforeBytes: number; sizeAfterBytes: number } {
  if (!activeDb) {
    throw new VaultLockedError();
  }
  const sizeBeforeBytes = fs.existsSync(currentDbPath) ? fs.statSync(currentDbPath).size : 0;
  activeDb.exec("VACUUM;");
  activeDb.pragma("synchronous = FULL");
  if (activeEncrypted) {
    activeDb
      .prepare(
        "INSERT INTO vault_meta (key, value) VALUES ('last_vacuum_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
      )
      .run(new Date().toISOString());
  }
  const sizeAfterBytes = fs.existsSync(currentDbPath) ? fs.statSync(currentDbPath).size : 0;
  return { sizeBeforeBytes, sizeAfterBytes };
}

export async function backupActiveVault(destPath: string): Promise<number> {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  if (activeDb) {
    // In DELETE journal mode with synchronous=FULL, copying the flushed file
    // preserves the exact SQLCipher 4 encryption (unlike SQLite's online backup API).
    activeDb.pragma("synchronous = FULL");
  }
  if (!fs.existsSync(currentDbPath)) {
    throw new Error(`Database file not found at ${currentDbPath}`);
  }
  fs.copyFileSync(currentDbPath, destPath);
  return fs.statSync(destPath).size;
}

export function withDb<T>(fn: (db: SqlDbLike) => T): T {
  if (activeDb) {
    return fn(activeDb);
  }
  if (!fs.existsSync(currentDbPath)) {
    throw new Error(`Database file not found at ${currentDbPath}`);
  }
  if (!isPlaintextSqliteFile(currentDbPath)) {
    throw new VaultLockedError();
  }
  const db = new Database(currentDbPath, { readonly: true, fileMustExist: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

export function withWriteDb<T>(fn: (db: SqlDbLike) => T): T {
  if (activeDb) {
    return fn(activeDb);
  }
  if (!fs.existsSync(currentDbPath)) {
    throw new Error(`Database file not found at ${currentDbPath}`);
  }
  if (!isPlaintextSqliteFile(currentDbPath)) {
    throw new VaultLockedError();
  }
  const db = new Database(currentDbPath, { fileMustExist: true });
  try {
    db.exec(
      "PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;"
    );
    return fn(db);
  } finally {
    db.close();
  }
}
