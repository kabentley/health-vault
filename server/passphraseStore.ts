import fs from "node:fs";
import path from "node:path";
import { getDataDir, getSecretProtector } from "./aiSettings.js";

function normalizeDbKey(dbPath: string): string {
  return path.resolve(dbPath).toLowerCase();
}

function storeFilePath(): string {
  return path.join(getDataDir(), "saved-passphrases.json");
}

function readMap(): Record<string, string> {
  try {
    const file = storeFilePath();
    if (!fs.existsSync(file)) return {};
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string" && v.length > 0) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function writeMap(map: Record<string, string>): void {
  const file = storeFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(map, null, 2), "utf8");
}

/**
 * Stores vault passphrases locally encrypted via Windows DPAPI (Electron safeStorage).
 * Saved ONLY in the user's local AppData folder — never in plaintext and never in Dropbox.
 */
export function canRememberPassphrase(): boolean {
  try {
    return Boolean(getSecretProtector()?.isAvailable());
  } catch {
    return false;
  }
}

export function hasSavedPassphrase(dbPath: string): boolean {
  if (!canRememberPassphrase()) return false;
  const map = readMap();
  return Boolean(map[normalizeDbKey(dbPath)]);
}

export function getSavedPassphrase(dbPath: string): string | null {
  const protector = getSecretProtector();
  if (!protector?.isAvailable()) return null;
  const map = readMap();
  const encoded = map[normalizeDbKey(dbPath)];
  if (!encoded) return null;
  try {
    return protector.decrypt(encoded);
  } catch {
    return null;
  }
}

export function savePassphrase(dbPath: string, passphrase: string): void {
  const protector = getSecretProtector();
  if (!protector?.isAvailable()) {
    throw new Error("OS-level secure storage (DPAPI) is not available on this system.");
  }
  const encrypted = protector.encrypt(passphrase);
  const map = readMap();
  map[normalizeDbKey(dbPath)] = encrypted;
  writeMap(map);
}

export function forgetSavedPassphrase(dbPath: string): void {
  const map = readMap();
  const key = normalizeDbKey(dbPath);
  if (!(key in map)) return;
  delete map[key];
  writeMap(map);
}
