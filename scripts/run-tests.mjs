import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const electronPath = path.join(rootDir, "node_modules/electron/dist/electron.exe");
const vitestPath = path.join(rootDir, "node_modules/vitest/vitest.mjs");

const args = [vitestPath, "run", ...process.argv.slice(2)];

const child = spawn(electronPath, args, {
  cwd: rootDir,
  stdio: "inherit",
  env: {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
  },
});

child.on("exit", (code) => {
  process.exit(code ?? 1);
});
child.on("error", (err) => {
  console.error("Failed to launch test runner:", err);
  process.exit(1);
});
