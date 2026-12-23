import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type AiProvider = "ollama" | "gemini" | "openai" | "anthropic";

export interface AiSettings {
  provider: AiProvider;
  geminiApiKey: string;
  geminiModel: string;
  openaiApiKey: string;
  openaiModel: string;
  anthropicApiKey: string;
  anthropicModel: string;
  ollamaBaseUrl: string;
  ollamaModel: string;
  piiMaskingEnabled: boolean;
  piiStrictMode: boolean;
}

export interface AiSettingsPublic {
  provider: AiProvider;
  hasGeminiKey: boolean;
  geminiKeyPreview: string;
  geminiModel: string;
  hasOpenaiKey: boolean;
  openaiKeyPreview: string;
  openaiModel: string;
  hasAnthropicKey: boolean;
  anthropicKeyPreview: string;
  anthropicModel: string;
  ollamaBaseUrl: string;
  ollamaModel: string;
  piiMaskingEnabled: boolean;
  piiStrictMode: boolean;
  keysEncryptedWithOs: boolean;
}

export const DEFAULT_AI_SETTINGS: AiSettings = {
  provider: "gemini",
  geminiApiKey: "",
  geminiModel: "gemini-2.5-flash",
  openaiApiKey: "",
  openaiModel: "gpt-4.1-mini",
  anthropicApiKey: "",
  anthropicModel: "claude-sonnet-4-6",
  ollamaBaseUrl: "http://127.0.0.1:11434",
  ollamaModel: "qwen3.5:latest",
  piiMaskingEnabled: true,
  piiStrictMode: false,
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

let storeConfig: AiSettingsStoreConfig = {
  dataDir: process.env.HEALTH_VAULT_DATA_DIR || path.join(os.homedir(), ".healthvault"),
};

export function configureAiSettingsStore(opts: Partial<AiSettingsStoreConfig>): void {
  storeConfig = {
    dataDir: opts.dataDir || storeConfig.dataDir,
    secretProtector: opts.secretProtector ?? storeConfig.secretProtector,
  };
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

export function readAiSettings(): AiSettings {
  const filePath = getAiSettingsPath();
  if (!fs.existsSync(filePath)) {
    return { ...DEFAULT_AI_SETTINGS };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf-8")) as Record<string, unknown>;
    return {
      provider: sanitizeProvider(raw.provider),
      geminiApiKey: decodeSecret(raw.geminiApiKey),
      geminiModel: cleanStr(raw.geminiModel, DEFAULT_AI_SETTINGS.geminiModel),
      openaiApiKey: decodeSecret(raw.openaiApiKey),
      openaiModel: cleanStr(raw.openaiModel, DEFAULT_AI_SETTINGS.openaiModel),
      anthropicApiKey: decodeSecret(raw.anthropicApiKey),
      anthropicModel: cleanStr(raw.anthropicModel, DEFAULT_AI_SETTINGS.anthropicModel),
      ollamaBaseUrl: cleanStr(raw.ollamaBaseUrl, DEFAULT_AI_SETTINGS.ollamaBaseUrl).replace(/\/+$/, ""),
      ollamaModel: cleanStr(raw.ollamaModel, DEFAULT_AI_SETTINGS.ollamaModel),
      piiMaskingEnabled:
        typeof raw.piiMaskingEnabled === "boolean"
          ? raw.piiMaskingEnabled
          : DEFAULT_AI_SETTINGS.piiMaskingEnabled,
      piiStrictMode:
        typeof raw.piiStrictMode === "boolean" ? raw.piiStrictMode : DEFAULT_AI_SETTINGS.piiStrictMode,
    };
  } catch {
    return { ...DEFAULT_AI_SETTINGS };
  }
}

export function toPublicAiSettings(s: AiSettings): AiSettingsPublic {
  return {
    provider: s.provider,
    hasGeminiKey: Boolean(s.geminiApiKey.trim()),
    geminiKeyPreview: maskKeyPreview(s.geminiApiKey),
    geminiModel: s.geminiModel,
    hasOpenaiKey: Boolean(s.openaiApiKey.trim()),
    openaiKeyPreview: maskKeyPreview(s.openaiApiKey),
    openaiModel: s.openaiModel,
    hasAnthropicKey: Boolean(s.anthropicApiKey.trim()),
    anthropicKeyPreview: maskKeyPreview(s.anthropicApiKey),
    anthropicModel: s.anthropicModel,
    ollamaBaseUrl: s.ollamaBaseUrl,
    ollamaModel: s.ollamaModel,
    piiMaskingEnabled: s.piiMaskingEnabled,
    piiStrictMode: s.piiStrictMode,
    keysEncryptedWithOs: canProtectSecrets(),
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
  };

  const persisted = {
    provider: next.provider,
    geminiApiKey: encodeSecret(next.geminiApiKey),
    geminiModel: next.geminiModel,
    openaiApiKey: encodeSecret(next.openaiApiKey),
    openaiModel: next.openaiModel,
    anthropicApiKey: encodeSecret(next.anthropicApiKey),
    anthropicModel: next.anthropicModel,
    ollamaBaseUrl: next.ollamaBaseUrl,
    ollamaModel: next.ollamaModel,
    piiMaskingEnabled: next.piiMaskingEnabled,
    piiStrictMode: next.piiStrictMode,
  };

  const filePath = getAiSettingsPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(persisted, null, 2), "utf-8");

  return toPublicAiSettings(next);
}
