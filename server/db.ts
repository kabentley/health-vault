import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";

let currentDbPath =
  process.env.HEALTH_VAULT_DB ||
  path.join(os.homedir(), "Dropbox", "Medical", "HealthVault", "health.db");

export function getDbPath(): string {
  return currentDbPath;
}

export function setDbPath(nextPath: string): void {
  currentDbPath = path.resolve(nextPath);
}

export function withDb<T>(fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(currentDbPath, { readOnly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

export function withWriteDb<T>(fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(currentDbPath);
  try {
    db.exec(
      "PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;"
    );
    return fn(db);
  } finally {
    db.close();
  }
}
