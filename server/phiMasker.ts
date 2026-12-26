export interface PhiMaskOptions {
  strict?: boolean;
  patientNames?: string[];
  dobDates?: string[];
  autoDetectPatientNames?: boolean;
}

export interface PhiMaskResult {
  maskedText: string;
  redactionCount: number;
  tokenTypes: Record<string, number>;
  map: Map<string, string>;
}

export const DEFAULT_UNMASK_PREFIXES = ["PATIENT", "SURNAME"] as const;

const GENERIC_SHORT_CODES = new Set([
  "CT", "MRI", "CBC", "CMP", "HDL", "LDL", "TSH", "PSA", "ECG", "EKG", "EGD",
  "DOB", "MRN", "SSN", "EIN", "MBI", "PA", "MD", "DO", "DR", "IV", "BP", "HR",
  "BMI", "VO2", "HRV", "USA", "US", "NJ", "NY", "CA", "FL", "DE", "ED", "UA",
  "BUN", "ALT", "AST", "RBC", "WBC", "HGB", "HCT", "MCV", "MCH", "INR", "PT",
  "PTT", "MPO", "CRP", "GFR", "A1C", "DMD", "DDS", "NP", "RN", "LP", "ID", "NO",
  "OK", "RX", "DX", "HX", "TX", "FX",
]);

const CLINICIAN_LINE_RE = /\b(?:M\.?D\.?|D\.?O\.?|D\.?M\.?D\.?|D\.?D\.?S\.?|N\.?P\.?|P\.?A\.?-?C?|Dr\.)\b/;

const MONTH_NAMES = [
  { full: "January", short: "Jan" },
  { full: "February", short: "Feb" },
  { full: "March", short: "Mar" },
  { full: "April", short: "Apr" },
  { full: "May", short: "May" },
  { full: "June", short: "Jun" },
  { full: "July", short: "Jul" },
  { full: "August", short: "Aug" },
  { full: "September", short: "Sep" },
  { full: "October", short: "Oct" },
  { full: "November", short: "Nov" },
  { full: "December", short: "Dec" },
];

const BAD_DETECTED_NAME_WORDS = new Set([
  "patient", "information", "name", "date", "birth", "dob", "male", "female",
  "gender", "age", "order", "specimen", "client", "account", "member", "status",
  "final", "report", "quest", "diagnostics", "cleveland", "heartlab", "medical",
  "health", "summary", "visit", "readings", "records", "unknown", "none",
]);

interface NamePatternRule {
  token: string;
  type: "PATIENT" | "SURNAME";
  canonical: string;
  regex: RegExp;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function titleCaseWord(word: string): string {
  if (!word) return "";
  if (word.length === 1) return word.toUpperCase();
  if (word.length === 2 && word.endsWith(".")) return word.toUpperCase();
  return word[0].toUpperCase() + word.slice(1).toLowerCase();
}

function normalizeDisplayName(raw: string): string {
  return raw
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .map((tok) => (tok === tok.toUpperCase() ? titleCaseWord(tok) : tok))
    .join(" ");
}

function isLikelyPersonName(raw: string): boolean {
  const parts = raw
    .replace(/,/g, " ")
    .replace(/\./g, "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length < 2 || parts.length > 4) return false;
  for (const p of parts) {
    if (BAD_DETECTED_NAME_WORDS.has(p.toLowerCase())) return false;
    if (!/^[A-Za-z'-]+$/.test(p)) return false;
  }
  return true;
}

/**
 * Extracts candidate patient names strictly from explicit patient headers in document text,
 * ignoring clinician lines containing MD/DO/DMD/DDS/NP/PA-C/Dr.
 */
export function detectPatientNamesFromText(text: string): string[] {
  if (!text) return [];
  const found: string[] = [];
  const seen = new Set<string>();

  const pushIfValid = (raw: string, flipComma: boolean) => {
    const cleaned = raw.replace(/\s+/g, " ").trim().replace(/[.,;:]+$/, "");
    if (!cleaned || CLINICIAN_LINE_RE.test(cleaned)) return;
    let normalized = cleaned;
    if (flipComma && cleaned.includes(",")) {
      const [last, rest] = cleaned.split(",").map((s) => s.trim());
      if (!last || !rest) return;
      normalized = `${rest} ${last}`;
    }
    if (!isLikelyPersonName(normalized)) return;
    const display = normalizeDisplayName(normalized);
    const key = display.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      found.push(display);
    }
  };

  // 1) "Patient Name: First Last" / "Patient: First [M.] Last"
  const reDirect =
    /\bPatient(?:\s+Name)?\s*:\s*([A-Z][a-zA-Z'-]+(?:\s+[A-Z]\.?)?\s+[A-Z][a-zA-Z'-]+)(?=$|[\r\n,;|])/g;
  for (const m of text.matchAll(reDirect)) {
    const lineStart = text.lastIndexOf("\n", Math.max(0, (m.index ?? 0) - 1)) + 1;
    const lineEnd = text.indexOf("\n", m.index ?? 0);
    const line = text.slice(lineStart, lineEnd === -1 ? text.length : lineEnd);
    if (CLINICIAN_LINE_RE.test(line)) continue;
    pushIfValid(m[1], false);
  }

  // 2) "Patient Name: LAST, FIRST [M.]"
  const reComma =
    /\bPatient(?:\s+Name)?\s*:\s*([A-Z][A-Za-z'-]+,\s*[A-Z][A-Za-z'-]+(?:\s+[A-Z]\.?)?)(?=$|[\r\n;|])/g;
  for (const m of text.matchAll(reComma)) {
    const lineStart = text.lastIndexOf("\n", Math.max(0, (m.index ?? 0) - 1)) + 1;
    const lineEnd = text.indexOf("\n", m.index ?? 0);
    const line = text.slice(lineStart, lineEnd === -1 ? text.length : lineEnd);
    if (CLINICIAN_LINE_RE.test(line)) continue;
    pushIfValid(m[1], true);
  }

  // 3) Quest / lab header: "Patient Information\nLAST, FIRST"
  const reHeader =
    /\bPatient\s+Information[^\n]*\r?\n\s*([A-Z][A-Z'-]+,\s*[A-Z][A-Z'-]+(?:\s+[A-Z]\.?)?)(?=$|[\r\n;|])/g;
  for (const m of text.matchAll(reHeader)) {
    pushIfValid(m[1], true);
  }

  // 4) Document title pattern: "Health – First Last – ..."
  const reTitle = /\bHealth\s*[–—-]\s*([A-Z][a-zA-Z'-]+\s+[A-Z][a-zA-Z'-]+)\s*[–—-]/g;
  for (const m of text.matchAll(reTitle)) {
    pushIfValid(m[1], false);
  }

  return found;
}

function buildPatientNamePatterns(names: string[]): NamePatternRule[] {
  const fullRules: NamePatternRule[] = [];
  const shortRules: NamePatternRule[] = [];
  const standaloneFirstRules: NamePatternRule[] = [];
  const surnameRules: NamePatternRule[] = [];
  const seenCanonicals = new Set<string>();
  const seenSurnames = new Map<string, string>();
  const coveredWords = new Set<string>();

  let patientIndex = 0;
  let surnameIndex = 0;

  const fullEntries: Array<{ raw: string; canonical: string; shortCode: string | null }> = [];
  const singleWords: string[] = [];

  for (const entry of names) {
    const raw = (entry ?? "").trim();
    if (!raw) continue;
    const scMatch = /\(([A-Za-z]{2,6})\)\s*$/.exec(raw);
    const shortCode = scMatch ? scMatch[1] : null;
    let body = raw.replace(/\s*\([^)]*\)\s*$/, "").trim();
    if (body.includes(",")) {
      const [last, rest] = body.split(",").map((s) => s.trim());
      if (last && rest) body = `${rest} ${last}`;
    }
    const parts = body.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      fullEntries.push({ raw, canonical: normalizeDisplayName(body), shortCode });
      for (const p of parts) coveredWords.add(p.replace(/\./g, "").toLowerCase());
    } else if (parts.length === 1 && parts[0].length >= 3) {
      singleWords.push(parts[0]);
    }
  }

  for (const entry of fullEntries) {
    const parts = entry.canonical.split(/\s+/).filter(Boolean);
    const first = parts[0];
    const last = parts[parts.length - 1];
    if (first.length < 2 || last.length < 2) continue;

    const cKey = `${first.toLowerCase()} ${last.toLowerCase()}`;
    if (seenCanonicals.has(cKey)) continue;
    seenCanonicals.add(cKey);

    patientIndex += 1;
    const token = `[PATIENT-${patientIndex}]`;
    const escRaw = escapeRegex(entry.raw).replace(/\s+/g, "\\s+");
    const escFirst = escapeRegex(first);
    const escLast = escapeRegex(last);
    const firstInitial = escapeRegex(first[0]);

    // 1. Exact original label
    fullRules.push({
      token,
      type: "PATIENT",
      canonical: entry.canonical,
      regex: new RegExp(`(?<![A-Za-z0-9])${escRaw}(?![A-Za-z0-9])`, "gi"),
    });
    // 2. First [optional middle initial/name] Last
    fullRules.push({
      token,
      type: "PATIENT",
      canonical: entry.canonical,
      regex: new RegExp(
        `\\b${escFirst}(?:\\s+[A-Za-z]\\.?|\\s+[A-Za-z]{2,15})?\\s+${escLast}\\b`,
        "gi"
      ),
    });
    // 3. Last[,] First [optional middle initial]
    fullRules.push({
      token,
      type: "PATIENT",
      canonical: entry.canonical,
      regex: new RegExp(`\\b${escLast},?\\s+${escFirst}(?:\\s+[A-Za-z]\\.?)?\\b`, "gi"),
    });
    // 4. F. [optional M.] Last
    fullRules.push({
      token,
      type: "PATIENT",
      canonical: entry.canonical,
      regex: new RegExp(`\\b${firstInitial}\\.\\s*(?:[A-Za-z]\\.\\s*)?${escLast}\\b`, "gi"),
    });

    // 5. Optional initials short code (case-sensitive, excluding medical/state acronyms)
    if (
      entry.shortCode &&
      /^[A-Za-z]{2,6}$/.test(entry.shortCode) &&
      !GENERIC_SHORT_CODES.has(entry.shortCode.toUpperCase())
    ) {
      shortRules.push({
        token,
        type: "PATIENT",
        canonical: entry.canonical,
        regex: new RegExp(`\\b${escapeRegex(entry.shortCode)}\\b`, "g"),
      });
    }

    // 6. Standalone first name
    if (first.length >= 3 && !BAD_DETECTED_NAME_WORDS.has(first.toLowerCase())) {
      standaloneFirstRules.push({
        token,
        type: "PATIENT",
        canonical: entry.canonical,
        regex: new RegExp(`\\b${escFirst}(?:\\s+[A-Za-z]\\.?)?\\b`, "gi"),
      });
    }

    // 7. Standalone surname (deduplicated)
    if (last.length >= 3 && !BAD_DETECTED_NAME_WORDS.has(last.toLowerCase())) {
      const lowerLast = last.toLowerCase();
      if (!seenSurnames.has(lowerLast)) {
        surnameIndex += 1;
        const sToken = `[SURNAME-${surnameIndex}]`;
        seenSurnames.set(lowerLast, sToken);
        surnameRules.push({
          token: sToken,
          type: "SURNAME",
          canonical: last,
          regex: new RegExp(`\\b${escLast}\\b`, "gi"),
        });
      }
    }
  }

  for (const word of singleWords) {
    const clean = word.replace(/[^A-Za-z'-]/g, "");
    const lower = clean.toLowerCase();
    if (clean.length < 3 || BAD_DETECTED_NAME_WORDS.has(lower) || coveredWords.has(lower)) {
      continue;
    }
    coveredWords.add(lower);
    patientIndex += 1;
    const token = `[PATIENT-${patientIndex}]`;
    standaloneFirstRules.push({
      token,
      type: "PATIENT",
      canonical: titleCaseWord(clean),
      regex: new RegExp(`\\b${escapeRegex(clean)}\\b`, "gi"),
    });
  }

  return [...fullRules, ...shortRules, ...standaloneFirstRules, ...surnameRules];
}

function buildDobDatePatterns(dobDates: string[]): Array<{ rawIso: string; regex: RegExp }> {
  const out: Array<{ rawIso: string; regex: RegExp }> = [];
  const seen = new Set<string>();

  for (const raw of dobDates) {
    const iso = (raw ?? "").trim();
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
    if (!m || seen.has(iso)) continue;
    seen.add(iso);

    const yyyy = m[1];
    const mm = m[2];
    const dd = m[3];
    const monIdx = Number(mm) - 1;
    const mNoZero = String(Number(mm));
    const dNoZero = String(Number(dd));
    if (monIdx < 0 || monIdx > 11) continue;
    const monNames = MONTH_NAMES[monIdx];

    const mPat = mm === mNoZero ? mm : `0?${mNoZero}`;
    const dPat = dd === dNoZero ? dd : `0?${dNoZero}`;
    const monPat = monNames.full === monNames.short
      ? monNames.full
      : `(?:${monNames.full}|${monNames.short}\\.?)`;

    const variants = [
      // YYYY-MM-DD / YYYY/MM/DD
      `\\b${yyyy}[-\\/]${mPat}[-\\/]${dPat}\\b`,
      // MM/DD/YYYY / M/D/YYYY / MM-DD-YYYY / M-D-YYYY
      `\\b${mPat}[-\\/]${dPat}[-\\/]${yyyy}\\b`,
      // Compact YYYYMMDD (including filenames like 19700412_Quest.pdf)
      `(?<![0-9])${yyyy}${mm}${dd}(?![0-9])`,
      // Compact MMDDYYYY (including filenames like 04121970_Quest.pdf)
      `(?<![0-9])${mm}${dd}${yyyy}(?![0-9])`,
      // Written Month D, YYYY / Mon D, YYYY
      `\\b${monPat}\\s+${dPat},?\\s+${yyyy}\\b`,
      // Written D Month YYYY / D Mon YYYY
      `\\b${dPat}\\s+${monPat}\\s+${yyyy}\\b`,
    ];

    out.push({
      rawIso: iso,
      regex: new RegExp(variants.join("|"), "gi"),
    });
  }

  return out;
}

/**
 * Deterministic local PHI/PII masker applied before sending medical record text to cloud AI APIs.
 * Masks SSNs, EINs, MRN/Patient IDs, Medicare MBI & Member/Policy/Subscriber/Group IDs,
 * account/routing numbers, labeled and configured DOBs across formats, patient names/initials/surnames
 * (reversible locally via unmaskPhi), and (in strict mode) phone/fax numbers, emails, street addresses,
 * and order/requisition/accession/specimen/claim/Rx/invoice/bill/control numbers.
 */
export function maskPhi(input: string, options: PhiMaskOptions = {}): PhiMaskResult {
  const strict = Boolean(options.strict);
  const autoDetect = options.autoDetectPatientNames !== false;
  const reverseMap = new Map<string, string>();
  const forwardMap = new Map<string, string>();
  const counters: Record<string, number> = {};
  const tokenTypes: Record<string, number> = {};
  const countedNameTokens = new Set<string>();
  let redactionCount = 0;

  function tokenFor(type: string, raw: string): string {
    const normalized = raw.trim();
    const existing = reverseMap.get(normalized);
    if (existing) return existing;
    counters[type] = (counters[type] ?? 0) + 1;
    const token = `[${type}-${counters[type]}]`;
    reverseMap.set(normalized, token);
    forwardMap.set(token, normalized);
    tokenTypes[type] = (tokenTypes[type] ?? 0) + 1;
    redactionCount += 1;
    return token;
  }

  function recordNameToken(rule: NamePatternRule): string {
    if (!countedNameTokens.has(rule.token)) {
      countedNameTokens.add(rule.token);
      forwardMap.set(rule.token, rule.canonical);
      tokenTypes[rule.type] = (tokenTypes[rule.type] ?? 0) + 1;
      redactionCount += 1;
    }
    return rule.token;
  }

  let text = input;

  // 1. Standard hyphenated SSNs
  text = text.replace(/\b(\d{3}-\d{2}-\d{4})\b/g, (match) => tokenFor("SSN", match));

  // 2. Labeled 9-digit SSNs without hyphens
  text = text.replace(
    /(\b(?:SSN|Social\s+Security(?:\s+No\.?|\s+Number|\s+#)?)\s*[:#-]?\s*)(\d{3}[\s-]?\d{2}[\s-]?\d{4})\b/gi,
    (_m, prefix: string, digits: string) => `${prefix}${tokenFor("SSN", digits)}`
  );

  // 3. EINs
  text = text.replace(/\b(\d{2}-\d{7})\b/g, (match) => tokenFor("EIN", match));

  // 4. Labeled Medical Record / Patient IDs
  text = text.replace(
    /(\b(?:MRN|Medical\s+Record(?:\s+(?:No\.?|Number|ID|#))?|Patient\s+ID)\s*[:#-]?\s*)([A-Z0-9*Xx-]{4,24})\b/gi,
    (fullMatch, prefix: string, id: string) => {
      if (!/\d/.test(id)) return fullMatch;
      return `${prefix}${tokenFor("MRN", id)}`;
    }
  );

  // 5. Medicare Beneficiary ID (MBI) hyphenated format & labeled Medicare/MBI/HICN/Member/Policy IDs
  text = text.replace(
    /\b([1-9][AC-HJKMNPQRT-Y][A-Z0-9][0-9]-[AC-HJKMNPQRT-Y][A-Z0-9][0-9]-[AC-HJKMNPQRT-Y]{2}[0-9]{2})\b/g,
    (match) => tokenFor("MEMBER-ID", match)
  );
  text = text.replace(
    /(\b(?:Medicare(?:\s+(?:No\.?|Number|ID|#))?|MBI|HICN|Member\s+ID|Policy(?:\s+(?:No\.?|Number|#))?|Subscriber\s+ID|Group(?:\s+(?:No\.?|Number|#))?|Health\s+Plan\s+ID)\s*[:#-]?\s*)([A-Z0-9*Xx-]{4,24})\b/gi,
    (fullMatch, prefix: string, id: string) => {
      if (!/\d/.test(id)) return fullMatch;
      return `${prefix}${tokenFor("MEMBER-ID", id)}`;
    }
  );

  // 6. Labeled Dates of Birth (never mask unlabeled clinical test/visit dates)
  text = text.replace(
    /(\b(?:DOB|Date\s+of\s+Birth|Birth\s+Date)\s*[:#-]?\s*)(\d{1,2}\/\d{1,2}\/\d{2,4}|\d{4}-\d{2}-\d{2}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2},?\s+\d{4})\b/gi,
    (_m, prefix: string, dateVal: string) => `${prefix}${tokenFor("DOB", dateVal)}`
  );

  // 7. Known DOB dates across ISO, slash, compact filename, and written month formats
  if (options.dobDates && options.dobDates.length > 0) {
    for (const rule of buildDobDatePatterns(options.dobDates)) {
      text = text.replace(rule.regex, () => tokenFor("DOB", rule.rawIso));
    }
  }

  // 8. Labeled Account / Routing numbers
  text = text.replace(
    /(\b(?:Account(?:\s+(?:No\.?|Number|ID))?|Acct(?:\.|#)?|Routing(?:\s+Number)?)\s*[:#-]?\s*)([A-Z0-9*Xx-]{5,20})\b/gi,
    (fullMatch, prefix: string, acct: string) => {
      if (!/\d/.test(acct)) return fullMatch;
      return `${prefix}${tokenFor("ACCT", acct)}`;
    }
  );

  // 9. Patient names, initials, and surnames (configured + optional header auto-detection)
  const combinedNames: string[] = [];
  if (options.patientNames && options.patientNames.length > 0) {
    combinedNames.push(...options.patientNames);
  }
  if (autoDetect) {
    combinedNames.push(...detectPatientNamesFromText(text));
  }
  if (combinedNames.length > 0) {
    for (const rule of buildPatientNamePatterns(combinedNames)) {
      text = text.replace(rule.regex, () => recordNameToken(rule));
    }
  }

  if (strict) {
    // 10. Email addresses
    text = text.replace(
      /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
      (match) => tokenFor("EMAIL", match)
    );

    // 11. Phone / fax numbers
    text = text.replace(
      /(?:\+?1[\s.-]?)?(?:\(\d{3}\)|\b\d{3})[\s.-]\d{3}[\s.-]\d{4}\b/g,
      (match) => tokenFor("PHONE", match)
    );

    // 12. Street addresses
    text = text.replace(
      /\b\d{1,5}\s+[A-Za-z0-9.'-]+(?:\s+[A-Za-z0-9.'-]+){0,3}\s+(?:St(?:reet)?|Ave(?:nue)?|Rd|Road|Dr(?:ive)?|Ln|Lane|Blvd|Boulevard|Way|Ct|Court|Pl|Place|Cir(?:cle)?|Ter(?:race)?|Pkwy|Parkway|Trl|Trail|Loop|Pike|Hwy|Highway)\b\.?(?:\s+(?:Apt|Suite|Ste|Unit|#)\s*[A-Za-z0-9-]+)?/gi,
      (match) => tokenFor("ADDR", match)
    );

    // 13. Order / Requisition / Accession / Specimen / Claim / Rx / Invoice / Bill / Control numbers
    text = text.replace(
      /(\b(?:Order(?:\s+(?:No\.?|Number|ID|#))?|Requisition(?:\s+(?:No\.?|Number|ID|#))?|Accession(?:\s+(?:No\.?|Number|ID|#))?|Specimen(?:\s+(?:No\.?|Number|ID|#))?|Claim(?:\s+(?:No\.?|Number|ID|#))?|Rx(?:\s*(?:No\.?|Number|ID|#))?|Invoice(?:\s+(?:No\.?|Number|ID|#))?|Bill(?:\s+(?:No\.?|Number|ID|#))?|Control(?:\s+(?:No\.?|Number|ID|#))?)\s*[:#-]?\s*)([A-Z0-9][A-Z0-9._/-]{3,24})\b/gi,
      (fullMatch, prefix: string, value: string) => {
        if (!/\d/.test(value)) return fullMatch;
        if (/^(?:19|20)\d{2}$/.test(value)) return fullMatch;
        return `${prefix}${tokenFor("ORDER", value)}`;
      }
    );
  }

  return {
    maskedText: text,
    redactionCount,
    tokenTypes,
    map: forwardMap,
  };
}

/**
 * Restores only safe display tokens locally after a cloud AI response returns.
 * Never unmasks SSN, EIN, MRN, MEMBER-ID, DOB, ACCT, PHONE, EMAIL, ADDR, or ORDER.
 */
export function unmaskPhi(
  text: string,
  map: ReadonlyMap<string, string>,
  allowedPrefixes: readonly string[] = DEFAULT_UNMASK_PREFIXES
): string {
  if (!text || map.size === 0) return text;
  const allowed = new Set(allowedPrefixes);
  return text.replace(/\[([A-Z-]+)-(\d+)\]/g, (match, prefix: string) => {
    if (!allowed.has(prefix)) return match;
    return map.get(match) ?? match;
  });
}
