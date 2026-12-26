import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isVaultEncrypted, isVaultOpen, withDb, withWriteDb } from "./db.js";

export type AiProvider = "ollama" | "gemini" | "openai" | "anthropic";

export interface AiSettings {
  provider: AiProvider;
  geminiApiKey: string;
  geminiModel: string;
  openaiApiKey: string;
  openaiModel: string;
  openaiExtractModel: string;
  anthropicApiKey: string;
  anthropicModel: string;
  ollamaBaseUrl: string;
  ollamaModel: string;
  piiMaskingEnabled: boolean;
  piiStrictMode: boolean;
  protectedNames: string[];
}

export interface AiSettingsPublic {
  provider: AiProvider;
  hasGeminiKey: boolean;
  geminiKeyPreview: string;
  geminiModel: string;
  hasOpenaiKey: boolean;
  openaiKeyPreview: string;
  openaiModel: string;
  openaiExtractModel: string;
  hasAnthropicKey: boolean;
  anthropicKeyPreview: string;
  anthropicModel: string;
  ollamaBaseUrl: string;
  ollamaModel: string;
  piiMaskingEnabled: boolean;
  piiStrictMode: boolean;
  protectedNames: string[];
  keysEncryptedWithOs: boolean;
  keysStoredInVault: boolean;
}

export const DEFAULT_AI_SETTINGS: AiSettings = {
  provider: "openai",
  geminiApiKey: "",
  geminiModel: "gemini-2.5-flash",
  openaiApiKey: "",
  openaiModel: "gpt-4.1",
  openaiExtractModel: "gpt-4.1-mini",
  anthropicApiKey: "",
  anthropicModel: "claude-sonnet-4-6",
  ollamaBaseUrl: "http://127.0.0.1:11434",
  ollamaModel: "qwen3.5:latest",
  piiMaskingEnabled: true,
  piiStrictMode: true,
  protectedNames: [],
};

export interface SecretProtector {
  isAvailable(): boolean;
  encrypt(plain: string): string;
  decrypt(encrypted: string): string;
}

interface AiSettingsStoreConfig {
  dataDir: string;
  secretProtector?: SecretProtector;
}

const ENC_PREFIX = "enc:";
const VALID_PROVIDERS = new Set<AiProvider>(["ollama", "gemini", "openai", "anthropic"]);
const VAULT_META_AI_KEY = "ai_settings_json";

function useEncryptedVaultMeta(): boolean {
  return isVaultOpen() && isVaultEncrypted();
}

let storeConfig: AiSettingsStoreConfig = {
  dataDir: process.env.HEALTH_VAULT_DATA_DIR || path.join(os.homedir(), ".healthvault"),
};

export function configureAiSettingsStore(opts: Partial<AiSettingsStoreConfig>): void {
  storeConfig = {
    dataDir: opts.dataDir || storeConfig.dataDir,
    secretProtector: opts.secretProtector ?? storeConfig.secretProtector,
  };
}

export function getDataDir(): string {
  return storeConfig.dataDir;
}

export function getSecretProtector(): SecretProtector | undefined {
  return storeConfig.secretProtector;
}

export function getAiSettingsPath(): string {
  return path.join(storeConfig.dataDir, "ai-settings.json");
}

export function maskKeyPreview(key: string): string {
  const trimmed = key.trim();
  if (!trimmed) return "";
  if (trimmed.length <= 8) return "••••••••";
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

function canProtectSecrets(): boolean {
  try {
    return Boolean(storeConfig.secretProtector?.isAvailable());
  } catch {
    return false;
  }
}

function encodeSecret(plain: string): string {
  const trimmed = plain.trim();
  if (!trimmed) return "";
  if (canProtectSecrets() && storeConfig.secretProtector) {
    return `${ENC_PREFIX}${storeConfig.secretProtector.encrypt(trimmed)}`;
  }
  return trimmed;
}

function decodeSecret(stored: unknown): string {
  if (typeof stored !== "string" || !stored.trim()) return "";
  if (stored.startsWith(ENC_PREFIX)) {
    const payload = stored.slice(ENC_PREFIX.length);
    if (!storeConfig.secretProtector || !canProtectSecrets()) return "";
    try {
      return storeConfig.secretProtector.decrypt(payload);
    } catch {
      return "";
    }
  }
  return stored;
}

function sanitizeProvider(raw: unknown): AiProvider {
  if (typeof raw === "string" && VALID_PROVIDERS.has(raw as AiProvider)) {
    return raw as AiProvider;
  }
  return DEFAULT_AI_SETTINGS.provider;
}

function cleanStr(raw: unknown, fallback: string): string {
  return typeof raw === "string" && raw.trim() ? raw.trim() : fallback;
}

function normalizeProtectedNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function normalizeAiSettings(raw: Record<string, unknown>, decodeSecrets: boolean): AiSettings {
  const readKey = (v: unknown): string => {
    if (decodeSecrets) return decodeSecret(v);
    return typeof v === "string" ? v.trim() : "";
  };
  return {
    provider: sanitizeProvider(raw.provider),
    geminiApiKey: readKey(raw.geminiApiKey),
    geminiModel: cleanStr(raw.geminiModel, DEFAULT_AI_SETTINGS.geminiModel),
    openaiApiKey: readKey(raw.openaiApiKey),
    openaiModel: cleanStr(raw.openaiModel, DEFAULT_AI_SETTINGS.openaiModel),
    openaiExtractModel: cleanStr(raw.openaiExtractModel, DEFAULT_AI_SETTINGS.openaiExtractModel),
    anthropicApiKey: readKey(raw.anthropicApiKey),
    anthropicModel: cleanStr(raw.anthropicModel, DEFAULT_AI_SETTINGS.anthropicModel),
    ollamaBaseUrl: cleanStr(raw.ollamaBaseUrl, DEFAULT_AI_SETTINGS.ollamaBaseUrl).replace(/\/+$/, ""),
    ollamaModel: cleanStr(raw.ollamaModel, DEFAULT_AI_SETTINGS.ollamaModel),
    piiMaskingEnabled:
      typeof raw.piiMaskingEnabled === "boolean"
        ? raw.piiMaskingEnabled
        : DEFAULT_AI_SETTINGS.piiMaskingEnabled,
    piiStrictMode:
      typeof raw.piiStrictMode === "boolean" ? raw.piiStrictMode : DEFAULT_AI_SETTINGS.piiStrictMode,
    protectedNames: normalizeProtectedNames(raw.protectedNames),
  };
}

function readAiSettingsFromFile(): AiSettings | null {
  const filePath = getAiSettingsPath();
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf-8")) as Record<string, unknown>;
    return normalizeAiSettings(raw, true);
  } catch {
    return null;
  }
}

function writeAiSettingsToVault(settings: AiSettings): void {
  withWriteDb((db) => {
    db.exec("CREATE TABLE IF NOT EXISTS vault_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);");
    db.prepare(
      "INSERT INTO vault_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(VAULT_META_AI_KEY, JSON.stringify(settings));
  });
}

export function readAiSettings(): AiSettings {
  if (useEncryptedVaultMeta()) {
    let rawMeta: string | null = null;
    try {
      rawMeta = withDb((db) => {
        const row = db
          .prepare("SELECT value FROM vault_meta WHERE key = ?")
          .get(VAULT_META_AI_KEY) as { value?: string } | undefined;
        return typeof row?.value === "string" ? row.value : null;
      });
    } catch {
      rawMeta = null;
    }
    if (rawMeta) {
      try {
        return normalizeAiSettings(JSON.parse(rawMeta) as Record<string, unknown>, false);
      } catch {
        return { ...DEFAULT_AI_SETTINGS };
      }
    }
    // One-time migration from legacy local ai-settings.json into encrypted vault_meta
    const legacy = readAiSettingsFromFile();
    if (legacy) {
      try {
        writeAiSettingsToVault(legacy);
      } catch {
        // return legacy settings even if write fails
      }
      return legacy;
    }
    return { ...DEFAULT_AI_SETTINGS };
  }

  return readAiSettingsFromFile() ?? { ...DEFAULT_AI_SETTINGS };
}

export function toPublicAiSettings(s: AiSettings): AiSettingsPublic {
  const inVault = useEncryptedVaultMeta();
  return {
    provider: s.provider,
    hasGeminiKey: Boolean(s.geminiApiKey.trim()),
    geminiKeyPreview: maskKeyPreview(s.geminiApiKey),
    geminiModel: s.geminiModel,
    hasOpenaiKey: Boolean(s.openaiApiKey.trim()),
    openaiKeyPreview: maskKeyPreview(s.openaiApiKey),
    openaiModel: s.openaiModel,
    openaiExtractModel: s.openaiExtractModel,
    hasAnthropicKey: Boolean(s.anthropicApiKey.trim()),
    anthropicKeyPreview: maskKeyPreview(s.anthropicApiKey),
    anthropicModel: s.anthropicModel,
    ollamaBaseUrl: s.ollamaBaseUrl,
    ollamaModel: s.ollamaModel,
    piiMaskingEnabled: s.piiMaskingEnabled,
    piiStrictMode: s.piiStrictMode,
    protectedNames: s.protectedNames,
    keysEncryptedWithOs: inVault || canProtectSecrets(),
    keysStoredInVault: inVault,
  };
}

export function readAiSettingsPublic(): AiSettingsPublic {
  return toPublicAiSettings(readAiSettings());
}

export function saveAiSettings(patch: Partial<AiSettings>): AiSettingsPublic {
  const current = readAiSettings();
  const next: AiSettings = {
    provider: patch.provider !== undefined ? sanitizeProvider(patch.provider) : current.provider,
    geminiApiKey:
      typeof patch.geminiApiKey === "string"
        ? patch.geminiApiKey.trim()
        : current.geminiApiKey,
    geminiModel:
      typeof patch.geminiModel === "string"
        ? cleanStr(patch.geminiModel, DEFAULT_AI_SETTINGS.geminiModel)
        : current.geminiModel,
    openaiApiKey:
      typeof patch.openaiApiKey === "string"
        ? patch.openaiApiKey.trim()
        : current.openaiApiKey,
    openaiModel:
      typeof patch.openaiModel === "string"
        ? cleanStr(patch.openaiModel, DEFAULT_AI_SETTINGS.openaiModel)
        : current.openaiModel,
    openaiExtractModel:
      typeof patch.openaiExtractModel === "string"
        ? cleanStr(patch.openaiExtractModel, DEFAULT_AI_SETTINGS.openaiExtractModel)
        : current.openaiExtractModel,
    anthropicApiKey:
      typeof patch.anthropicApiKey === "string"
        ? patch.anthropicApiKey.trim()
        : current.anthropicApiKey,
    anthropicModel:
      typeof patch.anthropicModel === "string"
        ? cleanStr(patch.anthropicModel, DEFAULT_AI_SETTINGS.anthropicModel)
        : current.anthropicModel,
    ollamaBaseUrl:
      typeof patch.ollamaBaseUrl === "string"
        ? cleanStr(patch.ollamaBaseUrl, DEFAULT_AI_SETTINGS.ollamaBaseUrl).replace(/\/+$/, "")
        : current.ollamaBaseUrl,
    ollamaModel:
      typeof patch.ollamaModel === "string"
        ? cleanStr(patch.ollamaModel, DEFAULT_AI_SETTINGS.ollamaModel)
        : current.ollamaModel,
    piiMaskingEnabled:
      typeof patch.piiMaskingEnabled === "boolean"
        ? patch.piiMaskingEnabled
        : current.piiMaskingEnabled,
    piiStrictMode:
      typeof patch.piiStrictMode === "boolean" ? patch.piiStrictMode : current.piiStrictMode,
    protectedNames:
      patch.protectedNames !== undefined
        ? normalizeProtectedNames(patch.protectedNames)
        : current.protectedNames,
  };

  if (useEncryptedVaultMeta()) {
    writeAiSettingsToVault(next);
    return toPublicAiSettings(next);
  }

  const persisted = {
    provider: next.provider,
    geminiApiKey: encodeSecret(next.geminiApiKey),
    geminiModel: next.geminiModel,
    openaiApiKey: encodeSecret(next.openaiApiKey),
    openaiModel: next.openaiModel,
    openaiExtractModel: next.openaiExtractModel,
    anthropicApiKey: encodeSecret(next.anthropicApiKey),
    anthropicModel: next.anthropicModel,
    ollamaBaseUrl: next.ollamaBaseUrl,
    ollamaModel: next.ollamaModel,
    piiMaskingEnabled: next.piiMaskingEnabled,
    piiStrictMode: next.piiStrictMode,
    protectedNames: next.protectedNames,
  };

  const filePath = getAiSettingsPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(persisted, null, 2), "utf-8");

  return toPublicAiSettings(next);
}
