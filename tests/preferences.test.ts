import { describe, expect, it } from "vitest";
import {
  AUTO_AI_EXTRACT_AFTER_IMPORT_KEY,
  AUTO_OCR_AFTER_SYNC_KEY,
  readAutoAiExtractAfterImport,
  readAutoOcrAfterSync,
  saveAutoAiExtractAfterImport,
  saveAutoOcrAfterSync,
  type StorageLike,
} from "../src/utils/preferences";

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem(key) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key, value) {
      map.set(key, value);
    },
  };
}

describe("preferences: auto-OCR after sync", () => {
  it("returns defaultValue when storage is null or missing key", () => {
    expect(readAutoOcrAfterSync(true, null)).toBe(true);
    expect(readAutoOcrAfterSync(false, null)).toBe(false);

    const empty = createMemoryStorage();
    expect(readAutoOcrAfterSync(true, empty)).toBe(true);
    expect(readAutoOcrAfterSync(false, empty)).toBe(false);
  });

  it("saves and reads back boolean values", () => {
    const storage = createMemoryStorage();

    saveAutoOcrAfterSync(false, storage);
    expect(storage.getItem(AUTO_OCR_AFTER_SYNC_KEY)).toBe("false");
    expect(readAutoOcrAfterSync(true, storage)).toBe(false);

    saveAutoOcrAfterSync(true, storage);
    expect(storage.getItem(AUTO_OCR_AFTER_SYNC_KEY)).toBe("true");
    expect(readAutoOcrAfterSync(false, storage)).toBe(true);
  });

  it("ignores unrecognized stored values and falls back to defaultValue", () => {
    expect(
      readAutoOcrAfterSync(true, createMemoryStorage({ [AUTO_OCR_AFTER_SYNC_KEY]: "yes" }))
    ).toBe(true);
    expect(
      readAutoOcrAfterSync(false, createMemoryStorage({ [AUTO_OCR_AFTER_SYNC_KEY]: "" }))
    ).toBe(false);
  });

  it("handles throwing storage gracefully", () => {
    const broken: StorageLike = {
      getItem() {
        throw new Error("read denied");
      },
      setItem() {
        throw new Error("write denied");
      },
    };
    expect(() => readAutoOcrAfterSync(true, broken)).not.toThrow();
    expect(readAutoOcrAfterSync(true, broken)).toBe(true);
    expect(readAutoOcrAfterSync(false, broken)).toBe(false);
    expect(() => saveAutoOcrAfterSync(false, broken)).not.toThrow();
  });
});

describe("preferences: auto-AI-extract after import", () => {
  it("defaults to true when omitted and respects explicit defaultValue", () => {
    expect(readAutoAiExtractAfterImport(undefined, null)).toBe(true);
    expect(readAutoAiExtractAfterImport(false, null)).toBe(false);
    expect(readAutoAiExtractAfterImport(true, null)).toBe(true);
    const empty = createMemoryStorage();
    expect(readAutoAiExtractAfterImport(undefined, empty)).toBe(true);
    expect(readAutoAiExtractAfterImport(false, empty)).toBe(false);
  });

  it("saves and reads back boolean values", () => {
    const storage = createMemoryStorage();
    saveAutoAiExtractAfterImport(true, storage);
    expect(storage.getItem(AUTO_AI_EXTRACT_AFTER_IMPORT_KEY)).toBe("true");
    expect(readAutoAiExtractAfterImport(false, storage)).toBe(true);

    saveAutoAiExtractAfterImport(false, storage);
    expect(storage.getItem(AUTO_AI_EXTRACT_AFTER_IMPORT_KEY)).toBe("false");
    expect(readAutoAiExtractAfterImport(true, storage)).toBe(false);
  });
});
