export type TableAlignment = "left" | "center" | "right";

export type MarkdownBlock =
  | { type: "heading"; level: 1 | 2 | 3 | 4; text: string }
  | { type: "table"; headers: string[]; alignments: TableAlignment[]; rows: string[][] }
  | { type: "list"; ordered: boolean; items: string[] }
  | { type: "blockquote"; lines: string[] }
  | { type: "code"; language: string; content: string }
  | { type: "hr" }
  | { type: "paragraph"; text: string };

export type InlineToken =
  | { type: "doc_citation"; docId: number; page?: number; raw: string }
  | { type: "phi_token"; label: string }
  | { type: "bold"; children: InlineToken[] }
  | { type: "italic"; children: InlineToken[] }
  | { type: "code"; text: string }
  | { type: "text"; text: string };

const NUMERIC_CELL_RE = /^[+-]?\(?\$?\s*\d[\d,]*(?:\.\d+)?%?\)?$/;
const EMPTY_PLACEHOLDER_RE = /^(?:—|–|-|n\/a|none)$/i;
const NUMERIC_HEADER_RE =
  /\b(?:amount|total|value|result|avg|average|mean|min|max|change|diff|difference|rate|count|mg\/dl|mmhg|bpm|hrs|hours)\b|%/i;
const SUMMARY_ROW_RE = /\b(?:grand\s+total|subtotal|total|average|mean|summary)\b/i;

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);

  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i += 1;
    } else if (ch === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function parseSeparatorAlignments(line: string): Array<TableAlignment | null> | null {
  if (!line.includes("|")) return null;
  const cells = splitTableRow(line);
  if (cells.length === 0) return null;
  const out: Array<TableAlignment | null> = [];
  for (const raw of cells) {
    const c = raw.trim();
    if (!/^:?-{2,}:?$/.test(c)) return null;
    if (c.startsWith(":") && c.endsWith(":")) out.push("center");
    else if (c.endsWith(":")) out.push("right");
    else if (c.startsWith(":")) out.push("left");
    else out.push(null);
  }
  return out;
}

function stripMarkdownFormatting(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/\*(?!\s)(.+?)(?<!\s)\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .trim();
}

export function isSummaryTableRow(firstCell: string): boolean {
  return SUMMARY_ROW_RE.test(stripMarkdownFormatting(firstCell));
}

export function tableToTsv(headers: string[], rows: string[][]): string {
  const sanitize = (cell: string) =>
    stripMarkdownFormatting(cell)
      .replace(
        /\[Doc\s*#?(\d+)(?:\s*[,;:\-–]\s*|\s+)(?:pages?|pg\.?|p\.?)\s*(\d+)(?:\s*[-–]\s*\d+)?\]/gi,
        "Doc #$1, Page $2"
      )
      .replace(/\[Doc\s*#?(\d+)\]/gi, "Doc #$1")
      .replace(/\t/g, " ")
      .replace(/\r?\n/g, " ");
  return [
    headers.map(sanitize).join("\t"),
    ...rows.map((r) => headers.map((_, idx) => sanitize(r[idx] ?? "")).join("\t")),
  ].join("\n");
}

function resolveTableAlignments(
  headers: string[],
  explicit: Array<TableAlignment | null>,
  rows: string[][]
): TableAlignment[] {
  return headers.map((header, colIdx) => {
    if (explicit[colIdx]) return explicit[colIdx]!;
    const nonEmptyCells = rows
      .map((r) => stripMarkdownFormatting(r[colIdx] ?? "").trim())
      .filter((c) => c.length > 0 && !EMPTY_PLACEHOLDER_RE.test(c));

    if (nonEmptyCells.length > 0) {
      const numericCount = nonEmptyCells.filter((c) => NUMERIC_CELL_RE.test(c)).length;
      if (numericCount / nonEmptyCells.length >= 0.6) return "right";
    }
    if (NUMERIC_HEADER_RE.test(stripMarkdownFormatting(header))) {
      const hasAnyWord = nonEmptyCells.some((c) => /[a-z]{3,}/i.test(c) && !NUMERIC_CELL_RE.test(c));
      if (!hasAnyWord) return "right";
    }
    return "left";
  });
}

function isBlockStart(lines: string[], idx: number): boolean {
  const line = lines[idx];
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (/^#{1,4}\s+/.test(trimmed)) return true;
  if (/^```/.test(trimmed)) return true;
  if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) return true;
  if (/^>\s?/.test(trimmed)) return true;
  if (/^(?:[-*•])\s+/.test(trimmed)) return true;
  if (/^\d+[.)]\s+/.test(trimmed)) return true;
  if (idx + 1 < lines.length && line.includes("|") && parseSeparatorAlignments(lines[idx + 1]) !== null) {
    return true;
  }
  return false;
}

export function parseMarkdownBlocks(markdown: string): MarkdownBlock[] {
  const lines = markdown.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    const fenceMatch = trimmed.match(/^```([a-zA-Z0-9_-]*)\s*$/);
    if (fenceMatch) {
      const language = fenceMatch[1] ?? "";
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: "code", language, content: codeLines.join("\n") });
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      blocks.push({
        type: "heading",
        level: headingMatch[1].length as 1 | 2 | 3 | 4,
        text: headingMatch[2].trim(),
      });
      i += 1;
      continue;
    }

    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    if (i + 1 < lines.length && line.includes("|")) {
      const sepAlign = parseSeparatorAlignments(lines[i + 1]);
      if (sepAlign !== null) {
        const headers = splitTableRow(line);
        i += 2;
        const rawRows: string[][] = [];
        while (i < lines.length) {
          const rowLine = lines[i];
          const rowTrim = rowLine.trim();
          if (!rowTrim || !rowLine.includes("|")) break;
          if (/^```/.test(rowTrim) || /^#{1,4}\s+/.test(rowTrim)) break;
          const cells = splitTableRow(rowLine);
          rawRows.push(headers.map((_, col) => cells[col] ?? ""));
          i += 1;
        }
        blocks.push({
          type: "table",
          headers,
          alignments: resolveTableAlignments(headers, sepAlign, rawRows),
          rows: rawRows,
        });
        continue;
      }
    }

    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push({ type: "blockquote", lines: quoteLines });
      continue;
    }

    if (/^(?:[-*•])\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length) {
        const m = lines[i].trim().match(/^(?:[-*•])\s+(.*)$/);
        if (!m) break;
        items.push(m[1].trim());
        i += 1;
      }
      blocks.push({ type: "list", ordered: false, items });
      continue;
    }

    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length) {
        const m = lines[i].trim().match(/^\d+[.)]\s+(.*)$/);
        if (!m) break;
        items.push(m[1].trim());
        i += 1;
      }
      blocks.push({ type: "list", ordered: true, items });
      continue;
    }

    const paraLines: string[] = [trimmed];
    i += 1;
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines, i)) {
      paraLines.push(lines[i].trim());
      i += 1;
    }
    blocks.push({ type: "paragraph", text: paraLines.join("\n") });
  }

  return blocks;
}

const PHI_TOKEN_PATTERN = "\\[(?:SSN|EIN|MRN|MEMBER-ID|ACCT|IP-PIN|PHONE|EMAIL|DOB|ADDR|ROUTING)-\\d+\\]";
const PHI_TOKEN_EXACT_RE = new RegExp(`^${PHI_TOKEN_PATTERN}$`, "i");

const INLINE_TOKEN_RE = new RegExp(
  `(\\[Doc\\s*#?(\\d+)(?:\\s*[,;:\\-–]\\s*|\\s+)(?:pages?|pg\\.?|p\\.?)\\s*(\\d+)(?:\\s*[-–]\\s*\\d+)?\\]|\\[Doc\\s*#?(\\d+)\\](?:\\s*,\\s*|\\s+\\(|\\s+)(?:pages?|pg\\.?|p\\.?)\\s*(\\d+)\\)?|\\bDoc\\s*#(\\d+)(?:\\s*,\\s*|\\s+\\(|\\s+)(?:pages?|pg\\.?|p\\.?)\\s*(\\d+)\\)?|\\[Doc\\s*#?(\\d+)\\]|\\bDoc\\s*#(\\d+)\\b|${PHI_TOKEN_PATTERN}|\\*\\*(.+?)\\*\\*|__(.+?)__|\`([^\`]+)\`|\\*(?!\\s)([^*\n]+?)(?<!\\s)\\*)`,
  "gi"
);

export function parseInlineTokens(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  let lastIndex = 0;

  for (const match of text.matchAll(INLINE_TOKEN_RE)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      tokens.push({ type: "text", text: text.slice(lastIndex, start) });
    }

    const full = match[0];
    const matchedDoc = match[2] ?? match[4] ?? match[6] ?? match[8] ?? match[9];
    const matchedPageRaw = match[3] ?? match[5] ?? match[7];
    const boldStar = match[10];
    const boldUnder = match[11];
    const codeText = match[12];
    const italicText = match[13];

    if (matchedDoc) {
      const parsedPage = matchedPageRaw ? Number(matchedPageRaw) : NaN;
      const page = Number.isInteger(parsedPage) && parsedPage >= 1 ? parsedPage : undefined;
      tokens.push({
        type: "doc_citation",
        docId: Number(matchedDoc),
        ...(page !== undefined ? { page } : {}),
        raw: full,
      });
    } else if (PHI_TOKEN_EXACT_RE.test(full)) {
      tokens.push({ type: "phi_token", label: full });
    } else if (boldStar !== undefined || boldUnder !== undefined) {
      tokens.push({
        type: "bold",
        children: parseInlineTokens(boldStar ?? boldUnder ?? ""),
      });
    } else if (codeText !== undefined) {
      tokens.push({ type: "code", text: codeText });
    } else if (italicText !== undefined) {
      tokens.push({
        type: "italic",
        children: parseInlineTokens(italicText),
      });
    } else {
      tokens.push({ type: "text", text: full });
    }

    lastIndex = start + full.length;
  }

  if (lastIndex < text.length) {
    tokens.push({ type: "text", text: text.slice(lastIndex) });
  }

  return tokens;
}
