export const AUTO_OCR_AFTER_SYNC_KEY = "hv_auto_ocr_after_sync";
export const AUTO_AI_EXTRACT_AFTER_IMPORT_KEY = "hv_auto_ai_extract_after_import";

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function resolveStorage(storage?: StorageLike | null): StorageLike | null {
  if (storage !== undefined) return storage;
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readAutoOcrAfterSync(
  defaultValue = true,
  storage?: StorageLike | null
): boolean {
  const target = resolveStorage(storage);
  if (!target) return defaultValue;
  try {
    const raw = target.getItem(AUTO_OCR_AFTER_SYNC_KEY);
    if (raw === "true") return true;
    if (raw === "false") return false;
    return defaultValue;
  } catch {
    return defaultValue;
  }
}

export function saveAutoOcrAfterSync(
  enabled: boolean,
  storage?: StorageLike | null
): void {
  const target = resolveStorage(storage);
  if (!target) return;
  try {
    target.setItem(AUTO_OCR_AFTER_SYNC_KEY, enabled ? "true" : "false");
  } catch {
    // Ignore storage write failures (e.g., restricted environments or quota errors).
  }
}

export function readAutoAiExtractAfterImport(
  defaultValue = true,
  storage?: StorageLike | null
): boolean {
  const target = resolveStorage(storage);
  if (!target) return defaultValue;
  try {
    const raw = target.getItem(AUTO_AI_EXTRACT_AFTER_IMPORT_KEY);
    if (raw === "true") return true;
    if (raw === "false") return false;
    return defaultValue;
  } catch {
    return defaultValue;
  }
}

export function saveAutoAiExtractAfterImport(
  enabled: boolean,
  storage?: StorageLike | null
): void {
  const target = resolveStorage(storage);
  if (!target) return;
  try {
    target.setItem(AUTO_AI_EXTRACT_AFTER_IMPORT_KEY, enabled ? "true" : "false");
  } catch {
    // Ignore storage write failures (e.g., restricted environments or quota errors).
  }
}
