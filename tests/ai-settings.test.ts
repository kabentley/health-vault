import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { filterAndSortOpenAiChatModels, getProviderConfig } from "../server/aiService";
import {
  DEFAULT_AI_SETTINGS,
  configureAiSettingsStore,
  getAiSettingsPath,
  maskKeyPreview,
  readAiSettings,
  saveAiSettings,
} from "../server/aiSettings";
import { closeVault, createEncryptedVault, openEncryptedVault } from "../server/db";

const tempDirs: string[] = [];

afterEach(() => {
  closeVault();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("aiSettings", () => {
  it("masks API keys safely for display", () => {
    expect(maskKeyPreview("")).toBe("");
    expect(maskKeyPreview("123456")).toBe("••••••••");
    expect(maskKeyPreview("AIzaSyABC1234567890")).toBe("AIza••••7890");
  });

  it("persists encrypted API keys locally when a secret protector is configured", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hv-ai-settings-"));
    tempDirs.push(tmp);

    configureAiSettingsStore({
      dataDir: tmp,
      secretProtector: {
        isAvailable: () => true,
        encrypt: (plain) => Buffer.from(plain, "utf-8").toString("base64"),
        decrypt: (enc) => Buffer.from(enc, "base64").toString("utf-8"),
      },
    });

    const pub = saveAiSettings({
      provider: "openai",
      openaiApiKey: "sk-test-secret-9999",
      piiMaskingEnabled: true,
      piiStrictMode: true,
    });

    expect(pub.provider).toBe("openai");
    expect(pub.hasOpenaiKey).toBe(true);
    expect(pub.openaiKeyPreview).toBe("sk-t••••9999");
    expect(pub.keysEncryptedWithOs).toBe(true);

    // Raw file on disk must not contain plaintext API key
    const rawDisk = fs.readFileSync(getAiSettingsPath(), "utf-8");
    expect(rawDisk).not.toContain("sk-test-secret-9999");
    expect(rawDisk).toContain("enc:");

    // Transparently decrypts on read
    const decrypted = readAiSettings();
    expect(decrypted.openaiApiKey).toBe("sk-test-secret-9999");
    expect(decrypted.piiStrictMode).toBe(true);
  });

  it("defaults to openai and stores AI settings inside encrypted vault_meta when vault is encrypted", () => {
    expect(DEFAULT_AI_SETTINGS.provider).toBe("openai");
    expect(DEFAULT_AI_SETTINGS.openaiModel).toBe("gpt-4.1");
    expect(DEFAULT_AI_SETTINGS.openaiExtractModel).toBe("gpt-4.1-mini");
    expect(DEFAULT_AI_SETTINGS.piiStrictMode).toBe(true);

    expect(getProviderConfig(DEFAULT_AI_SETTINGS, "chat").model).toBe("gpt-4.1");
    expect(getProviderConfig(DEFAULT_AI_SETTINGS, "extract").model).toBe("gpt-4.1-mini");

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hv-ai-enc-vault-"));
    tempDirs.push(tmp);
    const dbPath = path.join(tmp, "health-vault.db");

    configureAiSettingsStore({ dataDir: tmp });
    createEncryptedVault(dbPath, "vault-ai-secret");

    const pub = saveAiSettings({
      provider: "openai",
      openaiApiKey: "sk-vault-stored-only-1234",
      openaiExtractModel: "gpt-5-mini",
      piiMaskingEnabled: true,
      protectedNames: ["Jordan Sample (JS)", "jordan sample (js)", "  Alex Example  "],
    });
    expect(pub.provider).toBe("openai");
    expect(pub.openaiModel).toBe("gpt-4.1");
    expect(pub.openaiExtractModel).toBe("gpt-5-mini");
    expect(pub.keysStoredInVault).toBe(true);
    expect(pub.keysEncryptedWithOs).toBe(true);
    expect(pub.hasOpenaiKey).toBe(true);
    expect(pub.protectedNames).toEqual(["Jordan Sample (JS)", "Alex Example"]);
    expect(fs.existsSync(getAiSettingsPath())).toBe(false);

    closeVault();

    const rawBytes = fs.readFileSync(dbPath);
    expect(rawBytes.includes(Buffer.from("sk-vault-stored-only-1234"))).toBe(false);

    openEncryptedVault(dbPath, "vault-ai-secret");
    const restored = readAiSettings();
    expect(restored.provider).toBe("openai");
    expect(restored.openaiApiKey).toBe("sk-vault-stored-only-1234");
    expect(restored.openaiModel).toBe("gpt-4.1");
    expect(restored.openaiExtractModel).toBe("gpt-5-mini");
    expect(getProviderConfig(restored, "chat").model).toBe("gpt-4.1");
    expect(getProviderConfig(restored, "extract").model).toBe("gpt-5-mini");
    expect(restored.piiStrictMode).toBe(true);
    expect(restored.protectedNames).toEqual(["Jordan Sample (JS)", "Alex Example"]);
  });

  it("filters non-chat OpenAI models and ranks canonical aliases ahead of dated snapshots", () => {
    const models = filterAndSortOpenAiChatModels([
      { id: "gpt-4.1-2025-04-14", created: 200 },
      { id: "gpt-4.1", created: 100 },
      { id: "gpt-5.4", created: 300 },
      { id: "gpt-4o-audio-preview", created: 500 },
      { id: "gpt-image-1", created: 500 },
      { id: "text-embedding-3-large", created: 500 },
      { id: "whisper-1", created: 500 },
      { id: "o3-mini", created: 250 },
      { id: "gpt-4o-realtime-preview", created: 500 },
    ]);
    expect(models.map((m) => m.id)).toEqual([
      "gpt-5.4",
      "o3-mini",
      "gpt-4.1",
      "gpt-4.1-2025-04-14",
    ]);
  });
});
