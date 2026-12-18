import { app, BrowserWindow, dialog, Menu, shell } from "electron";
import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import { getDbPath, setDbPath } from "../server/db.js";
import { startServer } from "../server/index.js";

let mainWindow: BrowserWindow | null = null;
let apiServer: http.Server | null = null;
let serverUrl = "";

function settingsPath(): string {
  return path.join(app.getPath("userData"), "settings.json");
}

function loadSavedDbPath(): string | undefined {
  try {
    const raw = fs.readFileSync(settingsPath(), "utf-8");
    const parsed = JSON.parse(raw) as { dbPath?: string };
    if (parsed.dbPath && fs.existsSync(parsed.dbPath)) {
      return parsed.dbPath;
    }
  } catch {
    // Ignore missing or invalid settings file
  }
  return undefined;
}

function saveDbPath(dbPath: string): void {
  try {
    fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
    fs.writeFileSync(settingsPath(), JSON.stringify({ dbPath }, null, 2), "utf-8");
  } catch (err) {
    console.error("Failed to persist settings.json:", err);
  }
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
              saveDbPath(nextDb);
              mainWindow.reload();
            }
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

async function createMainWindow(isSmokeTest: boolean): Promise<void> {
  const savedDb = loadSavedDbPath();
  const running = await startServer({
    host: "127.0.0.1",
    port: 0,
    dbPath: savedDb,
  });
  apiServer = running.server;
  serverUrl = running.url;

  buildMenu();

  mainWindow = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 960,
    minHeight: 640,
    show: !isSmokeTest,
    title: "HealthVault",
    backgroundColor: "#f4f7f9",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(serverUrl)) {
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          width: 1024,
          height: 800,
          title: "HealthVault — Document Viewer",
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
    console.log("ELECTRON_SMOKE_OK", JSON.stringify({ url: serverUrl, title: mainWindow.getTitle(), kpis }));
    app.quit();
  }
}

app.whenReady().then(() => {
  const isSmokeTest = process.argv.includes("--smoke-test");
  createMainWindow(isSmokeTest).catch((err) => {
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
