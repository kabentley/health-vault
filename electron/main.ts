import { app, BrowserWindow, dialog, ipcMain, Menu, safeStorage, screen, shell } from "electron";
import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cleanupEphemeralImaging, getImagingFolderForDocument } from "../server/archiveExtractor.js";
import {
  closeVault,
  DEFAULT_LEGACY_DB_PATH,
  getDbPath,
  isPlaintextSqliteFile,
  isVaultEncrypted,
  openPlaintextVault,
  setDbPath,
  withDb,
} from "../server/db.js";
import { importHealthDataFile } from "../server/importAppleHealth.js";
import { importPdfPaths } from "../server/importPdf.js";
import { expandPathsForImport, importFileIntoEncryptedVault } from "../server/importVault.js";
import { startServer } from "../server/index.js";
import { getAllowedCleanupPaths } from "../server/looseFilesCleanup.js";
import { configureVaultHooks, getSecondaryBackupDir } from "../server/routes.js";
import { exportVaultDocumentsAsZip } from "../server/vaultExport.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

interface WindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  isMaximized?: boolean;
}

interface AppSettings {
  dbPath?: string;
  windowState?: WindowState;
  viewerWindowBounds?: WindowState;
}

const DEFAULT_WIDTH = 1360;
const DEFAULT_HEIGHT = 880;
const MIN_WIDTH = 960;
const MIN_HEIGHT = 640;
const VIEWER_DEFAULT_WIDTH = 1080;
const VIEWER_DEFAULT_HEIGHT = 860;
const VIEWER_MIN_WIDTH = 720;
const VIEWER_MIN_HEIGHT = 540;

let mainWindow: BrowserWindow | null = null;
const viewerWindows = new Map<number, BrowserWindow>();
const pdfViewerWindows = new Map<number, BrowserWindow>();
let apiServer: http.Server | null = null;
let serverUrl = "";

function settingsPath(): string {
  return path.join(app.getPath("userData"), "settings.json");
}

function preloadPath(): string {
  return path.resolve(__dirname, "..", "..", "electron", "preload.cjs");
}

function resolveIconPath(): string | undefined {
  const ico = path.resolve(__dirname, "..", "..", "assets", "healthvault.ico");
  if (fs.existsSync(ico)) return ico;
  const png = path.resolve(__dirname, "..", "..", "assets", "icon.png");
  if (fs.existsSync(png)) return png;
  return undefined;
}

function applyWindowsTaskbarDetails(win: BrowserWindow): void {
  if (process.platform !== "win32") return;
  const iconPath = resolveIconPath();
  const appRoot = path.resolve(__dirname, "..", "..");
  win.setAppDetails({
    appId: "com.healthvault.desktop",
    ...(iconPath ? { appIconPath: iconPath, appIconIndex: 0 } : {}),
    relaunchCommand: `"${process.execPath}" "${appRoot}"`,
    relaunchDisplayName: "HealthVault",
  });
}

function attachContextMenu(win: BrowserWindow): void {
  win.webContents.on("context-menu", (_ev, params) => {
    const template: Electron.MenuItemConstructorOptions[] = [];
    if (params.isEditable) {
      template.push(
        { role: "cut", enabled: params.editFlags.canCut },
        { role: "copy", enabled: params.editFlags.canCopy },
        { role: "paste", enabled: params.editFlags.canPaste },
        { type: "separator" },
        { role: "selectAll", enabled: params.editFlags.canSelectAll }
      );
    } else if (params.selectionText.trim().length > 0) {
      template.push({ role: "copy" });
    }
    if (template.length > 0) {
      Menu.buildFromTemplate(template).popup({ window: win });
    }
  });
}

function loadSettings(): AppSettings {
  try {
    const raw = fs.readFileSync(settingsPath(), "utf-8");
    const parsed = JSON.parse(raw) as AppSettings;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveSettings(partial: Partial<AppSettings>): void {
  try {
    const current = loadSettings();
    const merged: AppSettings = { ...current, ...partial };
    fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
    fs.writeFileSync(settingsPath(), JSON.stringify(merged, null, 2), "utf-8");
  } catch (err) {
    console.error("Failed to persist settings.json:", err);
  }
}

function isBoundsVisibleOnAnyDisplay(x: number, y: number, width: number, height: number): boolean {
  const displays = screen.getAllDisplays();
  for (const disp of displays) {
    const wa = disp.workArea;
    const overlapW = Math.min(x + width, wa.x + wa.width) - Math.max(x, wa.x);
    const overlapH = Math.min(y + height, wa.y + wa.height) - Math.max(y, wa.y);
    if (overlapW >= 80 && overlapH >= 80) {
      return true;
    }
  }
  return false;
}

function restoreWindowState(saved: WindowState | undefined): WindowState {
  const width = Math.max(MIN_WIDTH, Number(saved?.width) || DEFAULT_WIDTH);
  const height = Math.max(MIN_HEIGHT, Number(saved?.height) || DEFAULT_HEIGHT);
  const isMaximized = Boolean(saved?.isMaximized);

  if (
    typeof saved?.x === "number" &&
    typeof saved?.y === "number" &&
    Number.isFinite(saved.x) &&
    Number.isFinite(saved.y) &&
    isBoundsVisibleOnAnyDisplay(saved.x, saved.y, width, height)
  ) {
    return {
      x: Math.round(saved.x),
      y: Math.round(saved.y),
      width: Math.round(width),
      height: Math.round(height),
      isMaximized,
    };
  }

  return { width: Math.round(width), height: Math.round(height), isMaximized };
}

function resolveViewerWindowBounds(
  saved: WindowState | undefined,
  openWindows: BrowserWindow[]
): WindowState {
  const width = Math.max(VIEWER_MIN_WIDTH, Math.round(Number(saved?.width) || VIEWER_DEFAULT_WIDTH));
  const height = Math.max(VIEWER_MIN_HEIGHT, Math.round(Number(saved?.height) || VIEWER_DEFAULT_HEIGHT));
  const isMaximized = Boolean(saved?.isMaximized);

  if (
    typeof saved?.x !== "number" ||
    typeof saved?.y !== "number" ||
    !Number.isFinite(saved.x) ||
    !Number.isFinite(saved.y)
  ) {
    return { width, height, isMaximized: false };
  }

  const savedX = Math.round(saved.x);
  const savedY = Math.round(saved.y);
  const matchedDisplay = screen.getAllDisplays().find((d) => {
    const wa = d.workArea;
    const overlapX = Math.min(savedX + width, wa.x + wa.width) - Math.max(savedX, wa.x);
    const overlapY = Math.min(savedY + height, wa.y + wa.height) - Math.max(savedY, wa.y);
    return overlapX >= 80 && overlapY >= 80;
  });

  if (!matchedDisplay) {
    return { width, height, isMaximized };
  }

  let x = savedX;
  let y = savedY;
  if (!isMaximized) {
    const wa = matchedDisplay.workArea;
    const openPositions = openWindows
      .filter((w) => !w.isDestroyed() && !w.isMaximized())
      .map((w) => w.getBounds());
    let tries = 0;
    while (tries < 10 && openPositions.some((p) => p.x === x && p.y === y)) {
      const nextX = x + 28;
      const nextY = y + 28;
      if (nextX + width <= wa.x + wa.width + 40 && nextY + height <= wa.y + wa.height + 40) {
        x = nextX;
        y = nextY;
        tries += 1;
      } else {
        break;
      }
    }
  }

  return { x, y, width, height, isMaximized };
}

function attachViewerBoundsPersistence(win: BrowserWindow): () => void {
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  const saveBounds = () => {
    if (win.isDestroyed() || win.isMinimized()) return;
    const b = win.getNormalBounds();
    saveSettings({
      viewerWindowBounds: {
        x: b.x,
        y: b.y,
        width: b.width,
        height: b.height,
        isMaximized: win.isMaximized(),
      },
    });
  };
  const scheduleSave = () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      saveBounds();
    }, 250);
  };
  win.on("resize", scheduleSave);
  win.on("move", scheduleSave);
  win.on("maximize", saveBounds);
  win.on("unmaximize", saveBounds);
  win.on("close", () => {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    saveBounds();
  });
  return () => {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
  };
}

function getDocumentMeta(docId: number): { id: number; filename: string; title: string | null; source_path: string } | null {
  try {
    return (
      withDb((db) =>
        db
          .prepare("SELECT id, filename, title, source_path FROM documents WHERE id = ?")
          .get(docId)
      ) as { id: number; filename: string; title: string | null; source_path: string } | undefined
    ) ?? null;
  } catch {
    return null;
  }
}

function openDocumentWindow(docId: number, page?: number): void {
  const safePage = page && Number.isInteger(page) && page >= 1 ? Math.trunc(page) : undefined;
  const existing = viewerWindows.get(docId);
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    existing.focus();
    if (safePage) {
      const target = `${serverUrl}/?viewerDocId=${encodeURIComponent(String(docId))}&viewerPage=${encodeURIComponent(String(safePage))}`;
      void existing.loadURL(target);
    }
    return;
  }

  const meta = getDocumentMeta(docId);
  const titleLabel = meta?.title || meta?.filename || `Document #${docId}`;
  const iconPath = resolveIconPath();
  const openWins = [
    ...Array.from(viewerWindows.values()),
    ...Array.from(pdfViewerWindows.values()),
  ];
  const bounds = resolveViewerWindowBounds(loadSettings().viewerWindowBounds, openWins);

  const win = new BrowserWindow({
    ...(bounds.x !== undefined && bounds.y !== undefined ? { x: bounds.x, y: bounds.y } : {}),
    width: bounds.width,
    height: bounds.height,
    minWidth: VIEWER_MIN_WIDTH,
    minHeight: VIEWER_MIN_HEIGHT,
    title: `${titleLabel} — HealthVault`,
    icon: iconPath,
    backgroundColor: "#f4f7f9",
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  applyWindowsTaskbarDetails(win);
  attachContextMenu(win);
  win.setAutoHideMenuBar(true);
  win.setMenuBarVisibility(false);

  if (bounds.isMaximized) {
    win.maximize();
  }

  const clearTimer = attachViewerBoundsPersistence(win);

  win.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith(serverUrl)) {
      event.preventDefault();
    }
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://") || url.startsWith("http://")) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  const qs = new URLSearchParams({ viewerDocId: String(docId) });
  if (safePage && safePage > 1) qs.set("viewerPage", String(safePage));
  void win.loadURL(`${serverUrl}/?${qs.toString()}`);

  win.on("closed", () => {
    clearTimer();
    if (viewerWindows.get(docId) === win) {
      viewerWindows.delete(docId);
    }
  });

  viewerWindows.set(docId, win);
}

function openNativePdfWindow(docId: number, page?: number): void {
  const safePage = page && Number.isInteger(page) && page >= 1 ? Math.trunc(page) : undefined;
  const baseUrl = `${serverUrl}/api/documents/${docId}/file`;
  const targetUrl = safePage ? `${baseUrl}#page=${safePage}` : baseUrl;

  const existing = pdfViewerWindows.get(docId);
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    if (safePage) {
      void existing.loadURL(targetUrl);
    }
    existing.focus();
    return;
  }

  const meta = getDocumentMeta(docId);
  const titleLabel = meta?.title || meta?.filename || `Document #${docId}`;
  const iconPath = resolveIconPath();
  const openWins = [
    ...Array.from(viewerWindows.values()),
    ...Array.from(pdfViewerWindows.values()),
  ];
  const bounds = resolveViewerWindowBounds(loadSettings().viewerWindowBounds, openWins);

  const win = new BrowserWindow({
    show: false,
    ...(bounds.x !== undefined && bounds.y !== undefined ? { x: bounds.x, y: bounds.y } : {}),
    width: bounds.width,
    height: bounds.height,
    minWidth: VIEWER_MIN_WIDTH,
    minHeight: VIEWER_MIN_HEIGHT,
    title: `${titleLabel} — HealthVault PDF`,
    icon: iconPath,
    backgroundColor: "#525659",
    webPreferences: {
      plugins: true,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  applyWindowsTaskbarDetails(win);
  win.setAutoHideMenuBar(true);
  win.setMenuBarVisibility(false);

  let shown = false;
  let fallbackShowTimer: ReturnType<typeof setTimeout> | null = null;
  const showWindow = () => {
    if (shown || win.isDestroyed()) return;
    shown = true;
    if (fallbackShowTimer) {
      clearTimeout(fallbackShowTimer);
      fallbackShowTimer = null;
    }
    if (bounds.isMaximized) {
      win.maximize();
    }
    win.show();
  };
  win.once("ready-to-show", showWindow);
  fallbackShowTimer = setTimeout(showWindow, 1500);

  const clearBoundsTimer = attachViewerBoundsPersistence(win);

  let retried = false;
  let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  const hasPdfExtensionFrame = () => {
    if (win.isDestroyed()) return false;
    try {
      return (win.webContents.mainFrame.framesInSubtree ?? []).some((f) =>
        f.url.startsWith("chrome-extension://")
      );
    } catch {
      return false;
    }
  };
  const recoverIfBlank = () => {
    if (win.isDestroyed() || hasPdfExtensionFrame()) return;
    if (!retried) {
      retried = true;
      win.webContents.reloadIgnoringCache();
      if (watchdogTimer) clearTimeout(watchdogTimer);
      watchdogTimer = setTimeout(recoverIfBlank, 2500);
      return;
    }
    if (watchdogTimer) {
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }
    win.close();
    openDocumentWindow(docId, safePage);
  };
  const armWatchdog = () => {
    if (watchdogTimer) clearTimeout(watchdogTimer);
    watchdogTimer = setTimeout(recoverIfBlank, 2500);
  };

  win.webContents.on("did-finish-load", armWatchdog);
  win.webContents.on("did-fail-load", (_ev, errorCode) => {
    if (errorCode === -3) return;
    recoverIfBlank();
  });
  win.webContents.on("render-process-gone", () => {
    recoverIfBlank();
  });
  win.on("page-title-updated", (e) => e.preventDefault());

  void win.loadURL(targetUrl).catch(() => {
    recoverIfBlank();
  });

  win.on("closed", () => {
    clearBoundsTimer();
    if (fallbackShowTimer) {
      clearTimeout(fallbackShowTimer);
      fallbackShowTimer = null;
    }
    if (watchdogTimer) {
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }
    if (pdfViewerWindows.get(docId) === win) {
      pdfViewerWindows.delete(docId);
    }
  });

  pdfViewerWindows.set(docId, win);
}

function closeAllViewerWindows(): void {
  for (const win of Array.from(viewerWindows.values())) {
    if (!win.isDestroyed()) win.close();
  }
  viewerWindows.clear();
  for (const win of Array.from(pdfViewerWindows.values())) {
    if (!win.isDestroyed()) win.close();
  }
  pdfViewerWindows.clear();
}

async function pickAndSwitchDatabase(): Promise<string | null> {
  if (!mainWindow || mainWindow.isDestroyed()) return null;
  const res = await dialog.showOpenDialog(mainWindow, {
    title: "Select HealthVault SQLite Database",
    defaultPath: path.dirname(getDbPath()),
    filters: [
      { name: "SQLite Databases", extensions: ["db", "sqlite", "sqlite3"] },
      { name: "All Files", extensions: ["*"] },
    ],
    properties: ["openFile"],
  });
  if (!res.canceled && res.filePaths[0]) {
    const nextDb = res.filePaths[0];
    setDbPath(nextDb);
    saveSettings({ dbPath: nextDb });
    closeAllViewerWindows();
    mainWindow.reload();
    return nextDb;
  }
  return null;
}

async function importPathsIntoVault(rawPaths: string[]) {
  const expanded = expandPathsForImport(rawPaths);
  const encrypted = isVaultEncrypted();

  if (!encrypted) {
    const pdfs: string[] = [];
    const nonPdfErrors: Array<{ filename: string; status: "error"; error?: string }> = [];
    for (const fp of expanded) {
      if (path.extname(fp).toLowerCase() === ".pdf") {
        pdfs.push(fp);
      } else {
        nonPdfErrors.push({
          filename: path.basename(fp),
          status: "error",
          error: "Only PDF files are supported in legacy plaintext mode",
        });
      }
    }
    const base =
      pdfs.length > 0
        ? importPdfPaths(pdfs, "manual")
        : { imported: [], duplicates: [], errors: [] };
    return {
      imported: base.imported,
      duplicates: base.duplicates,
      errors: [...base.errors, ...nonPdfErrors],
      healthImports: [],
    };
  }

  const imported: Array<{
    filename: string;
    status: "imported";
    sha256?: string;
    docId?: number;
    needsVisionOcr?: boolean;
    title?: string;
    category?: string;
    docType?: string;
    provider?: string | null;
    facility?: string | null;
    docDate?: string | null;
  }> = [];
  const duplicates: Array<{
    filename: string;
    status: "duplicate";
    sha256?: string;
    existingDocId?: number;
    existingFilename?: string;
  }> = [];
  const errors: Array<{ filename: string; status: "error"; error?: string }> = [];
  const healthImports: Array<Awaited<ReturnType<typeof importHealthDataFile>>> = [];

  for (const fp of expanded) {
    const ext = path.extname(fp).toLowerCase();
    if (ext === ".zip" || ext === ".csv") {
      try {
        const healthRes = await importHealthDataFile(fp);
        healthImports.push(healthRes);
      } catch (err) {
        errors.push({
          filename: path.basename(fp),
          status: "error",
          error: err instanceof Error ? err.message : String(err),
        });
      }
      continue;
    }

    try {
      const buf = fs.readFileSync(fp);
      const r = await importFileIntoEncryptedVault(path.basename(fp), buf);
      if (r.status === "imported") {
        imported.push({
          filename: r.filename,
          status: "imported",
          sha256: r.sha256,
          docId: r.docId,
          needsVisionOcr: r.needsVisionOcr,
          title: r.title,
          category: r.category,
          docType: r.docType,
          provider: r.provider,
          facility: r.facility,
          docDate: r.docDate,
        });
      } else if (r.status === "duplicate") {
        duplicates.push({
          filename: r.filename,
          status: "duplicate",
          sha256: r.sha256,
          existingDocId: r.existingDocId,
          existingFilename: r.existingFilename,
        });
      } else {
        errors.push({ filename: r.filename, status: "error", error: r.error });
      }
    } catch (err) {
      errors.push({
        filename: path.basename(fp),
        status: "error",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { imported, duplicates, errors, healthImports };
}

async function pickAndImportPdfs() {
  if (!mainWindow || mainWindow.isDestroyed()) return null;
  const encrypted = isVaultEncrypted();
  const res = await dialog.showOpenDialog(mainWindow, {
    title: encrypted ? "Import Files into Encrypted HealthVault" : "Import Medical PDFs into HealthVault",
    filters: encrypted
      ? [
          {
            name: "Health Records, Imaging & Apple Health",
            extensions: [
              "pdf",
              "docx",
              "txt",
              "md",
              "7z",
              "png",
              "jpg",
              "jpeg",
              "webp",
              "tif",
              "tiff",
              "bmp",
              "zip",
              "csv",
            ],
          },
          { name: "All Files", extensions: ["*"] },
        ]
      : [{ name: "PDF Documents", extensions: ["pdf"] }],
    properties: ["openFile", "multiSelections"],
  });
  if (res.canceled || res.filePaths.length === 0) return null;
  return importPathsIntoVault(res.filePaths);
}

function registerIpcHandlers(): void {
  ipcMain.handle("vault:pickDatabase", () => pickAndSwitchDatabase());

  ipcMain.handle("vault:pickVaultPath", async (_ev, mode: "open" | "create") => {
    if (!mainWindow || mainWindow.isDestroyed()) return null;
    if (mode === "create") {
      const res = await dialog.showSaveDialog(mainWindow, {
        title: "Choose Encrypted HealthVault Path",
        defaultPath: path.join(path.dirname(getDbPath()), "health-vault.db"),
        filters: [{ name: "HealthVault Database", extensions: ["db", "sqlite"] }],
      });
      return res.canceled ? null : res.filePath || null;
    }
    const res = await dialog.showOpenDialog(mainWindow, {
      title: "Select HealthVault Database",
      defaultPath: path.dirname(getDbPath()),
      filters: [
        { name: "SQLite Databases", extensions: ["db", "sqlite", "sqlite3"] },
        { name: "All Files", extensions: ["*"] },
      ],
      properties: ["openFile"],
    });
    return res.canceled ? null : res.filePaths[0] || null;
  });

  ipcMain.handle("vault:pickBackupFolder", async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return null;
    const res = await dialog.showOpenDialog(mainWindow, {
      title: "Choose Secondary Encrypted Backup Folder",
      properties: ["openDirectory", "createDirectory"],
    });
    return res.canceled ? null : res.filePaths[0] || null;
  });

  ipcMain.handle("vault:exportAllZip", async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return null;
    const stamp = new Date().toISOString().slice(0, 10);
    const res = await dialog.showSaveDialog(mainWindow, {
      title: "Export Decrypted HealthVault Documents (ZIP)",
      defaultPath: `health-vault-export-${stamp}.zip`,
      filters: [{ name: "ZIP Archive", extensions: ["zip"] }],
    });
    if (res.canceled || !res.filePath) return null;
    const result = exportVaultDocumentsAsZip(res.filePath);
    return { path: res.filePath, ...result };
  });

  ipcMain.handle("vault:importAppleHealth", async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return { cancelled: true };
    const res = await dialog.showOpenDialog(mainWindow, {
      title: "Import Apple Health export.zip or Running CSV",
      filters: [
        { name: "Apple Health & Running Exports", extensions: ["zip", "csv"] },
        { name: "All Files", extensions: ["*"] },
      ],
      properties: ["openFile"],
    });
    if (res.canceled || !res.filePaths[0]) return { cancelled: true };
    const result = await importHealthDataFile(res.filePaths[0]);
    return { cancelled: false, result };
  });

  ipcMain.handle("vault:importAppleHealthPath", async (_ev, rawPath: string) => {
    if (typeof rawPath !== "string" || !rawPath.trim()) {
      throw new Error("Invalid file path.");
    }
    const resolved = path.resolve(rawPath);
    const ext = path.extname(resolved).toLowerCase();
    if (ext !== ".zip" && ext !== ".csv") {
      throw new Error(`Unsupported Apple Health / Running file type: ${ext || "(none)"}`);
    }
    if (!fs.existsSync(resolved)) {
      throw new Error(`File not found: ${resolved}`);
    }
    return await importHealthDataFile(resolved);
  });

  ipcMain.handle("vault:trashLooseFiles", async (_ev, rawPaths: string[]) => {
    const allowed = getAllowedCleanupPaths(getSecondaryBackupDir());
    const moved: Array<{ path: string; sizeBytes: number }> = [];
    const failed: Array<{ path: string; error: string }> = [];
    let totalBytesFreed = 0;

    const getSize = (target: string): number => {
      try {
        const st = fs.statSync(target);
        if (st.isFile()) return st.size;
        let sum = 0;
        for (const ent of fs.readdirSync(target, { withFileTypes: true })) {
          sum += getSize(path.join(target, ent.name));
        }
        return sum;
      } catch {
        return 0;
      }
    };

    const requested = Array.isArray(rawPaths) ? rawPaths : [];
    for (const raw of requested) {
      if (typeof raw !== "string" || !raw.trim()) continue;
      const resolved = path.resolve(raw);
      if (!allowed.has(resolved.toLowerCase())) {
        failed.push({ path: resolved, error: "Skipped: file was not in the SHA-256 verified cleanup list." });
        continue;
      }
      if (!fs.existsSync(resolved)) continue;
      try {
        const sizeBytes = getSize(resolved);
        await shell.trashItem(resolved);
        moved.push({ path: resolved, sizeBytes });
        totalBytesFreed += sizeBytes;
      } catch (err) {
        failed.push({ path: resolved, error: err instanceof Error ? err.message : String(err) });
      }
    }

    return { moved, failed, totalBytesFreed };
  });

  ipcMain.handle("vault:revealDatabase", () => {
    const db = getDbPath();
    if (fs.existsSync(db)) {
      shell.showItemInFolder(db);
      return true;
    }
    return false;
  });

  ipcMain.handle("docs:reveal", (_ev, docId: number) => {
    const meta = getDocumentMeta(Number(docId));
    if (meta?.source_path && fs.existsSync(meta.source_path)) {
      shell.showItemInFolder(meta.source_path);
      return true;
    }
    return false;
  });

  ipcMain.handle("vault:openArchiveFolder", async (_ev, docId: number) => {
    try {
      const folder = getImagingFolderForDocument(Number(docId));
      if (!folder || !fs.existsSync(folder)) return false;
      await shell.openPath(folder);
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle("window:openDocument", (_ev, docId: number, page?: number) => {
    openDocumentWindow(Number(docId), page);
  });

  ipcMain.handle("window:openNativePdf", (_ev, docId: number, page?: number) => {
    openNativePdfWindow(Number(docId), page);
  });

  ipcMain.handle("import:pickPdfs", () => pickAndImportPdfs());
  ipcMain.handle("import:importPaths", (_ev, rawPaths: string[]) =>
    importPathsIntoVault(Array.isArray(rawPaths) ? rawPaths : [])
  );
}

function buildMenu(): void {
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: "File",
      submenu: [
        {
          label: "Open health.db...",
          accelerator: "CmdOrCtrl+O",
          click: () => {
            void pickAndSwitchDatabase();
          },
        },
        {
          label: "Import PDFs...",
          accelerator: "CmdOrCtrl+I",
          click: async () => {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            const summary = await pickAndImportPdfs();
            if (!summary) return;
            void mainWindow.webContents.executeJavaScript(
              `window.dispatchEvent(new CustomEvent("healthvault-import-result", { detail: ${JSON.stringify(summary)} }))`
            );
          },
        },
        {
          label: "Sync New Data Now",
          accelerator: "CmdOrCtrl+Shift+S",
          click: () => {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            void mainWindow.webContents.executeJavaScript(
              `window.dispatchEvent(new CustomEvent("healthvault-sync"))`
            );
          },
        },
        {
          label: "Show Database in Explorer",
          click: () => {
            const db = getDbPath();
            if (fs.existsSync(db)) {
              shell.showItemInFolder(db);
            }
          },
        },
        { type: "separator" },
        { role: "reload" },
        { role: "quit" },
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: "View",
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function parseTestSaveBounds(argv: string[]): { x: number; y: number; width: number; height: number } | null {
  const arg = argv.find((a) => a.startsWith("--test-save-bounds="));
  if (!arg) return null;
  const parts = arg.slice("--test-save-bounds=".length).split(",").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  return { x: parts[0], y: parts[1], width: parts[2], height: parts[3] };
}

async function createMainWindow(
  isSmokeTest: boolean,
  testSaveBounds: { x: number; y: number; width: number; height: number } | null
): Promise<void> {
  const settings = loadSettings();
  const savedDb = settings.dbPath && fs.existsSync(settings.dbPath) ? settings.dbPath : undefined;
  const running = await startServer({
    host: "127.0.0.1",
    port: 0,
    dbPath: savedDb,
    dataDir: app.getPath("userData"),
    secretProtector: {
      isAvailable: () => safeStorage.isEncryptionAvailable(),
      encrypt: (plain) => safeStorage.encryptString(plain).toString("base64"),
      decrypt: (encrypted) => safeStorage.decryptString(Buffer.from(encrypted, "base64")),
    },
  });
  apiServer = running.server;
  serverUrl = running.url;

  configureVaultHooks({
    onVaultOpened: (dbPath) => {
      saveSettings({ dbPath });
    },
    onVaultLocked: () => {
      closeAllViewerWindows();
      cleanupEphemeralImaging();
    },
  });

  if (isSmokeTest) {
    const smokeDb = savedDb || DEFAULT_LEGACY_DB_PATH;
    if (fs.existsSync(smokeDb) && isPlaintextSqliteFile(smokeDb)) {
      openPlaintextVault(smokeDb);
    }
  }

  buildMenu();
  registerIpcHandlers();

  const iconPath = resolveIconPath();
  const initial = restoreWindowState(settings.windowState);

  mainWindow = new BrowserWindow({
    x: initial.x,
    y: initial.y,
    width: initial.width,
    height: initial.height,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    show: !isSmokeTest,
    title: "HealthVault",
    backgroundColor: "#f4f7f9",
    icon: iconPath,
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  applyWindowsTaskbarDetails(mainWindow);
  attachContextMenu(mainWindow);
  mainWindow.setAutoHideMenuBar(true);
  mainWindow.setMenuBarVisibility(false);

  if (initial.isMaximized && !isSmokeTest) {
    mainWindow.maximize();
  }

  let lastNormalBounds = mainWindow.getNormalBounds();
  let saveTimer: ReturnType<typeof setTimeout> | null = null;

  const persistCurrentWindowState = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (isSmokeTest && !testSaveBounds) return;
    if (!mainWindow.isMaximized() && !mainWindow.isMinimized()) {
      lastNormalBounds = mainWindow.getNormalBounds();
    }
    saveSettings({
      windowState: {
        x: lastNormalBounds.x,
        y: lastNormalBounds.y,
        width: lastNormalBounds.width,
        height: lastNormalBounds.height,
        isMaximized: mainWindow.isMaximized(),
      },
    });
  };

  const scheduleSave = () => {
    if (isSmokeTest) return;
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isMaximized() && !mainWindow.isMinimized()) {
      lastNormalBounds = mainWindow.getNormalBounds();
    }
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(persistCurrentWindowState, 250);
  };

  mainWindow.on("resize", scheduleSave);
  mainWindow.on("move", scheduleSave);
  mainWindow.on("maximize", scheduleSave);
  mainWindow.on("unmaximize", scheduleSave);
  mainWindow.on("close", () => {
    if (saveTimer) clearTimeout(saveTimer);
    persistCurrentWindowState();
  });

  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith(serverUrl)) {
      event.preventDefault();
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(serverUrl)) {
      const fileMatch = /\/api\/documents\/(\d+)\/file/.exec(url);
      if (fileMatch) {
        openNativePdfWindow(Number(fileMatch[1]));
        return { action: "deny" };
      }
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          width: 1024,
          height: 800,
          title: "HealthVault — Document Viewer",
          icon: iconPath,
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
      };
    }
    void shell.openExternal(url);
    return { action: "deny" };
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  await mainWindow.loadURL(serverUrl);

  if (isSmokeTest) {
    if (testSaveBounds) {
      mainWindow.setBounds(testSaveBounds);
      lastNormalBounds = mainWindow.getNormalBounds();
      persistCurrentWindowState();
    }
    const deadline = Date.now() + 8000;
    let kpis: string[] = [];
    let hasBridge = false;
    while (Date.now() < deadline) {
      const res = (await mainWindow.webContents.executeJavaScript(
        `({ kpis: Array.from(document.querySelectorAll('.kpi-value')).map(el => el.textContent?.trim() || ''), hasBridge: Boolean(window.healthVault && window.healthVault.isElectron) })`
      )) as { kpis: string[]; hasBridge: boolean };
      kpis = res.kpis;
      hasBridge = res.hasBridge;
      if (kpis.length >= 4 && kpis.every((v) => v.length > 0)) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    if (kpis.length < 4 || !kpis.every((v) => v.length > 0) || !hasBridge) {
      console.error("ELECTRON_SMOKE_FAIL:", { kpis, hasBridge });
      app.exit(1);
      return;
    }
    console.log(
      "ELECTRON_SMOKE_OK",
      JSON.stringify({
        url: serverUrl,
        title: mainWindow.getTitle(),
        icon: iconPath ?? null,
        bounds: mainWindow.getBounds(),
        hasBridge,
        kpis,
      })
    );
    app.quit();
  }
}

app.setAppUserModelId("com.healthvault.desktop");

app.whenReady().then(() => {
  const isSmokeTest = process.argv.includes("--smoke-test");
  const testSaveBounds = parseTestSaveBounds(process.argv);
  createMainWindow(isSmokeTest, testSaveBounds).catch((err) => {
    console.error("Failed to launch HealthVault Electron:", err);
    app.exit(1);
  });
});

app.on("before-quit", () => {
  closeAllViewerWindows();
  closeVault();
  cleanupEphemeralImaging();
  if (apiServer) {
    apiServer.close();
    apiServer = null;
  }
});

app.on("window-all-closed", () => {
  app.quit();
});
