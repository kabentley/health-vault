export interface SearchableDocRow {
  id: number;
  doc_date: string | null;
  category: string;
  doc_type: string;
  provider: string | null;
  facility: string | null;
  title: string | null;
  filename: string;
  file_ext: string;
  page_count: number;
  ocr_char_count: number;
  needs_vision_ocr: number;
  extraction_status: string | null;
  summary: string | null;
  extracted_text: string | null;
}

export type FuzzyDocResult = Omit<SearchableDocRow, "extracted_text"> & {
  match_snippet: string;
  _score: number;
};

const MAX_BODY_SCAN_CHARS = 25_000;

/**
 * Optimal string alignment (restricted Damerau-Levenshtein) bounded by maxDist.
 * Insert, delete, substitute, and adjacent transposition each cost 1.
 * Returns maxDist + 1 immediately when distance exceeds maxDist.
 */
export function damerauLevenshteinBounded(a: string, b: string, maxDist: number): number {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > maxDist) return maxDist + 1;
  if (la === 0) return lb <= maxDist ? lb : maxDist + 1;
  if (lb === 0) return la <= maxDist ? la : maxDist + 1;

  let prevPrev = new Array<number>(lb + 1).fill(0);
  let prev = new Array<number>(lb + 1);
  let curr = new Array<number>(lb + 1);

  for (let j = 0; j <= lb; j++) prev[j] = j;

  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    let rowMin = curr[0];
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j++) {
      const cb = b.charCodeAt(j - 1);
      const cost = ca === cb ? 0 : 1;
      let val = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      if (
        i > 1 &&
        j > 1 &&
        ca === b.charCodeAt(j - 2) &&
        a.charCodeAt(i - 2) === cb
      ) {
        val = Math.min(val, prevPrev[j - 2] + 1);
      }
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prevPrev;
    prevPrev = prev;
    prev = curr;
    curr = tmp;
  }

  return prev[lb] <= maxDist ? prev[lb] : maxDist + 1;
}

export function tokenizeQuery(query: string): string[] {
  const raw = (query || "").toLowerCase().match(/[a-z0-9]+/g) || [];
  return Array.from(new Set(raw));
}

export function buildFtsPrefixExpr(tokens: string[]): string {
  return tokens.map((t) => `"${t}"*`).join(" ");
}

function fuzzyMatchWordList(
  token: string,
  words: string[],
  maxDist: number
): { word: string; dist: number } | null {
  let best: { word: string; dist: number } | null = null;
  const tLen = token.length;
  for (const w of words) {
    if (Math.abs(w.length - tLen) <= maxDist) {
      const d = damerauLevenshteinBounded(token, w, maxDist);
      if (d <= maxDist && (!best || d < best.dist)) {
        best = { word: w, dist: d };
        if (d === 0) return best;
      }
    }
    if (w.length > tLen) {
      const d = damerauLevenshteinBounded(token, w.slice(0, tLen), maxDist);
      if (d <= maxDist && (!best || d < best.dist)) {
        best = { word: w, dist: d };
        if (d === 0) return best;
      }
    }
  }
  return best;
}

function buildMatchSnippet(
  sourceText: string,
  term: string,
  fallbackSummary: string | null
): string {
  const clean = (sourceText || "").replace(/\s+/g, " ").trim();
  if (!clean) return fallbackSummary ?? "";
  if (!term) return (fallbackSummary || clean).slice(0, 140);

  const lower = clean.toLowerCase();
  const idx = lower.indexOf(term.toLowerCase());
  if (idx === -1) return (fallbackSummary || clean).slice(0, 140);

  const half = 60;
  const start = Math.max(0, idx - half);
  const end = Math.min(clean.length, idx + term.length + half);
  const before = (start > 0 ? "..." : "") + clean.slice(start, idx);
  const hit = clean.slice(idx, idx + term.length);
  const after = clean.slice(idx + term.length, end) + (end < clean.length ? "..." : "");
  return `${before}[[${hit}]]${after}`;
}

function uniqueWords(text: string): string[] {
  const matches = text.toLowerCase().match(/[a-z0-9]+/g) || [];
  return Array.from(new Set(matches));
}

export function fuzzySearchDocuments(
  candidates: SearchableDocRow[],
  query: string,
  excludeIds: Set<number>,
  limit: number
): FuzzyDocResult[] {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0 || limit <= 0) return [];

  const matches: FuzzyDocResult[] = [];

  for (const row of candidates) {
    if (excludeIds.has(row.id)) continue;

    const metaText = [
      row.title ?? "",
      row.filename ?? "",
      row.provider ?? "",
      row.facility ?? "",
      row.doc_type ?? "",
      row.category ?? "",
      row.doc_date ?? "",
    ]
      .join(" ")
      .toLowerCase();
    const summaryText = (row.summary ?? "").toLowerCase();
    const bodyRaw = (row.extracted_text ?? "").slice(0, MAX_BODY_SCAN_CHARS);
    const bodyText = bodyRaw.toLowerCase();

    let metaWords: string[] | null = null;
    let summaryWords: string[] | null = null;
    let bodyWords: string[] | null = null;

    let totalScore = 0;
    let allMatched = true;
    let bestTerm = "";
    let bestTermSource: "summary" | "body" | "meta" = "meta";

    for (const token of tokens) {
      let tokenScore = 0;
      let matchedWord = "";
      let source: "summary" | "body" | "meta" = "meta";

      // 1) Fast exact substring checks
      if (metaText.includes(token)) {
        tokenScore = 100;
        matchedWord = token;
        source = "meta";
      } else if (summaryText.includes(token)) {
        tokenScore = 60;
        matchedWord = token;
        source = "summary";
      } else if (bodyText.includes(token)) {
        tokenScore = 30;
        matchedWord = token;
        source = "body";
      } else if (token.length >= 4) {
        // 2) Typo-tolerant Damerau-Levenshtein (word + prefix)
        const maxDist = token.length >= 7 ? 2 : 1;

        metaWords = metaWords ?? uniqueWords(metaText);
        const metaHit = fuzzyMatchWordList(token, metaWords, maxDist);
        if (metaHit) {
          tokenScore = Math.max(10, 75 - metaHit.dist * 15);
          matchedWord = metaHit.word;
          source = "meta";
        } else {
          summaryWords = summaryWords ?? uniqueWords(summaryText);
          const sumHit = fuzzyMatchWordList(token, summaryWords, maxDist);
          if (sumHit) {
            tokenScore = Math.max(8, 45 - sumHit.dist * 10);
            matchedWord = sumHit.word;
            source = "summary";
          } else {
            bodyWords = bodyWords ?? uniqueWords(bodyText);
            const bodyHit = fuzzyMatchWordList(token, bodyWords, maxDist);
            if (bodyHit) {
              tokenScore = Math.max(5, 20 - bodyHit.dist * 6);
              matchedWord = bodyHit.word;
              source = "body";
            }
          }
        }
      }

      if (tokenScore === 0) {
        allMatched = false;
        break;
      }

      totalScore += tokenScore;
      if (!bestTerm || (bestTermSource === "meta" && source !== "meta")) {
        bestTerm = matchedWord;
        bestTermSource = source;
      }
    }

    if (!allMatched) continue;

    const snippetSource =
      bestTermSource === "body"
        ? bodyRaw
        : bestTermSource === "summary"
        ? row.summary ?? ""
        : `${row.title ?? row.filename}${row.summary ? ` — ${row.summary}` : ""}`;

    const match_snippet = buildMatchSnippet(snippetSource, bestTerm, row.summary);
    const { extracted_text: _ignored, ...rest } = row;
    matches.push({
      ...rest,
      match_snippet,
      _score: totalScore,
    });
  }

  matches.sort((a, b) => {
    if (b._score !== a._score) return b._score - a._score;
    return (b.doc_date ?? "0000").localeCompare(a.doc_date ?? "0000");
  });

  return matches.slice(0, limit);
}
