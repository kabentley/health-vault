import { spawn } from "node:child_process";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import {
  analyzeDocumentWithAi,
  loadVaultExtractorConfig,
  type DocumentAiExtractOptions,
} from "./aiExtractor.js";
import {
  extractArchiveForDocument,
  getCachedArchiveManifest,
  hasCompanionImagingForDoc,
  resolveArchiveFilePath,
} from "./archiveExtractor.js";
import {
  askHealthAnalyst,
  deleteChatSession,
  getChatMessages,
  listChatSessions,
  listOllamaModels,
  listOpenAiModels,
  previewMaskedPrompt,
  testAiConnection,
  type AiAskRequest,
} from "./aiService.js";
import { getDataDir, readAiSettingsPublic, saveAiSettings, type AiSettings } from "./aiSettings.js";
import {
  closeVault,
  compactVault,
  createEncryptedVault,
  DEFAULT_ENCRYPTED_VAULT_PATH,
  DEFAULT_LEGACY_DB_PATH,
  getDbPath,
  getDropboxWarning,
  InvalidPassphraseError,
  isPlaintextSqliteFile,
  isVaultEncrypted,
  isVaultOpen,
  openEncryptedVault,
  openPlaintextVault,
  readLockFile,
  rekeyVault,
  VaultLockedByOtherProcessError,
  VaultLockedError,
  verifyCurrentPassphrase,
  withDb,
  withWriteDb,
} from "./db.js";
import { classifyHealthDocument, isGenericDocumentTitle } from "./documentClassifier.js";
import {
  buildFtsPrefixExpr,
  fuzzySearchDocuments,
  tokenizeQuery,
  type SearchableDocRow,
} from "./fuzzySearch.js";
import { importPdfBuffer, MAX_PDF_BYTES, type ImportTarget } from "./importPdf.js";
import { importFileIntoEncryptedVault } from "./importVault.js";
import {
  canRememberPassphrase,
  forgetSavedPassphrase,
  getSavedPassphrase,
  hasSavedPassphrase,
  savePassphrase,
} from "./passphraseStore.js";
import { isValidPdfJsAssetKind, readPdfJsAsset } from "./pdfjsAssets.js";
import { createEncryptedBackup, verifyVaultIntegrity } from "./vaultExport.js";
import { migratePlaintextToEncrypted } from "./vaultMigration.js";
import { auditLooseFiles } from "./looseFilesCleanup.js";

interface VaultLocalConfig {
  secondaryBackupDir?: string | null;
}

interface VaultHooks {
  onVaultOpened?: (dbPath: string, encrypted: boolean) => void;
  onVaultLocked?: () => void;
}

let vaultHooks: VaultHooks = {};

export function configureVaultHooks(hooks: VaultHooks): void {
  vaultHooks = { ...vaultHooks, ...hooks };
}

function vaultLocalConfigPath(): string {
  return path.join(getDataDir(), "vault-config.json");
}

function readVaultLocalConfig(): VaultLocalConfig {
  try {
    const file = vaultLocalConfigPath();
    if (!fs.existsSync(file)) return {};
    return JSON.parse(fs.readFileSync(file, "utf8")) as VaultLocalConfig;
  } catch {
    return {};
  }
}

export function getSecondaryBackupDir(): string | null {
  return readVaultLocalConfig().secondaryBackupDir ?? null;
}

function saveVaultLocalConfig(patch: Partial<VaultLocalConfig>): VaultLocalConfig {
  const next = { ...readVaultLocalConfig(), ...patch };
  const file = vaultLocalConfigPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(next, null, 2), "utf8");
  return next;
}

function buildLockStatus() {
  const dbPath = getDbPath();
  const open = isVaultOpen();
  const encrypted = isVaultEncrypted();
  const cfg = readVaultLocalConfig();
  return {
    locked: !open,
    encrypted,
    dbPath,
    defaultVaultPath: DEFAULT_ENCRYPTED_VAULT_PATH,
    legacyPlaintextPath: fs.existsSync(DEFAULT_LEGACY_DB_PATH) && isPlaintextSqliteFile(DEFAULT_LEGACY_DB_PATH)
      ? DEFAULT_LEGACY_DB_PATH
      : null,
    canRememberPassphrase: canRememberPassphrase(),
    hasSavedPassphrase: hasSavedPassphrase(dbPath),
    dropboxWarning: getDropboxWarning(),
    secondaryBackupDir: cfg.secondaryBackupDir ?? null,
  };
}

function errorStatusCode(err: unknown): number {
  if (err instanceof VaultLockedError) return 423;
  if (err instanceof InvalidPassphraseError) return 401;
  if (err instanceof VaultLockedByOtherProcessError) return 409;
  if (
    err &&
    typeof err === "object" &&
    "statusCode" in err &&
    typeof (err as { statusCode?: unknown }).statusCode === "number"
  ) {
    return (err as { statusCode: number }).statusCode;
  }
  return 500;
}

const VAULT_UNLOCKED_EXEMPT_PATHS = new Set([
  "/api/vault/lock-status",
  "/api/vault/check-path",
  "/api/vault/open",
  "/api/vault/open-saved",
  "/api/vault/open-plaintext",
  "/api/vault/create",
  "/api/vault/migrate",
  "/api/vault/lock",
  "/api/vault/forget-passphrase",
]);

interface SyncState {
  running: boolean;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastExitCode: number | null;
  lastOutput: string;
}

const syncState: SyncState = {
  running: false,
  lastStartedAt: null,
  lastFinishedAt: null,
  lastExitCode: null,
  lastOutput: "",
};

const CUMULATIVE_METRICS = new Set([
  "StepCount",
  "DistanceWalkingRunning",
  "DistanceCycling",
  "ActiveEnergyBurned",
  "BasalEnergyBurned",
  "FlightsClimbed",
  "AppleExerciseTime",
  "AppleStandTime",
  "TimeInDaylight",
]);

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readJsonBody(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let aborted = false;

    req.on("data", (chunk: Buffer) => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBytes) {
        aborted = true;
        chunks.length = 0;
        reject(Object.assign(new Error("Request body exceeds size limit."), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", (err) => {
      if (!aborted) reject(err);
    });
    req.on("end", () => {
      if (aborted) return;
      try {
        const raw = Buffer.concat(chunks).toString("utf-8").trim();
        if (!raw) {
          resolve({});
          return;
        }
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(Object.assign(new Error("Expected JSON object body."), { statusCode: 400 }));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(Object.assign(new Error("Invalid JSON body."), { statusCode: 400 }));
      }
    });
  });
}

function getVaultMeta(): { dbSizeBytes: number; journalMode: string | null } {
  const dbPath = getDbPath();
  let dbSizeBytes = 0;
  try {
    dbSizeBytes = fs.existsSync(dbPath) ? fs.statSync(dbPath).size : 0;
  } catch {
    dbSizeBytes = 0;
  }
  let journalMode: string | null = null;
  try {
    journalMode = withDb((db) => {
      const row = db.prepare("PRAGMA journal_mode").get() as { journal_mode?: string } | undefined;
      return row?.journal_mode ?? null;
    });
  } catch {
    journalMode = null;
  }
  return { dbSizeBytes, journalMode };
}

function listVaultBackups(): Array<{ filename: string; path: string; sizeBytes: number; createdAt: string }> {
  const backupsDir = path.join(path.dirname(getDbPath()), "backups");
  if (!fs.existsSync(backupsDir)) return [];
  const entries: Array<{ filename: string; path: string; sizeBytes: number; createdAt: string; mtimeMs: number }> = [];
  for (const dirent of fs.readdirSync(backupsDir, { withFileTypes: true })) {
    if (!dirent.isFile() || !dirent.name.toLowerCase().endsWith(".db")) continue;
    const full = path.join(backupsDir, dirent.name);
    try {
      const st = fs.statSync(full);
      entries.push({
        filename: dirent.name,
        path: full,
        sizeBytes: st.size,
        createdAt: st.mtime.toISOString(),
        mtimeMs: st.mtimeMs,
      });
    } catch {
      // ignore unreadable entry
    }
  }
  return entries
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .map(({ filename, path: p, sizeBytes, createdAt }) => ({ filename, path: p, sizeBytes, createdAt }));
}

function buildContentDisposition(filename: string): string {
  const asciiFallback =
    filename
      .normalize("NFKD")
      .replace(/[^\x20-\x7E]/g, "-")
      .replace(/["\\]/g, "_")
      .trim() || "document";
  const utf8Encoded = encodeURIComponent(filename).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `inline; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`;
}

function pdfjsAssetMime(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".wasm")) return "application/wasm";
  if (lower.endsWith(".ttf")) return "font/ttf";
  return "application/octet-stream";
}

function clampInt(raw: string | null, def: number, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function getRangeCutoff(range: string | null): string | null {
  const now = new Date();
  const daysMap: Record<string, number> = {
    "30d": 30,
    "90d": 90,
    "1y": 365,
    "3y": 365 * 3,
  };
  const d = range ? daysMap[range.toLowerCase()] : undefined;
  if (!d) return null;
  const cutoff = new Date(now.getTime() - d * 86_400_000);
  return cutoff.toISOString().slice(0, 10);
}

function mimeForExt(ext: string): string {
  switch (ext.toLowerCase()) {
    case ".pdf":
      return "application/pdf";
    case ".docx":
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    case ".txt":
    case ".md":
      return "text/plain; charset=utf-8";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    default:
      return "application/octet-stream";
  }
}

export function handleApiRequest(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
  const pathname = url.pathname;
  if (!pathname.startsWith("/api/")) return false;

  // --- Vault lock / unlock / encryption / migration endpoints ---
  if (pathname === "/api/vault/lock-status" && req.method === "GET") {
    sendJson(res, 200, buildLockStatus());
    return true;
  }

  if (pathname === "/api/vault/check-path" && req.method === "GET") {
    const targetPath = (url.searchParams.get("path") || "").trim();
    if (!targetPath) {
      sendJson(res, 400, { error: "Missing path parameter." });
      return true;
    }
    const resolved = path.resolve(targetPath);
    const exists = fs.existsSync(resolved);
    const fileSizeBytes = exists ? fs.statSync(resolved).size : 0;
    const isPlaintext = exists && fileSizeBytes > 0 ? isPlaintextSqliteFile(resolved) : false;
    sendJson(res, 200, {
      path: resolved,
      exists,
      fileSizeBytes,
      isPlaintext,
      lockInfo: exists ? readLockFile(resolved) : null,
      hasSavedPassphrase: hasSavedPassphrase(resolved),
      canRememberPassphrase: canRememberPassphrase(),
    });
    return true;
  }

  if (pathname === "/api/vault/open" && req.method === "POST") {
    void readJsonBody(req)
      .then((body) => {
        const dbPath = path.resolve(String(body.dbPath || getDbPath()).trim());
        const passphrase = String(body.passphrase || "");
        const forceUnlock = Boolean(body.forceUnlock);
        openEncryptedVault(dbPath, passphrase, { forceUnlock });
        if (body.rememberPassphrase === true && canRememberPassphrase()) {
          savePassphrase(dbPath, passphrase);
        } else if (body.rememberPassphrase === false) {
          forgetSavedPassphrase(dbPath);
        }
        vaultHooks.onVaultOpened?.(dbPath, true);
        sendJson(res, 200, buildLockStatus());
      })
      .catch((err: unknown) => {
        const lockInfo = err instanceof VaultLockedByOtherProcessError ? err.lockInfo : undefined;
        sendJson(res, errorStatusCode(err), {
          error: err instanceof Error ? err.message : String(err),
          ...(lockInfo ? { lockInfo } : {}),
        });
      });
    return true;
  }

  if (pathname === "/api/vault/open-saved" && req.method === "POST") {
    void readJsonBody(req)
      .then((body) => {
        const dbPath = path.resolve(String(body.dbPath || getDbPath()).trim());
        const saved = getSavedPassphrase(dbPath);
        if (!saved) {
          sendJson(res, 404, { error: "No saved passphrase found for this vault on this PC." });
          return;
        }
        openEncryptedVault(dbPath, saved, { forceUnlock: Boolean(body.forceUnlock) });
        vaultHooks.onVaultOpened?.(dbPath, true);
        sendJson(res, 200, buildLockStatus());
      })
      .catch((err: unknown) => {
        const lockInfo = err instanceof VaultLockedByOtherProcessError ? err.lockInfo : undefined;
        sendJson(res, errorStatusCode(err), {
          error: err instanceof Error ? err.message : String(err),
          ...(lockInfo ? { lockInfo } : {}),
        });
      });
    return true;
  }

  if (pathname === "/api/vault/open-plaintext" && req.method === "POST") {
    void readJsonBody(req)
      .then((body) => {
        const dbPath = path.resolve(String(body.dbPath || DEFAULT_LEGACY_DB_PATH).trim());
        openPlaintextVault(dbPath);
        vaultHooks.onVaultOpened?.(dbPath, false);
        sendJson(res, 200, buildLockStatus());
      })
      .catch((err: unknown) => {
        sendJson(res, errorStatusCode(err), {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    return true;
  }

  if (pathname === "/api/vault/create" && req.method === "POST") {
    void readJsonBody(req)
      .then((body) => {
        const dbPath = path.resolve(String(body.dbPath || DEFAULT_ENCRYPTED_VAULT_PATH).trim());
        const passphrase = String(body.passphrase || "");
        createEncryptedVault(dbPath, passphrase);
        if (body.rememberPassphrase === true && canRememberPassphrase()) {
          savePassphrase(dbPath, passphrase);
        }
        vaultHooks.onVaultOpened?.(dbPath, true);
        sendJson(res, 200, buildLockStatus());
      })
      .catch((err: unknown) => {
        sendJson(res, errorStatusCode(err), {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    return true;
  }

  if (pathname === "/api/vault/migrate" && req.method === "POST") {
    void readJsonBody(req)
      .then(async (body) => {
        const sourceDbPath = path.resolve(String(body.sourceDbPath || DEFAULT_LEGACY_DB_PATH).trim());
        const targetDbPath = path.resolve(
          String(body.targetDbPath || DEFAULT_ENCRYPTED_VAULT_PATH).trim()
        );
        const passphrase = String(body.passphrase || "");
        const result = await migratePlaintextToEncrypted({
          sourceDbPath,
          targetDbPath,
          passphrase,
        });
        if (body.rememberPassphrase === true && canRememberPassphrase()) {
          savePassphrase(targetDbPath, passphrase);
        }
        vaultHooks.onVaultOpened?.(targetDbPath, true);
        sendJson(res, 200, { ...result, lockStatus: buildLockStatus() });
      })
      .catch((err: unknown) => {
        sendJson(res, errorStatusCode(err), {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    return true;
  }

  if (pathname === "/api/vault/lock" && req.method === "POST") {
    closeVault();
    vaultHooks.onVaultLocked?.();
    sendJson(res, 200, { ok: true, ...buildLockStatus() });
    return true;
  }

  if (pathname === "/api/vault/forget-passphrase" && req.method === "POST") {
    void readJsonBody(req)
      .then((body) => {
        const dbPath = path.resolve(String(body.dbPath || getDbPath()).trim());
        forgetSavedPassphrase(dbPath);
        sendJson(res, 200, { ok: true, ...buildLockStatus() });
      })
      .catch((err: unknown) => {
        sendJson(res, errorStatusCode(err), {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    return true;
  }

  // Require unlocked vault for all remaining API routes (unless targeting a plaintext DB in tests)
  if (
    !VAULT_UNLOCKED_EXEMPT_PATHS.has(pathname) &&
    !pathname.startsWith("/api/pdfjs/") &&
    !isVaultOpen() &&
    !isPlaintextSqliteFile(getDbPath())
  ) {
    sendJson(res, 423, { error: "Vault is locked. Unlock the vault to continue.", locked: true });
    return true;
  }

  if (pathname === "/api/vault/rekey" && req.method === "POST") {
    void readJsonBody(req)
      .then((body) => {
        const currentPassphrase = String(body.currentPassphrase || "");
        const newPassphrase = String(body.newPassphrase || "");
        if (!verifyCurrentPassphrase(currentPassphrase)) {
          sendJson(res, 401, { error: "Current passphrase is incorrect." });
          return;
        }
        rekeyVault(newPassphrase);
        const dbPath = getDbPath();
        if (body.rememberPassphrase === true && canRememberPassphrase()) {
          savePassphrase(dbPath, newPassphrase);
        } else if (body.rememberPassphrase === false || hasSavedPassphrase(dbPath)) {
          forgetSavedPassphrase(dbPath);
        }
        sendJson(res, 200, { ok: true, ...buildLockStatus() });
      })
      .catch((err: unknown) => {
        sendJson(res, errorStatusCode(err), {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    return true;
  }

  if (pathname === "/api/vault/compact" && req.method === "POST") {
    void (async () => {
      try {
        const cfg = readVaultLocalConfig();
        const backup = await createEncryptedBackup(cfg.secondaryBackupDir);
        const resCompact = compactVault();
        sendJson(res, 200, { ok: true, backup, ...resCompact });
      } catch (err) {
        sendJson(res, errorStatusCode(err), {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })();
    return true;
  }

  if (pathname === "/api/vault/verify" && req.method === "POST") {
    try {
      sendJson(res, 200, verifyVaultIntegrity());
    } catch (err) {
      sendJson(res, errorStatusCode(err), {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return true;
  }

  if (pathname === "/api/vault/loose-files-audit" && req.method === "GET") {
    try {
      sendJson(res, 200, auditLooseFiles(readVaultLocalConfig().secondaryBackupDir));
    } catch (err) {
      sendJson(res, errorStatusCode(err), {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return true;
  }

  if (pathname === "/api/vault/backup-settings" && req.method === "PUT") {
    void readJsonBody(req)
      .then((body) => {
        const raw = body.secondaryBackupDir;
        const dir = typeof raw === "string" && raw.trim() ? raw.trim() : null;
        const updated = saveVaultLocalConfig({ secondaryBackupDir: dir });
        sendJson(res, 200, { ok: true, secondaryBackupDir: updated.secondaryBackupDir ?? null });
      })
      .catch((err: unknown) => {
        sendJson(res, errorStatusCode(err), {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    return true;
  }

  if (pathname === "/api/sync" && req.method === "POST") {
    if (syncState.running) {
      sendJson(res, 409, { error: "Sync is already running", status: syncState });
      return true;
    }
    const vaultDir = path.dirname(getDbPath());
    const syncScript = path.join(vaultDir, "sync_all.ps1");
    if (!fs.existsSync(syncScript)) {
      sendJson(res, 404, { error: `sync_all.ps1 not found at ${syncScript}` });
      return true;
    }

    syncState.running = true;
    syncState.lastStartedAt = new Date().toISOString();
    syncState.lastExitCode = null;
    syncState.lastOutput = "";

    const chunks: string[] = [];
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", syncScript],
      { cwd: vaultDir, windowsHide: true }
    );
    child.stdout.on("data", (d: Buffer) => {
      chunks.push(d.toString("utf-8"));
      syncState.lastOutput = chunks.join("").slice(-4000);
    });
    child.stderr.on("data", (d: Buffer) => {
      chunks.push(d.toString("utf-8"));
      syncState.lastOutput = chunks.join("").slice(-4000);
    });
    child.on("error", (err) => {
      syncState.running = false;
      syncState.lastFinishedAt = new Date().toISOString();
      syncState.lastExitCode = -1;
      syncState.lastOutput = String(err);
    });
    child.on("close", (code) => {
      syncState.running = false;
      syncState.lastFinishedAt = new Date().toISOString();
      syncState.lastExitCode = code ?? 0;
      syncState.lastOutput = chunks.join("").slice(-4000);
    });

    sendJson(res, 202, { ok: true, started: true, status: syncState });
    return true;
  }

  if (pathname === "/api/sync/status" && req.method === "GET") {
    sendJson(res, 200, syncState);
    return true;
  }

  if (pathname === "/api/import/vault" && req.method === "POST") {
    const filename = url.searchParams.get("filename") || "document.pdf";
    const maxBytes = 350 * 1024 * 1024;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let tooLarge = false;

    req.on("data", (chunk: Buffer) => {
      if (tooLarge) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        if (!res.writableEnded) {
          sendJson(res, 413, { ok: false, error: "File exceeds 350 MB limit." });
        }
        return;
      }
      chunks.push(chunk);
    });

    req.on("error", () => {
      if (!res.writableEnded) sendJson(res, 500, { ok: false, error: "Upload stream failed" });
    });

    req.on("end", () => {
      if (tooLarge || res.writableEnded) return;
      void importFileIntoEncryptedVault(filename, Buffer.concat(chunks))
        .then((result) => {
          sendJson(res, result.status === "error" ? 400 : 200, {
            ok: result.status !== "error",
            ...result,
          });
        })
        .catch((err: unknown) => {
          sendJson(res, 500, {
            ok: false,
            status: "error",
            filename,
            error: err instanceof Error ? err.message : String(err),
          });
        });
    });
    return true;
  }

  if (pathname === "/api/import/pdf" && req.method === "POST") {
    if (syncState.running) {
      sendJson(res, 409, {
        ok: false,
        error: "Sync is currently running. Please wait for it to finish before importing.",
      });
      return true;
    }

    const filename = url.searchParams.get("filename") || "document.pdf";
    const target: ImportTarget = url.searchParams.get("target") === "quest" ? "quest" : "manual";
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let tooLarge = false;

    req.on("data", (chunk: Buffer) => {
      if (tooLarge) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_PDF_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        if (!res.writableEnded) {
          sendJson(res, 413, { ok: false, error: "PDF exceeds 100 MB limit." });
        }
        return;
      }
      chunks.push(chunk);
    });

    req.on("error", () => {
      if (!res.writableEnded) {
        sendJson(res, 500, { ok: false, error: "Upload stream failed" });
      }
    });

    req.on("end", () => {
      if (tooLarge || res.writableEnded) return;
      const buf = Buffer.concat(chunks);
      if (isVaultEncrypted()) {
        void importFileIntoEncryptedVault(filename, buf)
          .then((result) => {
            sendJson(res, result.status === "error" ? 400 : 200, {
              ok: result.status !== "error",
              ...result,
            });
          })
          .catch((err: unknown) => {
            sendJson(res, 500, {
              ok: false,
              status: "error",
              filename,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        return;
      }
      try {
        const result = importPdfBuffer(filename, buf, target);
        sendJson(res, result.status === "error" ? 400 : 200, {
          ok: result.status !== "error",
          ...result,
        });
      } catch (err) {
        sendJson(res, 500, {
          ok: false,
          status: "error",
          filename,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });

    return true;
  }

  const docArchiveExtractMatch = /^\/api\/documents\/(\d+)\/archive\/extract$/.exec(pathname);
  if (docArchiveExtractMatch && req.method === "POST") {
    const id = Number(docArchiveExtractMatch[1]);
    void readJsonBody(req)
      .then(async (body) => {
        const manifest = await extractArchiveForDocument(id, {
          force: Boolean(body.force),
          allowDbUpdate: !syncState.running,
        });
        sendJson(res, 200, manifest);
      })
      .catch((err: unknown) => {
        const status =
          err &&
          typeof err === "object" &&
          "statusCode" in err &&
          typeof (err as { statusCode?: unknown }).statusCode === "number"
            ? (err as { statusCode: number }).statusCode
            : 500;
        sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
      });
    return true;
  }

  const docAiExtractMatch = /^\/api\/documents\/(\d+)\/ai-extract$/.exec(pathname);
  if (docAiExtractMatch && req.method === "POST") {
    if (syncState.running) {
      sendJson(res, 409, {
        error: "Sync is currently running. Please wait for it to finish before running AI Extract.",
      });
      return true;
    }
    const id = Number(docAiExtractMatch[1]);
    void readJsonBody(req)
      .then(async (body) => {
        const result = await analyzeDocumentWithAi(id, body as DocumentAiExtractOptions);
        sendJson(res, 200, result);
      })
      .catch((err: unknown) => {
        const status =
          err &&
          typeof err === "object" &&
          "statusCode" in err &&
          typeof (err as { statusCode?: unknown }).statusCode === "number"
            ? (err as { statusCode: number }).statusCode
            : 500;
        sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
      });
    return true;
  }

  const docOcrMatch = /^\/api\/documents\/(\d+)\/ocr$/.exec(pathname);
  if (docOcrMatch && req.method === "PUT") {
    if (syncState.running) {
      sendJson(res, 409, { error: "Sync is currently running. Please wait for it to finish before saving OCR." });
      return true;
    }
    const id = Number(docOcrMatch[1]);
    void readJsonBody(req)
      .then((body) => {
        const rawText = typeof body.text === "string" ? body.text : "";
        const trimmed = rawText.trim();
        const rawPageCount = body.pageCount;
        const pageCount =
          typeof rawPageCount === "number" && Number.isInteger(rawPageCount) && rawPageCount > 0
            ? rawPageCount
            : 0;

        const updated = withWriteDb((db) => {
          const existing = db
            .prepare(
              `SELECT id, filename, file_ext, title, category, doc_type, doc_date,
                      date_source, provider, facility, summary
               FROM documents WHERE id = ?`
            )
            .get(id) as
            | {
                id: number;
                filename: string;
                file_ext: string;
                title: string | null;
                category: string;
                doc_type: string;
                doc_date: string | null;
                date_source: string | null;
                provider: string | null;
                facility: string | null;
                summary: string | null;
              }
            | undefined;
          if (!existing) return null;

          if (trimmed.length > 0) {
            const { dobExcludeDates } = loadVaultExtractorConfig();
            const cls = classifyHealthDocument(existing.filename, existing.file_ext, trimmed, {
              dobExcludeDates,
            });
            const nextDocType =
              (!existing.doc_type || existing.doc_type === "other") && cls.docType !== "other"
                ? cls.docType
                : existing.doc_type;
            const nextCategory =
              nextDocType !== existing.doc_type ? cls.category : existing.category;
            const nextProvider =
              existing.provider && existing.provider.trim() ? existing.provider : cls.provider;
            const nextFacility =
              existing.facility && existing.facility.trim() ? existing.facility : cls.facility;
            const canUpgradeDate =
              !existing.doc_date ||
              !existing.date_source ||
              ["auto", "file_mtime", "mtime", "filename_year"].includes(existing.date_source);
            const nextDate =
              canUpgradeDate && cls.docDate && cls.dateSource !== "auto"
                ? cls.docDate
                : existing.doc_date;
            const nextDateSource =
              canUpgradeDate && cls.docDate && cls.dateSource !== "auto"
                ? cls.dateSource
                : existing.date_source;
            const nextTitle = isGenericDocumentTitle(existing.title, existing.filename)
              ? cls.suggestedTitle
              : existing.title;
            const nextSummary =
              !existing.summary || existing.summary.startsWith("Imported ")
                ? cls.summary
                : existing.summary;

            db.prepare(
              `UPDATE documents
               SET extracted_text = ?,
                   ocr_char_count = ?,
                   needs_vision_ocr = 0,
                   extraction_status = 'local_ocr',
                   page_count = CASE WHEN page_count = 0 AND ? > 0 THEN ? ELSE page_count END,
                   title = ?,
                   category = ?,
                   doc_type = ?,
                   doc_date = ?,
                   date_source = ?,
                   provider = ?,
                   facility = ?,
                   summary = ?
               WHERE id = ?`
            ).run(
              trimmed,
              trimmed.length,
              pageCount,
              pageCount,
              nextTitle,
              nextCategory,
              nextDocType,
              nextDate,
              nextDateSource,
              nextProvider,
              nextFacility,
              nextSummary,
              id
            );
          } else {
            db.prepare(
              `UPDATE documents
               SET needs_vision_ocr = 0,
                   extraction_status = 'ocr_no_text',
                   page_count = CASE WHEN page_count = 0 AND ? > 0 THEN ? ELSE page_count END
               WHERE id = ?`
            ).run(pageCount, pageCount, id);
          }

          return db
            .prepare(
              `SELECT id, ocr_char_count, extraction_status, needs_vision_ocr, page_count,
                      title, category, doc_type, doc_date, provider, facility
               FROM documents WHERE id = ?`
            )
            .get(id) as {
            id: number;
            ocr_char_count: number;
            extraction_status: string;
            needs_vision_ocr: number;
            page_count: number;
            title: string | null;
            category: string;
            doc_type: string;
            doc_date: string | null;
            provider: string | null;
            facility: string | null;
          };
        });

        if (!updated) {
          sendJson(res, 404, { error: "Document not found" });
          return;
        }
        sendJson(res, 200, { ok: true, ...updated });
      })
      .catch((err: unknown) => {
        const status =
          err && typeof err === "object" && "statusCode" in err && typeof (err as { statusCode?: unknown }).statusCode === "number"
            ? (err as { statusCode: number }).statusCode
            : 500;
        sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
      });
    return true;
  }

  const docPatchMatch = /^\/api\/documents\/(\d+)$/.exec(pathname);
  if (docPatchMatch && req.method === "PATCH") {
    if (syncState.running) {
      sendJson(res, 409, { error: "Sync is currently running. Please wait for it to finish before editing metadata." });
      return true;
    }
    const id = Number(docPatchMatch[1]);
    void readJsonBody(req)
      .then((body) => {
        const updates: string[] = [];
        const params: Array<string | number | null> = [];

        if ("title" in body) {
          const val = body.title == null ? null : String(body.title).trim() || null;
          updates.push("title = ?");
          params.push(val);
        }
        if ("doc_date" in body) {
          const rawDate = body.doc_date == null ? "" : String(body.doc_date).trim();
          if (rawDate && !/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
            sendJson(res, 400, { error: "doc_date must be empty or YYYY-MM-DD." });
            return;
          }
          updates.push("doc_date = ?");
          params.push(rawDate || null);
          if (rawDate) {
            updates.push("date_source = ?");
            params.push("manual");
          }
        }
        if ("category" in body) {
          const val = String(body.category ?? "").trim();
          if (!val) {
            sendJson(res, 400, { error: "category cannot be empty." });
            return;
          }
          updates.push("category = ?");
          params.push(val);
        }
        if ("doc_type" in body) {
          const val = String(body.doc_type ?? "").trim();
          if (!val) {
            sendJson(res, 400, { error: "doc_type cannot be empty." });
            return;
          }
          updates.push("doc_type = ?");
          params.push(val);
        }
        if ("provider" in body) {
          const val = body.provider == null ? null : String(body.provider).trim() || null;
          updates.push("provider = ?");
          params.push(val);
        }
        if ("facility" in body) {
          const val = body.facility == null ? null : String(body.facility).trim() || null;
          updates.push("facility = ?");
          params.push(val);
        }
        if ("summary" in body) {
          const val = body.summary == null ? null : String(body.summary).trim() || null;
          updates.push("summary = ?");
          params.push(val);
        }

        const doc = withWriteDb((db) => {
          const existing = db.prepare("SELECT id FROM documents WHERE id = ?").get(id);
          if (!existing) return null;
          if (updates.length > 0) {
            params.push(id);
            db.prepare(`UPDATE documents SET ${updates.join(", ")} WHERE id = ?`).run(...params);
          }
          return db.prepare("SELECT * FROM documents WHERE id = ?").get(id);
        });

        if (!doc) {
          sendJson(res, 404, { error: "Document not found" });
          return;
        }
        sendJson(res, 200, { ok: true, doc });
      })
      .catch((err: unknown) => {
        const status =
          err && typeof err === "object" && "statusCode" in err && typeof (err as { statusCode?: unknown }).statusCode === "number"
            ? (err as { statusCode: number }).statusCode
            : 500;
        sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
      });
    return true;
  }

  if (pathname === "/api/vault/backup" && req.method === "POST") {
    if (syncState.running) {
      sendJson(res, 409, { error: "Sync is currently running. Please wait for it to finish before backing up." });
      return true;
    }
    const cfg = readVaultLocalConfig();
    void createEncryptedBackup(cfg.secondaryBackupDir)
      .then((backup) => sendJson(res, 200, { ok: true, ...backup }))
      .catch((err: unknown) => {
        sendJson(res, errorStatusCode(err), {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    return true;
  }

  if (pathname === "/api/ai/settings" && req.method === "PUT") {
    void readJsonBody(req)
      .then((body) => {
        const updated = saveAiSettings(body as Partial<AiSettings>);
        sendJson(res, 200, updated);
      })
      .catch((err: unknown) => {
        const status =
          err && typeof err === "object" && "statusCode" in err && typeof (err as { statusCode?: unknown }).statusCode === "number"
            ? (err as { statusCode: number }).statusCode
            : 500;
        sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
      });
    return true;
  }

  if (pathname === "/api/ai/test" && req.method === "POST") {
    void testAiConnection()
      .then((result) => sendJson(res, 200, result))
      .catch((err: unknown) => {
        sendJson(res, 500, { ok: false, message: err instanceof Error ? err.message : String(err) });
      });
    return true;
  }

  if (pathname === "/api/ai/preview-mask" && req.method === "POST") {
    void readJsonBody(req)
      .then((body) => {
        const result = previewMaskedPrompt(body as unknown as AiAskRequest);
        sendJson(res, 200, result);
      })
      .catch((err: unknown) => {
        const status =
          err && typeof err === "object" && "statusCode" in err && typeof (err as { statusCode?: unknown }).statusCode === "number"
            ? (err as { statusCode: number }).statusCode
            : 500;
        sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
      });
    return true;
  }

  if (pathname === "/api/ai/ask" && req.method === "POST") {
    if (syncState.running) {
      sendJson(res, 409, { error: "Sync is currently running. Please wait for it to finish before asking the AI Analyst." });
      return true;
    }
    void readJsonBody(req)
      .then(async (body) => {
        const result = await askHealthAnalyst(body as unknown as AiAskRequest);
        sendJson(res, 200, result);
      })
      .catch((err: unknown) => {
        const status =
          err && typeof err === "object" && "statusCode" in err && typeof (err as { statusCode?: unknown }).statusCode === "number"
            ? (err as { statusCode: number }).statusCode
            : 500;
        sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
      });
    return true;
  }

  const aiChatDeleteMatch = /^\/api\/ai\/chats\/(\d+)$/.exec(pathname);
  if (aiChatDeleteMatch && req.method === "DELETE") {
    if (syncState.running) {
      sendJson(res, 409, { error: "Sync is currently running. Please wait for it to finish." });
      return true;
    }
    try {
      const deleted = deleteChatSession(Number(aiChatDeleteMatch[1]));
      sendJson(res, 200, { ok: deleted });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    sendJson(res, 405, { error: "Method not allowed (read-only server)" });
    return true;
  }

  if (pathname === "/api/ai/settings") {
    try {
      sendJson(res, 200, readAiSettingsPublic());
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (pathname === "/api/ai/ollama-models") {
    const baseUrl = url.searchParams.get("baseUrl") || undefined;
    void listOllamaModels(baseUrl)
      .then((models) => sendJson(res, 200, { models }))
      .catch((err: unknown) => {
        sendJson(res, 502, { error: err instanceof Error ? err.message : String(err) });
      });
    return true;
  }

  if (pathname === "/api/ai/openai-models") {
    void listOpenAiModels()
      .then((models) => sendJson(res, 200, { models }))
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        const status = /No OpenAI API key/i.test(msg) ? 400 : 502;
        sendJson(res, status, { error: msg });
      });
    return true;
  }

  if (pathname === "/api/ai/chats") {
    try {
      sendJson(res, 200, { sessions: listChatSessions() });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  const aiChatMsgsMatch = /^\/api\/ai\/chats\/(\d+)\/messages$/.exec(pathname);
  if (aiChatMsgsMatch) {
    try {
      sendJson(res, 200, { messages: getChatMessages(Number(aiChatMsgsMatch[1])) });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  const pdfjsMatch = /^\/api\/pdfjs\/([^/]+)\/([^/]+)$/.exec(pathname);
  if (pdfjsMatch) {
    const kind = decodeURIComponent(pdfjsMatch[1]);
    const filename = decodeURIComponent(pdfjsMatch[2]);
    if (!isValidPdfJsAssetKind(kind)) {
      sendJson(res, 400, { error: "Invalid pdfjs asset kind" });
      return true;
    }
    void readPdfJsAsset(kind, filename)
      .then((buf) => {
        res.writeHead(200, {
          "Content-Type": pdfjsAssetMime(filename),
          "Content-Length": buf.length,
          "Cache-Control": "public, max-age=86400",
        });
        if (req.method === "HEAD") {
          res.end();
        } else {
          res.end(buf);
        }
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        const code = msg.includes("Invalid") || msg.includes("Blocked") ? 400 : 404;
        sendJson(res, code, { error: msg });
      });
    return true;
  }

  if (pathname === "/api/vault/status") {
    try {
      const dbPath = getDbPath();
      const syncScriptPath = path.join(path.dirname(dbPath), "sync_all.ps1");
      const { dbSizeBytes, journalMode } = getVaultMeta();
      const details = withDb((db) => {
        const documents = (db.prepare("SELECT COUNT(*) AS c FROM documents").get() as { c: number }).c;
        const needsOcr = (
          db.prepare("SELECT COUNT(*) AS c FROM documents WHERE needs_vision_ocr = 1").get() as { c: number }
        ).c;
        const labResults = (db.prepare("SELECT COUNT(*) AS c FROM lab_results").get() as { c: number }).c;
        const events = (db.prepare("SELECT COUNT(*) AS c FROM events").get() as { c: number }).c;
        const recentIngestRuns = db
          .prepare(
            `SELECT id, run_at, source, files_scanned, files_added, rows_added, notes
             FROM ingest_runs
             ORDER BY id DESC
             LIMIT 15`
          )
          .all();
        return {
          counts: {
            documents,
            needs_ocr: needsOcr,
            lab_results: labResults,
            events,
          },
          recentIngestRuns,
        };
      });
      sendJson(res, 200, {
        dbPath,
        dbSizeBytes,
        journalMode,
        counts: details.counts,
        syncScriptExists: fs.existsSync(syncScriptPath),
        syncState,
        recentIngestRuns: details.recentIngestRuns,
      });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (pathname === "/api/vault/backups") {
    try {
      sendJson(res, 200, { backups: listVaultBackups() });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  try {
    if (pathname === "/api/overview") {
      const data = withDb((db) => {
        const docsTotal = (db.prepare("SELECT COUNT(*) AS c FROM documents").get() as { c: number }).c;
        const needsOcrCount = (
          db.prepare("SELECT COUNT(*) AS c FROM documents WHERE needs_vision_ocr = 1").get() as { c: number }
        ).c;
        const labsTotal = (db.prepare("SELECT COUNT(*) AS c FROM lab_results").get() as { c: number }).c;
        const distinctBiomarkers = (
          db.prepare("SELECT COUNT(DISTINCT canonical_name) AS c FROM lab_results").get() as { c: number }
        ).c;
        const abnormalLabsCount = (
          db
            .prepare("SELECT COUNT(*) AS c FROM lab_results WHERE flag IS NOT NULL AND TRIM(flag) != ''")
            .get() as { c: number }
        ).c;
        const eventsTotal = (db.prepare("SELECT COUNT(*) AS c FROM events").get() as { c: number }).c;
        const ecgCount = (
          db.prepare("SELECT COUNT(*) AS c FROM events WHERE category = 'ecg'").get() as { c: number }
        ).c;
        const medicationsTotal = (
          db.prepare("SELECT COUNT(*) AS c FROM medications").get() as { c: number }
        ).c;
        const immunizationsTotal = (
          db.prepare("SELECT COUNT(*) AS c FROM immunizations").get() as { c: number }
        ).c;
        const workoutsTotal = (db.prepare("SELECT COUNT(*) AS c FROM workouts").get() as { c: number }).c;
        const ahMetricsCount = (
          db.prepare("SELECT COUNT(DISTINCT metric) AS c FROM apple_health_daily").get() as { c: number }
        ).c;

        const latestMetric = (metric: string) =>
          db
            .prepare(
              "SELECT metric, day, unit, val_avg, val_min, val_max, val_sum FROM apple_health_daily WHERE metric = ? ORDER BY day DESC LIMIT 1"
            )
            .get(metric) ?? null;

        const bpRecent = db
          .prepare(
            `SELECT
              ROUND(AVG(CASE WHEN metric = 'BloodPressureSystolic' THEN val_avg END), 1) AS avg_sys,
              ROUND(AVG(CASE WHEN metric = 'BloodPressureDiastolic' THEN val_avg END), 1) AS avg_dia,
              COUNT(DISTINCT day) AS days,
              MAX(day) AS last_day
             FROM apple_health_daily
             WHERE metric IN ('BloodPressureSystolic', 'BloodPressureDiastolic')
               AND day >= date((SELECT COALESCE(MAX(day), '2026-01-01') FROM apple_health_daily WHERE metric = 'BloodPressureSystolic'), '-90 days')`
          )
          .get();

        const recentAbnormals = db
          .prepare(
            `SELECT l.id, l.test_date, l.canonical_name, l.value_text, l.unit, l.ref_text, l.flag,
                    l.source_system, l.document_id, d.filename
             FROM lab_results l
             LEFT JOIN documents d ON d.id = l.document_id
             WHERE l.flag IS NOT NULL AND TRIM(l.flag) != ''
             ORDER BY COALESCE(l.test_date, '0000') DESC, l.id DESC
             LIMIT 15`
          )
          .all();

        const recentClinicalDocs = db
          .prepare(
            `SELECT id, doc_date, doc_type, provider, facility, filename, page_count, summary
             FROM documents
             WHERE category = 'clinical'
             ORDER BY COALESCE(doc_date, '0000') DESC, id DESC
             LIMIT 10`
          )
          .all();

        const docBreakdown = db
          .prepare("SELECT category, COUNT(*) AS count FROM documents GROUP BY category ORDER BY count DESC")
          .all();

        const meta = getVaultMeta();
        return {
          dbPath: getDbPath(),
          dbSizeBytes: meta.dbSizeBytes,
          journalMode: meta.journalMode,
          counts: {
            documents: docsTotal,
            needs_ocr: needsOcrCount,
            lab_results: labsTotal,
            distinct_biomarkers: distinctBiomarkers,
            abnormal_labs: abnormalLabsCount,
            events: eventsTotal,
            ecg_count: ecgCount,
            medications: medicationsTotal,
            immunizations: immunizationsTotal,
            workouts: workoutsTotal,
            apple_health_metrics: ahMetricsCount,
          },
          latestVitals: {
            restingHeartRate: latestMetric("RestingHeartRate"),
            hrv: latestMetric("HeartRateVariabilitySDNN"),
            bodyMass: latestMetric("BodyMass"),
            vo2Max: latestMetric("VO2Max"),
            sleepHours: latestMetric("SleepHours"),
            bloodPressure90d: bpRecent,
          },
          recentAbnormals,
          recentClinicalDocs,
          docBreakdown,
        };
      });
      sendJson(res, 200, data);
      return true;
    }

    if (pathname === "/api/labs/biomarkers") {
      const q = (url.searchParams.get("q") || "").trim().toLowerCase();
      const abnormalOnly = url.searchParams.get("abnormalOnly") === "true";
      const rows = withDb((db) => {
        const list = db
          .prepare(
            `SELECT
               canonical_name,
               COUNT(*) AS count,
               MIN(test_date) AS min_date,
               MAX(test_date) AS max_date,
               MAX(CASE WHEN flag IS NOT NULL AND TRIM(flag) != '' THEN 1 ELSE 0 END) AS has_abnormal
             FROM lab_results
             GROUP BY canonical_name
             ORDER BY count DESC, canonical_name ASC`
          )
          .all() as Array<{
          canonical_name: string;
          count: number;
          min_date: string | null;
          max_date: string | null;
          has_abnormal: number;
        }>;

        const latestStmt = db.prepare(
          `SELECT test_date, value_text, unit, flag, ref_text
           FROM lab_results
           WHERE canonical_name = ?
           ORDER BY COALESCE(test_date, '0000') DESC, id DESC
           LIMIT 1`
        );

        return list
          .filter((item) => {
            if (abnormalOnly && !item.has_abnormal) return false;
            if (q && !item.canonical_name.toLowerCase().includes(q)) return false;
            return true;
          })
          .map((item) => {
            const latest = latestStmt.get(item.canonical_name) as
              | {
                  test_date: string | null;
                  value_text: string | null;
                  unit: string | null;
                  flag: string | null;
                  ref_text: string | null;
                }
              | undefined;
            return {
              ...item,
              has_abnormal: Boolean(item.has_abnormal),
              latest_date: latest?.test_date ?? null,
              latest_value: latest?.value_text ?? null,
              latest_unit: latest?.unit ?? null,
              latest_flag: latest?.flag ?? null,
              latest_ref: latest?.ref_text ?? null,
            };
          });
      });
      sendJson(res, 200, rows);
      return true;
    }

    if (pathname === "/api/labs/series") {
      const name = (url.searchParams.get("name") || "").trim();
      if (!name) {
        sendJson(res, 400, { error: "Missing 'name' query parameter" });
        return true;
      }
      const data = withDb((db) => {
        const rows = db
          .prepare(
            `SELECT l.id, l.test_date, l.canonical_name, l.raw_name, l.value_num, l.value_text,
                    l.unit, l.ref_low, l.ref_high, l.ref_text, l.flag, l.loinc_code,
                    l.source_system, l.document_id, l.page_num, l.notes, d.filename
             FROM lab_results l
             LEFT JOIN documents d ON d.id = l.document_id
             WHERE l.canonical_name = ?
             ORDER BY COALESCE(l.test_date, '0000') ASC, l.id ASC`
          )
          .all(name);
        return { canonical_name: name, rows };
      });
      sendJson(res, 200, data);
      return true;
    }

    if (pathname === "/api/vitals/metrics") {
      const rows = withDb((db) => {
        const metrics = db
          .prepare(
            `SELECT metric, COUNT(*) AS days, MIN(day) AS min_day, MAX(day) AS max_day, MAX(unit) AS unit
             FROM apple_health_daily
             GROUP BY metric
             ORDER BY days DESC, metric ASC`
          )
          .all() as Array<{
          metric: string;
          days: number;
          min_day: string;
          max_day: string;
          unit: string | null;
        }>;
        const latestStmt = db.prepare(
          "SELECT day, val_avg, val_sum FROM apple_health_daily WHERE metric = ? ORDER BY day DESC LIMIT 1"
        );
        return metrics.map((m) => {
          const lat = latestStmt.get(m.metric) as
            | { day: string; val_avg: number | null; val_sum: number | null }
            | undefined;
          const isCum = CUMULATIVE_METRICS.has(m.metric);
          return {
            ...m,
            is_cumulative: isCum,
            latest_day: lat?.day ?? null,
            latest_value: isCum ? (lat?.val_sum ?? lat?.val_avg ?? null) : (lat?.val_avg ?? null),
          };
        });
      });
      sendJson(res, 200, rows);
      return true;
    }

    if (pathname === "/api/vitals/series") {
      const metric = (url.searchParams.get("metric") || "BloodPressure").trim();
      const range = url.searchParams.get("range") || "1y";
      const cutoff = getRangeCutoff(range);

      const data = withDb((db) => {
        if (metric === "BloodPressure") {
          const where = cutoff ? "AND day >= ?" : "";
          const params = cutoff ? [cutoff] : [];
          const rawRows = db
            .prepare(
              `SELECT
                 day,
                 ROUND(AVG(CASE WHEN metric = 'BloodPressureSystolic' THEN val_avg END), 1) AS systolic_avg,
                 MIN(CASE WHEN metric = 'BloodPressureSystolic' THEN val_min END) AS systolic_min,
                 MAX(CASE WHEN metric = 'BloodPressureSystolic' THEN val_max END) AS systolic_max,
                 ROUND(AVG(CASE WHEN metric = 'BloodPressureDiastolic' THEN val_avg END), 1) AS diastolic_avg,
                 MIN(CASE WHEN metric = 'BloodPressureDiastolic' THEN val_min END) AS diastolic_min,
                 MAX(CASE WHEN metric = 'BloodPressureDiastolic' THEN val_max END) AS diastolic_max
               FROM apple_health_daily
               WHERE metric IN ('BloodPressureSystolic', 'BloodPressureDiastolic') ${where}
               GROUP BY day
               ORDER BY day ASC`
            )
            .all(...params) as Array<Record<string, unknown>>;

          const stats = db
            .prepare(
              `SELECT
                 COUNT(DISTINCT day) AS days_count,
                 ROUND(AVG(CASE WHEN metric = 'BloodPressureSystolic' THEN val_avg END), 1) AS avg_sys,
                 ROUND(AVG(CASE WHEN metric = 'BloodPressureDiastolic' THEN val_avg END), 1) AS avg_dia,
                 MIN(CASE WHEN metric = 'BloodPressureSystolic' THEN val_min END) AS min_sys,
                 MAX(CASE WHEN metric = 'BloodPressureSystolic' THEN val_max END) AS max_sys,
                 MIN(CASE WHEN metric = 'BloodPressureDiastolic' THEN val_min END) AS min_dia,
                 MAX(CASE WHEN metric = 'BloodPressureDiastolic' THEN val_max END) AS max_dia
               FROM apple_health_daily
               WHERE metric IN ('BloodPressureSystolic', 'BloodPressureDiastolic') ${where}`
            )
            .get(...params);

          return {
            metric: "BloodPressure",
            unit: "mmHg",
            granularity: "day",
            is_cumulative: false,
            stats,
            points: rawRows,
          };
        }

        const isCum = CUMULATIVE_METRICS.has(metric);
        const valCol = isCum ? "val_sum" : "val_avg";
        const where = cutoff ? "AND day >= ?" : "";
        const params = cutoff ? [metric, cutoff] : [metric];

        const countRow = db
          .prepare(`SELECT COUNT(*) AS cnt, MAX(unit) AS unit FROM apple_health_daily WHERE metric = ? ${where}`)
          .get(...params) as { cnt: number; unit: string | null };

        let granularity: "day" | "week" | "month" = "day";
        let points: Array<Record<string, unknown>>;

        if (countRow.cnt > 1200) {
          granularity = "month";
          points = db
            .prepare(
              `SELECT
                 substr(day, 1, 7) AS day,
                 ROUND(AVG(${valCol}), 2) AS value,
                 ROUND(MIN(val_min), 2) AS val_min,
                 ROUND(MAX(val_max), 2) AS val_max,
                 COUNT(*) AS days_in_bucket
               FROM apple_health_daily
               WHERE metric = ? ${where}
               GROUP BY substr(day, 1, 7)
               ORDER BY day ASC`
            )
            .all(...params) as Array<Record<string, unknown>>;
        } else if (countRow.cnt > 420) {
          granularity = "week";
          points = db
            .prepare(
              `SELECT
                 MIN(day) AS day,
                 ROUND(AVG(${valCol}), 2) AS value,
                 ROUND(MIN(val_min), 2) AS val_min,
                 ROUND(MAX(val_max), 2) AS val_max,
                 COUNT(*) AS days_in_bucket
               FROM apple_health_daily
               WHERE metric = ? ${where}
               GROUP BY strftime('%Y-W%W', day)
               ORDER BY day ASC`
            )
            .all(...params) as Array<Record<string, unknown>>;
        } else {
          points = db
            .prepare(
              `SELECT
                 day,
                 ROUND(${valCol}, 2) AS value,
                 ROUND(val_min, 2) AS val_min,
                 ROUND(val_max, 2) AS val_max,
                 sample_count
               FROM apple_health_daily
               WHERE metric = ? ${where}
               ORDER BY day ASC`
            )
            .all(...params) as Array<Record<string, unknown>>;
        }

        const stats = db
          .prepare(
            `SELECT
               COUNT(*) AS days_count,
               ROUND(AVG(${valCol}), 2) AS avg_val,
               ROUND(MIN(${isCum ? "val_sum" : "val_min"}), 2) AS min_val,
               ROUND(MAX(${isCum ? "val_sum" : "val_max"}), 2) AS max_val
             FROM apple_health_daily
             WHERE metric = ? ${where}`
          )
          .get(...params) as Record<string, unknown>;

        const latest = db
          .prepare(
            `SELECT day, ROUND(${valCol}, 2) AS value
             FROM apple_health_daily
             WHERE metric = ?
             ORDER BY day DESC
             LIMIT 1`
          )
          .get(metric) as { day: string; value: number } | undefined;

        return {
          metric,
          unit: countRow.unit,
          granularity,
          is_cumulative: isCum,
          stats: { ...stats, latest_day: latest?.day ?? null, latest_val: latest?.value ?? null },
          points,
        };
      });
      sendJson(res, 200, data);
      return true;
    }

    if (pathname === "/api/workouts") {
      const activity = (url.searchParams.get("activity") || "").trim();
      const year = (url.searchParams.get("year") || "").trim();
      const limit = clampInt(url.searchParams.get("limit"), 100, 1, 500);

      const data = withDb((db) => {
        const clauses: string[] = ["1=1"];
        const params: string[] = [];
        if (activity) {
          clauses.push("activity_type = ?");
          params.push(activity);
        }
        if (year) {
          clauses.push("workout_date LIKE ?");
          params.push(`${year}%`);
        }
        const whereSql = clauses.join(" AND ");

        const summary = db
          .prepare(
            `SELECT COUNT(*) AS count,
                    ROUND(SUM(COALESCE(distance_miles, 0)), 1) AS total_miles,
                    ROUND(SUM(COALESCE(duration_min, 0)) / 60.0, 1) AS total_hours,
                    ROUND(SUM(COALESCE(calories, 0)), 0) AS total_calories
             FROM workouts WHERE ${whereSql}`
          )
          .get(...params);

        const rows = db
          .prepare(
            `SELECT id, workout_date, activity_type, duration_min, distance_miles, calories, avg_hr, source_system
             FROM workouts
             WHERE ${whereSql}
             ORDER BY workout_date DESC
             LIMIT ?`
          )
          .all(...params, limit);

        const activities = db
          .prepare("SELECT activity_type, COUNT(*) AS count FROM workouts GROUP BY activity_type ORDER BY count DESC")
          .all();

        const years = db
          .prepare("SELECT DISTINCT substr(workout_date, 1, 4) AS yr FROM workouts ORDER BY yr DESC")
          .all();

        return { summary, rows, activities, years: (years as Array<{ yr: string }>).map((r) => r.yr) };
      });
      sendJson(res, 200, data);
      return true;
    }

    if (pathname === "/api/documents") {
      const q = (url.searchParams.get("q") || "").trim();
      const category = (url.searchParams.get("category") || "all").trim();
      const docType = (url.searchParams.get("doc_type") || "").trim();
      const needsOcr = url.searchParams.get("needs_ocr") === "true";
      const limit = clampInt(url.searchParams.get("limit"), 100, 1, 1000);

      const data = withDb((db) => {
        const clauses: string[] = [];
        const params: (string | number)[] = [];
        if (category && category !== "all") {
          clauses.push("d.category = ?");
          params.push(category);
        }
        if (docType) {
          clauses.push("d.doc_type = ?");
          params.push(docType);
        }
        if (needsOcr) {
          clauses.push("d.needs_vision_ocr = 1");
        }
        const extraWhere = clauses.length > 0 ? " AND " + clauses.join(" AND ") : "";

        let rows: Array<Record<string, unknown>> = [];
        if (q) {
          const tokens = tokenizeQuery(q);
          if (tokens.length > 0) {
            const ftsExpr = buildFtsPrefixExpr(tokens);
            try {
              rows = db
                .prepare(
                  `SELECT d.id, d.doc_date, d.category, d.doc_type, d.provider, d.facility,
                          d.title, d.filename, d.file_ext, d.page_count, d.ocr_char_count,
                          d.needs_vision_ocr, d.extraction_status, d.summary,
                          snippet(documents_fts, 6, '[[', ']]', '...', 24) AS match_snippet
                   FROM documents_fts
                   JOIN documents d ON d.id = documents_fts.rowid
                   WHERE documents_fts MATCH ? ${extraWhere}
                   ORDER BY bm25(documents_fts), COALESCE(d.doc_date, '0000') DESC
                   LIMIT ?`
                )
                .all(ftsExpr, ...params, limit) as Array<Record<string, unknown>>;
            } catch {
              rows = [];
            }

            if (rows.length < limit) {
              const excludeIds = new Set<number>(rows.map((r) => Number(r.id)));
              const candidates = db
                .prepare(
                  `SELECT d.id, d.doc_date, d.category, d.doc_type, d.provider, d.facility,
                          d.title, d.filename, d.file_ext, d.page_count, d.ocr_char_count,
                          d.needs_vision_ocr, d.extraction_status, d.summary, d.extracted_text
                   FROM documents d
                   WHERE 1=1 ${extraWhere}`
                )
                .all(...params) as SearchableDocRow[];
              const fuzzyMatches = fuzzySearchDocuments(
                candidates,
                q,
                excludeIds,
                limit - rows.length
              );
              for (const fm of fuzzyMatches) {
                const { _score: _ignored, ...clean } = fm;
                rows.push(clean as unknown as Record<string, unknown>);
              }
            }
          }
        } else {
          rows = db
            .prepare(
              `SELECT d.id, d.doc_date, d.category, d.doc_type, d.provider, d.facility,
                      d.title, d.filename, d.file_ext, d.page_count, d.ocr_char_count,
                      d.needs_vision_ocr, d.extraction_status, d.summary,
                      d.summary AS match_snippet
               FROM documents d
               WHERE 1=1 ${extraWhere}
               ORDER BY COALESCE(d.doc_date, '0000') DESC, d.id DESC
               LIMIT ?`
            )
            .all(...params, limit) as Array<Record<string, unknown>>;
        }

        const docTypes = db
          .prepare("SELECT doc_type, COUNT(*) AS count FROM documents GROUP BY doc_type ORDER BY count DESC")
          .all();

        const needsOcrCount = (
          db.prepare("SELECT COUNT(*) AS c FROM documents WHERE needs_vision_ocr = 1").get() as { c: number }
        ).c;

        return { rows, docTypes, needsOcrCount };
      });
      sendJson(res, 200, data);
      return true;
    }

    const docArchiveManifestMatch = /^\/api\/documents\/(\d+)\/archive\/manifest$/.exec(pathname);
    if (docArchiveManifestMatch) {
      const id = Number(docArchiveManifestMatch[1]);
      const manifest = getCachedArchiveManifest(id);
      if (manifest) {
        sendJson(res, 200, { extracted: true, manifest });
      } else {
        sendJson(res, 200, { extracted: false });
      }
      return true;
    }

    const docArchiveFileMatch = /^\/api\/documents\/(\d+)\/archive\/file$/.exec(pathname);
    if (docArchiveFileMatch) {
      const id = Number(docArchiveFileMatch[1]);
      const rel = url.searchParams.get("path") || "";
      const resolved = resolveArchiveFilePath(id, rel);
      const stat = fs.statSync(resolved.fullPath);
      res.writeHead(200, {
        "Content-Type": resolved.mimeType,
        "Content-Length": stat.size,
        "Content-Disposition": buildContentDisposition(resolved.filename),
        "Cache-Control": "private, max-age=86400",
      });
      if (req.method === "HEAD") {
        res.end();
      } else {
        fs.createReadStream(resolved.fullPath).pipe(res);
      }
      return true;
    }

    const docFileMatch = /^\/api\/documents\/(\d+)\/file$/.exec(pathname);
    if (docFileMatch) {
      const id = Number(docFileMatch[1]);
      const result = withDb((db) => {
        const doc = db
          .prepare("SELECT filename, file_ext, source_path FROM documents WHERE id = ?")
          .get(id) as { filename: string; file_ext: string; source_path: string } | undefined;
        if (!doc) return null;
        const hasBlobs = Boolean(
          (
            db
              .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'document_blobs'")
              .get() as { name?: string } | undefined
          )?.name
        );
        let blob: Buffer | null = null;
        if (hasBlobs) {
          const b = db
            .prepare("SELECT content FROM document_blobs WHERE document_id = ?")
            .get(id) as { content: Buffer } | undefined;
          if (b?.content) {
            blob = Buffer.isBuffer(b.content) ? b.content : Buffer.from(b.content);
          }
        }
        return { doc, blob };
      });
      if (!result) {
        sendJson(res, 404, { error: "Document not found" });
        return true;
      }
      const { doc, blob } = result;
      const mime = mimeForExt(doc.file_ext || path.extname(doc.source_path || doc.filename));
      if (blob) {
        res.writeHead(200, {
          "Content-Type": mime,
          "Content-Length": blob.length,
          "Content-Disposition": buildContentDisposition(doc.filename),
          "Cache-Control": "private, no-store",
          "Accept-Ranges": "none",
        });
        if (req.method === "HEAD") res.end();
        else res.end(blob);
        return true;
      }
      if (!doc.source_path || !fs.existsSync(doc.source_path)) {
        sendJson(res, 404, { error: "Source file not found" });
        return true;
      }
      const stat = fs.statSync(doc.source_path);
      if (!stat.isFile()) {
        sendJson(res, 404, { error: "Not a file" });
        return true;
      }
      res.writeHead(200, {
        "Content-Type": mime,
        "Content-Length": stat.size,
        "Content-Disposition": buildContentDisposition(doc.filename),
        "Accept-Ranges": "none",
      });
      if (req.method === "HEAD") {
        res.end();
      } else {
        fs.createReadStream(doc.source_path).pipe(res);
      }
      return true;
    }

    const docDetailMatch = /^\/api\/documents\/(\d+)$/.exec(pathname);
    if (docDetailMatch) {
      const id = Number(docDetailMatch[1]);
      const data = withDb((db) => {
        const doc = db.prepare("SELECT * FROM documents WHERE id = ?").get(id);
        if (!doc) return null;
        const labs = db
          .prepare(
            `SELECT id, test_date, canonical_name, raw_name, value_text, unit, ref_text, flag, page_num
             FROM lab_results
             WHERE document_id = ?
             ORDER BY page_num ASC, id ASC`
          )
          .all(id);
        const events = db
          .prepare(
            "SELECT id, event_date, category, title, findings FROM events WHERE document_id = ? ORDER BY id ASC"
          )
          .all(id);
        return { doc, labs, events };
      });
      if (!data) {
        sendJson(res, 404, { error: "Document not found" });
        return true;
      }
      const docRecord = data.doc as { id: number; file_ext?: string; source_path?: string };
      const hasCompanionImaging = hasCompanionImagingForDoc(
        docRecord.id,
        docRecord.file_ext,
        docRecord.source_path
      );
      sendJson(res, 200, { ...data, hasCompanionImaging });
      return true;
    }

    if (pathname === "/api/timeline") {
      const category = (url.searchParams.get("category") || "").trim();
      const q = (url.searchParams.get("q") || "").trim().toLowerCase();
      const limit = clampInt(url.searchParams.get("limit"), 250, 1, 1000);

      const data = withDb((db) => {
        const clauses: string[] = ["1=1"];
        const params: (string | number)[] = [];
        if (category) {
          clauses.push("e.category = ?");
          params.push(category);
        }
        if (q) {
          clauses.push("(LOWER(e.title) LIKE ? OR LOWER(COALESCE(e.findings, '')) LIKE ? OR LOWER(COALESCE(e.provider, '')) LIKE ?)");
          const like = `%${q}%`;
          params.push(like, like, like);
        }

        const events = db
          .prepare(
            `SELECT e.id, e.event_date, e.category, e.title, e.provider, e.facility, e.findings,
                    e.document_id, d.filename
             FROM events e
             LEFT JOIN documents d ON d.id = e.document_id
             WHERE ${clauses.join(" AND ")}
             ORDER BY COALESCE(e.event_date, '0000') DESC, e.id DESC
             LIMIT ?`
          )
          .all(...params, limit);

        const categories = db
          .prepare("SELECT category, COUNT(*) AS count FROM events GROUP BY category ORDER BY count DESC")
          .all();

        const medications = db
          .prepare(
            `SELECT m.id, m.name, m.dosage, m.status, m.start_date, m.prescriber, m.source_system,
                    m.document_id, d.filename
             FROM medications m
             LEFT JOIN documents d ON d.id = m.document_id
             ORDER BY COALESCE(m.start_date, '0000') DESC, m.id DESC`
          )
          .all();

        const immunizations = db
          .prepare(
            "SELECT id, vaccine_name, admin_date, source_system FROM immunizations ORDER BY COALESCE(admin_date, '0000') DESC"
          )
          .all();

        return { events, categories, medications, immunizations };
      });
      sendJson(res, 200, data);
      return true;
    }

    if (pathname === "/api/doctor-prep") {
      const CORE_LABS = [
        "Total Cholesterol",
        "LDL Cholesterol",
        "HDL Cholesterol",
        "Triglycerides",
        "LDL-P",
        "Hemoglobin A1c",
        "Glucose",
        "Myeloperoxidase (MPO)",
        "PSA",
        "TSH",
        "Creatinine",
        "eGFR",
        "Vitamin D, 25-OH",
        "Ferritin",
        "Hemoglobin",
        "Platelets",
      ];

      const data = withDb((db) => {
        const latestMetric = (metric: string) =>
          db
            .prepare(
              "SELECT metric, day, unit, val_avg FROM apple_health_daily WHERE metric = ? ORDER BY day DESC LIMIT 1"
            )
            .get(metric) as { metric: string; day: string; unit: string | null; val_avg: number | null } | undefined;

        const bp90d = db
          .prepare(
            `SELECT
               ROUND(AVG(CASE WHEN metric = 'BloodPressureSystolic' THEN val_avg END), 1) AS avg_sys,
               ROUND(AVG(CASE WHEN metric = 'BloodPressureDiastolic' THEN val_avg END), 1) AS avg_dia,
               MIN(CASE WHEN metric = 'BloodPressureSystolic' THEN val_min END) AS min_sys,
               MAX(CASE WHEN metric = 'BloodPressureSystolic' THEN val_max END) AS max_sys,
               MIN(CASE WHEN metric = 'BloodPressureDiastolic' THEN val_min END) AS min_dia,
               MAX(CASE WHEN metric = 'BloodPressureDiastolic' THEN val_max END) AS max_dia,
               COUNT(DISTINCT day) AS days,
               MAX(day) AS last_day
             FROM apple_health_daily
             WHERE metric IN ('BloodPressureSystolic', 'BloodPressureDiastolic')
               AND day >= date((SELECT COALESCE(MAX(day), '2026-01-01') FROM apple_health_daily WHERE metric = 'BloodPressureSystolic'), '-90 days')`
          )
          .get();

        const sleep30d = db
          .prepare(
            `SELECT ROUND(AVG(val_avg), 2) AS avg_hours, COUNT(*) AS days, MAX(day) AS last_day
             FROM apple_health_daily
             WHERE metric = 'SleepHours'
               AND day >= date((SELECT COALESCE(MAX(day), '2026-01-01') FROM apple_health_daily WHERE metric = 'SleepHours'), '-30 days')`
          )
          .get();

        const weightLatest = latestMetric("BodyMass");
        const weight1yAgo = db
          .prepare(
            `SELECT day, val_avg FROM apple_health_daily
             WHERE metric = 'BodyMass'
               AND day <= date((SELECT COALESCE(MAX(day), '2026-01-01') FROM apple_health_daily WHERE metric = 'BodyMass'), '-365 days')
             ORDER BY day DESC LIMIT 1`
          )
          .get() as { day: string; val_avg: number | null } | undefined;

        const labStmt = db.prepare(
          `SELECT test_date, value_text, unit, ref_text, flag, source_system
           FROM lab_results
           WHERE canonical_name = ?
           ORDER BY COALESCE(test_date, '0000') DESC, id DESC
           LIMIT 5`
        );
        const keyLabMatrix = CORE_LABS.map((name) => {
          const readings = labStmt.all(name) as Array<{
            test_date: string | null;
            value_text: string | null;
            unit: string | null;
            ref_text: string | null;
            flag: string | null;
            source_system: string;
          }>;
          return { canonical_name: name, readings };
        }).filter((row) => row.readings.length > 0);

        const cutoff3y = new Date(Date.now() - 3 * 365 * 86_400_000).toISOString().slice(0, 10);

        const recentAbnormals = db
          .prepare(
            `SELECT test_date, canonical_name, value_text, unit, ref_text, flag, source_system
             FROM lab_results
             WHERE flag IS NOT NULL AND TRIM(flag) != '' AND COALESCE(test_date, '') >= ?
             ORDER BY test_date DESC, canonical_name ASC
             LIMIT 25`
          )
          .all(cutoff3y);

        const recentClinicalEvents = db
          .prepare(
            `SELECT id, event_date, category, title, provider, findings, document_id
             FROM events
             WHERE category IN ('procedure', 'pathology', 'imaging', 'diagnosticreport', 'physical', 'diagnosis', 'allergyintolerance')
               AND COALESCE(event_date, '') >= ?
             ORDER BY event_date DESC, id DESC
             LIMIT 25`
          )
          .all(cutoff3y);

        const ecgTotals = db
          .prepare(
            `SELECT COUNT(*) AS total, MIN(event_date) AS min_date, MAX(event_date) AS max_date
             FROM events WHERE category = 'ecg'`
          )
          .get();
        const ecgByClass = db
          .prepare(
            `SELECT title, COUNT(*) AS count FROM events
             WHERE category = 'ecg' GROUP BY title ORDER BY count DESC`
          )
          .all();

        const medications = db
          .prepare(
            `SELECT name,
                    MAX(dosage) AS dosage,
                    MAX(status) AS status,
                    MAX(start_date) AS latest_date
             FROM medications
             GROUP BY LOWER(name)
             ORDER BY COALESCE(MAX(start_date), '0000') DESC, name ASC
             LIMIT 40`
          )
          .all();

        const immunizations = db
          .prepare(
            `SELECT vaccine_name, MAX(admin_date) AS admin_date
             FROM immunizations
             GROUP BY vaccine_name
             ORDER BY COALESCE(MAX(admin_date), '0000') DESC`
          )
          .all();

        return {
          generatedAt: new Date().toISOString().slice(0, 10),
          vitalsSnapshot: {
            bloodPressure90d: bp90d,
            restingHeartRate: latestMetric("RestingHeartRate") ?? null,
            hrv: latestMetric("HeartRateVariabilitySDNN") ?? null,
            bodyMass: weightLatest ?? null,
            weight1yDelta:
              weightLatest?.val_avg != null && weight1yAgo?.val_avg != null
                ? Number((weightLatest.val_avg - weight1yAgo.val_avg).toFixed(1))
                : null,
            vo2Max: latestMetric("VO2Max") ?? null,
            sleep30d,
          },
          keyLabMatrix,
          recentAbnormals,
          recentClinicalEvents,
          ecgSummary: {
            ...(ecgTotals as Record<string, unknown>),
            byClass: ecgByClass,
          },
          medications,
          immunizations,
        };
      });

      sendJson(res, 200, data);
      return true;
    }

    sendJson(res, 404, { error: "API route not found" });
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    sendJson(res, 500, { error: msg });
    return true;
  }
}
