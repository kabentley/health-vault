import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  configureAiSettingsStore,
  getAiSettingsPath,
  maskKeyPreview,
  readAiSettings,
  saveAiSettings,
} from "../server/aiSettings";

const tempDirs: string[] = [];

afterEach(() => {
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
});
