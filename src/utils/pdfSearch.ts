export interface PdfPageMatch {
  page: number;
  count: number;
}

export interface PdfTextSpan {
  str?: string;
  transform?: number[];
  width?: number;
  height?: number;
}

export interface PdfHighlightRect {
  left: number;
  top: number;
  width: number;
  height: number;
  matchIndex: number;
}

// Matches both TaxVault/local OCR markers ("--- Page N ... ---") and HealthVault Python markers ("[Page N]")
const PAGE_MARKER_RE = /^(?:--- Page (\d+)[^\n]*---|\[Page (\d+)\])/gm;

function normalizeSearchQuery(query: string): string {
  return query.trim().replace(/\s+/g, " ").toLowerCase();
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildWhitespaceFlexibleRegex(normalizedQuery: string): RegExp | null {
  if (!normalizedQuery) return null;
  const pattern = normalizedQuery
    .split(" ")
    .map((part) => escapeRegExp(part))
    .join("\\s+");
  return new RegExp(pattern, "gi");
}

export function hasIndexedPageMarkers(indexedText: string | null | undefined): boolean {
  if (!indexedText) return false;
  PAGE_MARKER_RE.lastIndex = 0;
  return PAGE_MARKER_RE.test(indexedText);
}

export function findMatchingPagesInIndexedText(
  indexedText: string | null | undefined,
  query: string
): PdfPageMatch[] {
  const normalized = normalizeSearchQuery(query);
  if (!normalized || !indexedText) return [];
  const regex = buildWhitespaceFlexibleRegex(normalized);
  if (!regex) return [];

  const markers: Array<{ page: number; start: number; bodyStart: number }> = [];
  PAGE_MARKER_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = PAGE_MARKER_RE.exec(indexedText)) !== null) {
    const page = Number(match[1] || match[2]);
    if (Number.isInteger(page) && page >= 1) {
      markers.push({
        page,
        start: match.index,
        bodyStart: match.index + match[0].length,
      });
    }
  }

  const results: PdfPageMatch[] = [];
  for (let i = 0; i < markers.length; i++) {
    const end = i + 1 < markers.length ? markers[i + 1].start : indexedText.length;
    const text = indexedText.slice(markers[i].bodyStart, end);
    regex.lastIndex = 0;
    let count = 0;
    while (regex.exec(text) !== null) {
      count += 1;
      if (count >= 500) break;
    }
    if (count > 0) {
      results.push({ page: markers[i].page, count });
    }
  }

  return results.sort((a, b) => a.page - b.page);
}

function multiplyTransform(m1: number[], m2: number[]): number[] {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

export function findTextHighlightsOnPage(
  items: PdfTextSpan[],
  viewportTransform: number[],
  scale: number,
  query: string
): PdfHighlightRect[] {
  const normalized = normalizeSearchQuery(query);
  if (!normalized || items.length === 0) return [];
  const regex = buildWhitespaceFlexibleRegex(normalized);
  if (!regex) return [];

  interface IndexedSpan {
    str: string;
    startChar: number;
    endChar: number;
    transform: number[];
    width: number;
    height: number;
  }

  const spans: IndexedSpan[] = [];
  let combined = "";

  for (const item of items) {
    const raw = typeof item.str === "string" ? item.str : "";
    if (!raw || !raw.trim()) continue;
    if (combined.length > 0 && !combined.endsWith(" ") && !raw.startsWith(" ")) {
      combined += " ";
    }
    const startChar = combined.length;
    combined += raw;
    const endChar = combined.length;
    spans.push({
      str: raw,
      startChar,
      endChar,
      transform:
        Array.isArray(item.transform) && item.transform.length >= 6
          ? item.transform
          : [1, 0, 0, 1, 0, 0],
      width: typeof item.width === "number" && Number.isFinite(item.width) ? item.width : 0,
      height: typeof item.height === "number" && Number.isFinite(item.height) ? item.height : 0,
    });
  }

  if (spans.length === 0 || !combined) return [];

  const rects: PdfHighlightRect[] = [];
  let matchIndex = 0;
  let m: RegExpExecArray | null;

  while ((m = regex.exec(combined)) !== null) {
    const mStart = m.index;
    const mEnd = mStart + m[0].length;
    let addedForMatch = false;

    for (const span of spans) {
      if (span.endChar <= mStart) continue;
      if (span.startChar >= mEnd) break;

      const subStart = Math.max(0, mStart - span.startChar);
      const subEnd = Math.min(span.str.length, mEnd - span.startChar);
      if (subEnd <= subStart || span.str.length === 0) continue;

      const tx = multiplyTransform(viewportTransform, span.transform);
      const fontHeight =
        Math.hypot(tx[2], tx[3]) ||
        Math.hypot(tx[0], tx[1]) ||
        Math.max(8, span.height * scale);
      const totalWidth =
        span.width > 0 ? span.width * scale : span.str.length * fontHeight * 0.55;

      const fracStart = subStart / span.str.length;
      const fracWidth = (subEnd - subStart) / span.str.length;

      rects.push({
        left: tx[4] + totalWidth * fracStart,
        top: tx[5] - fontHeight * 0.88,
        width: Math.max(4, totalWidth * fracWidth),
        height: Math.max(fontHeight * 1.15, 10),
        matchIndex,
      });
      addedForMatch = true;
    }

    if (addedForMatch) {
      matchIndex += 1;
      if (matchIndex >= 200) break;
    }
  }

  return rects;
}
