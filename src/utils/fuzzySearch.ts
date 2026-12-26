/**
 * Client-side incremental and fuzzy search helpers.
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

export function fuzzyMatchFields(
  query: string,
  fields: Array<string | null | undefined>
): boolean {
  const tokens = Array.from(new Set((query || "").toLowerCase().match(/[a-z0-9]+/g) || []));
  if (tokens.length === 0) return true;

  const haystack = fields
    .filter((f): f is string => Boolean(f))
    .join(" ")
    .toLowerCase();
  if (!haystack) return false;

  let words: string[] | null = null;
  for (const token of tokens) {
    if (haystack.includes(token)) continue;
    if (token.length < 4) return false;

    const maxDist = token.length >= 7 ? 2 : 1;
    words = words ?? Array.from(new Set(haystack.match(/[a-z0-9]+/g) || []));
    let hit = false;
    for (const w of words) {
      if (Math.abs(w.length - token.length) <= maxDist) {
        if (damerauLevenshteinBounded(token, w, maxDist) <= maxDist) {
          hit = true;
          break;
        }
      }
      if (w.length > token.length) {
        if (damerauLevenshteinBounded(token, w.slice(0, token.length), maxDist) <= maxDist) {
          hit = true;
          break;
        }
      }
    }
    if (!hit) return false;
  }

  return true;
}

export function parseHighlightParts(
  snippet: string
): Array<{ text: string; highlight: boolean }> {
  if (!snippet) return [];
  const parts: Array<{ text: string; highlight: boolean }> = [];
  const re = /\[\[([^\]]+)\]\]/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(snippet)) !== null) {
    if (m.index > last) {
      parts.push({ text: snippet.slice(last, m.index), highlight: false });
    }
    parts.push({ text: m[1], highlight: true });
    last = m.index + m[0].length;
  }
  if (last < snippet.length) {
    parts.push({ text: snippet.slice(last), highlight: false });
  }
  return parts;
}
