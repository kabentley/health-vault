import { app, BrowserWindow, dialog, Menu, screen, shell } from "electron";
import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getDbPath, setDbPath } from "../server/db.js";
import { importPdfPaths } from "../server/importPdf.js";
import { startServer } from "../server/index.js";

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
}

const DEFAULT_WIDTH = 1360;
const DEFAULT_HEIGHT = 880;
const MIN_WIDTH = 960;
const MIN_HEIGHT = 640;

let mainWindow: BrowserWindow | null = null;
let apiServer: http.Server | null = null;
let serverUrl = "";

function settingsPath(): string {
  return path.join(app.getPath("userData"), "settings.json");
}

function resolveIconPath(): string | undefined {
  const ico = path.resolve(__dirname, "..", "..", "assets", "healthvault.ico");
  if (fs.existsSync(ico)) return ico;
  const png = path.resolve(__dirname, "..", "..", "assets", "icon.png");
  if (fs.existsSync(png)) return png;
  return undefined;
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
    if (overlapW >= 100 && overlapH >= 80) {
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
    return { x: Math.round(saved.x), y: Math.round(saved.y), width: Math.round(width), height: Math.round(height), isMaximized };
  }

  return { width: Math.round(width), height: Math.round(height), isMaximized };
}

function buildMenu(): void {
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: "File",
      submenu: [
        {
          label: "Open health.db...",
          accelerator: "CmdOrCtrl+O",
          click: async () => {
            if (!mainWindow) return;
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
              mainWindow.reload();
            }
          },
        },
        {
          label: "Import PDFs...",
          accelerator: "CmdOrCtrl+I",
          click: async () => {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            const res = await dialog.showOpenDialog(mainWindow, {
              title: "Import Medical PDFs into HealthVault",
              filters: [{ name: "PDF Documents", extensions: ["pdf"] }],
              properties: ["openFile", "multiSelections"],
            });
            if (res.canceled || res.filePaths.length === 0) return;
            const summary = importPdfPaths(res.filePaths, "manual");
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
        { role: "copy" },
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

async function createMainWindow(isSmokeTest: boolean, testSaveBounds: { x: number; y: number; width: number; height: number } | null): Promise<void> {
  const settings = loadSettings();
  const savedDb = settings.dbPath && fs.existsSync(settings.dbPath) ? settings.dbPath : undefined;
  const running = await startServer({
    host: "127.0.0.1",
    port: 0,
    dbPath: savedDb,
  });
  apiServer = running.server;
  serverUrl = running.url;

  buildMenu();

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
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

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
    while (Date.now() < deadline) {
      kpis = (await mainWindow.webContents.executeJavaScript(
        `Array.from(document.querySelectorAll('.kpi-value')).map(el => el.textContent?.trim() || '')`
      )) as string[];
      if (kpis.length >= 4 && kpis.every((v) => v.length > 0)) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    if (kpis.length < 4 || !kpis.every((v) => v.length > 0)) {
      console.error("ELECTRON_SMOKE_FAIL: KPI values did not render", kpis);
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
  if (apiServer) {
    apiServer.close();
    apiServer = null;
  }
});

app.on("window-all-closed", () => {
  app.quit();
});
