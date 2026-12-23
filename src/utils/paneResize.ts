export const DEFAULT_LIST_WIDTH = 340;
export const MIN_LIST_WIDTH = 240;
export const MAX_LIST_WIDTH = 560;
export const MIN_INSPECTOR_WIDTH = 420;

export const DOCS_LIST_WIDTH_STORAGE_KEY = "hv_docs_list_width";

export function clampListWidth(containerWidth: number, listWidth: number): number {
  let maxAllowed = MAX_LIST_WIDTH;
  if (containerWidth > 0) {
    maxAllowed = Math.max(
      MIN_LIST_WIDTH,
      Math.min(MAX_LIST_WIDTH, Math.floor(containerWidth - MIN_INSPECTOR_WIDTH))
    );
  }
  return Math.round(Math.max(MIN_LIST_WIDTH, Math.min(maxAllowed, listWidth)));
}

export function readSavedWidth(key: string, fallback: number): number {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return Math.round(parsed);
  } catch {
    // ignore storage errors
  }
  return fallback;
}

export function saveWidth(key: string, width: number): void {
  try {
    window.localStorage.setItem(key, String(Math.round(width)));
  } catch {
    // ignore storage errors
  }
}
