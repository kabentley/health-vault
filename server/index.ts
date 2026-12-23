import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { configureAiSettingsStore, type SecretProtector } from "./aiSettings.js";
import { getDbPath, setDbPath } from "./db.js";
import { handleApiRequest } from "./routes.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DIST_DIR = path.resolve(__dirname, "..", "..", "dist");

const STATIC_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
};

function serveStatic(distDir: string, res: http.ServerResponse, pathname: string): void {
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const resolved = path.resolve(distDir, rel);
  if (!resolved.startsWith(distDir)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  let target = resolved;
  if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
    target = path.join(distDir, "index.html");
  }
  if (!fs.existsSync(target)) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Frontend not built yet. Run 'npm run build'.");
    return;
  }

  const ext = path.extname(target).toLowerCase();
  res.writeHead(200, { "Content-Type": STATIC_MIME[ext] || "application/octet-stream" });
  fs.createReadStream(target).pipe(res);
}

export interface StartServerOptions {
  host?: string;
  port?: number;
  dbPath?: string;
  distDir?: string;
  dataDir?: string;
  secretProtector?: SecretProtector;
}

export interface RunningServer {
  server: http.Server;
  url: string;
  port: number;
}

export function startServer(options: StartServerOptions = {}): Promise<RunningServer> {
  const host = options.host || "127.0.0.1";
  const port = options.port ?? Number(process.env.PORT || 4321);
  const distDir = options.distDir || DEFAULT_DIST_DIR;
  if (options.dbPath) {
    setDbPath(options.dbPath);
  }
  if (options.dataDir || options.secretProtector) {
    configureAiSettingsStore({
      dataDir: options.dataDir,
      secretProtector: options.secretProtector,
    });
  }

  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url || "/", `http://${host}:${port || 80}`);
      if (handleApiRequest(req, res, url)) return;
      serveStatic(distDir, res, url.pathname);
    });

    server.once("error", reject);
    server.listen(port, host, () => {
      const addr = server.address() as AddressInfo;
      const actualPort = addr.port;
      resolve({
        server,
        port: actualPort,
        url: `http://${host}:${actualPort}`,
      });
    });
  });
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  startServer()
    .then(({ url }) => {
      console.log(`HealthVault Web running at ${url}`);
      console.log(`Reading SQLite (read-only): ${getDbPath()}`);
    })
    .catch((err) => {
      console.error("Failed to start HealthVault server:", err);
      process.exit(1);
    });
}
