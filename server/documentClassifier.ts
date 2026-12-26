export type DateSource = "text_labeled" | "text_date" | "filename" | "auto";

export interface HealthDocumentClassification {
  category: string;
  docType: string;
  provider: string | null;
  facility: string | null;
  docDate: string | null;
  dateSource: DateSource;
  suggestedTitle: string;
  summary: string;
}

export interface ClassifyOptions {
  dobExcludeDates?: Set<string>;
}

const MONTH_MAP: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

const DOC_TYPE_LABELS: Record<string, string> = {
  lab: "Lab Report",
  physical: "Annual Physical",
  procedure: "Procedure Report",
  pathology: "Pathology Report",
  imaging: "Imaging Report",
  blood_pressure: "Blood Pressure Readings",
  dental: "Dental Record",
  pharmacy: "Pharmacy Record",
  clinical_note: "Clinical Visit Note",
  medicare: "Medicare Statement",
  insurance: "Insurance Document",
  receipt: "Medical Receipt / Statement",
  prep: "Doctor Prep Notes",
  other: "Medical Document",
};

const KNOWN_FACILITIES: Array<{ pattern: RegExp; name: string }> = [
  { pattern: /quest\s+diagnostics/i, name: "Quest Diagnostics" },
  { pattern: /cleveland\s*heart\s*lab/i, name: "Cleveland HeartLab" },
  { pattern: /\blabcorp\b/i, name: "Labcorp" },
  { pattern: /penn\s+medicine/i, name: "Penn Medicine" },
  { pattern: /paoli\s+family\s+medicine/i, name: "Paoli Family Medicine" },
  { pattern: /paoli\s+hospital/i, name: "Paoli Hospital" },
  { pattern: /chester\s+county\s+hospital/i, name: "Chester County Hospital" },
  { pattern: /main\s+line\s+health/i, name: "Main Line Health" },
  { pattern: /jefferson\s+health/i, name: "Jefferson Health" },
  { pattern: /princeton\s+longevity\s+center/i, name: "Princeton Longevity Center" },
  { pattern: /dental\s+arts/i, name: "Dental Arts" },
  { pattern: /center\s*well\s+pharmacy/i, name: "CenterWell Pharmacy" },
  { pattern: /cvs\s+pharmacy/i, name: "CVS Pharmacy" },
  { pattern: /walgreens/i, name: "Walgreens" },
  { pattern: /express\s+scripts/i, name: "Express Scripts" },
  { pattern: /\bhumana\b/i, name: "Humana" },
  { pattern: /\bmedicare\b|\bsocial\s+security\s+administration\b/i, name: "Medicare / SSA" },
  { pattern: /\bcigna\b/i, name: "Cigna" },
  { pattern: /independence\s+blue\s+cross/i, name: "Independence Blue Cross" },
  { pattern: /\baetna\b/i, name: "Aetna" },
  { pattern: /transamerica/i, name: "Transamerica" },
];

export function categoryForDocType(docType: string, ext: string): string {
  if (ext.toLowerCase() === ".7z") return "imaging";
  if (docType === "medicare" || docType === "insurance" || docType === "receipt") return "admin";
  if (docType === "prep") return "prep";
  return "clinical";
}

function stripExt(name: string): string {
  const idx = name.lastIndexOf(".");
  if (idx <= 0) return name;
  return name.slice(0, idx);
}

function isScannerOrGenericStem(stem: string): boolean {
  const s = stem.trim();
  if (!s) return true;
  if (/^\d{4}[-_]\d{2}[-_]\d{2}(?:[-_]\d{2,6})*$/.test(s)) return true;
  if (/^\d{8}[_-]/.test(s)) return true;
  if (/^\d{6,8}[_-]/.test(s)) return true;
  if (
    /^(?:scan|scanned|img|image|photo|doc|document|file|untitled|visit|visitsummary|after[ _-]?visit|adobe[ _-]?scan|camscanner|page|medical[ _-]?document)[-_ \d]*$/i.test(
      s
    )
  ) {
    return true;
  }
  if (/[\^~`]+/.test(s)) return true;
  // Stray single trailing/unbalanced apostrophe typical of OCR-mangled filenames like "^yDiagnostics'"
  const apostrophes = (s.match(/'/g) || []).length;
  if (apostrophes === 1 && /'$/.test(s)) return true;
  return false;
}

export function isGenericDocumentTitle(
  title: string | null | undefined,
  filename?: string
): boolean {
  const t = (title ?? "").trim();
  if (!t) return true;
  if (isScannerOrGenericStem(t)) return true;
  if (filename) {
    const fileStem = stripExt(filename).trim();
    if (
      fileStem &&
      t.toLowerCase() === fileStem.toLowerCase() &&
      isScannerOrGenericStem(fileStem)
    ) {
      return true;
    }
  }
  return false;
}

function detectDocType(filename: string, ext: string, text: string): string {
  if (ext.toLowerCase() === ".7z") return "imaging";
  const sample = `${filename}\n${text.slice(0, 8000)}`;

  if (/\bmedicare\b|\bssa\b|\birmaa\b|\bpart\s+b\b|easy\s+pay/i.test(sample)) return "medicare";
  if (
    /\bhumana\b|\bcigna\b|\baetna\b|blue\s*cross|\btransamerica\b|explanation\s+of\s+benefits|\beob\b|1095-c|5498-sa|\binsurance\b/i.test(
      sample
    )
  ) {
    return "insurance";
  }
  if (/receipt|invoice|billing\s+statement|amount\s+due|patient\s+statement/i.test(sample)) {
    return "receipt";
  }
  if (/blood\s+pressure/i.test(sample)) return "blood_pressure";
  if (/pathology|biopsy|histology|microscopic/i.test(sample)) return "pathology";
  if (
    /colonoscopy|endoscopy|\begd\b|operative\s+report|procedure\s+(?:report|order|note)/i.test(
      sample
    )
  ) {
    return "procedure";
  }
  if (
    /\bmri\b|\bct\b.*(?:scan|chest|abdomen|pelvis|brain|spine)|coronary\s+calcium|radiology|x-?ray|ultrasound|dexa|imaging\s+study/i.test(
      sample
    )
  ) {
    return "imaging";
  }
  if (
    /quest\s+diagnostics|cleveland\s*heart\s*lab|\blabcorp\b|lipid\s+panel|hemoglobin\s*a1c|cholesterol|glucose|complete\s+blood\s+count|metabolic\s+panel|specimen\s+collected|reference\s+range|blood\s+test/i.test(
      sample
    )
  ) {
    return "lab";
  }
  if (/annual\s+physical|executive\s+physical|wellness\s+exam|\bmdvip\b|preventive\s+exam/i.test(sample)) {
    return "physical";
  }
  if (/dental|\bdmd\b|\bdds\b|periodont|orthodont/i.test(sample)) return "dental";
  if (
    /pharmacy|prescription|center\s*well|cvs\s+pharmacy|walgreens|express\s+scripts|\brx\s*#/i.test(
      sample
    )
  ) {
    return "pharmacy";
  }
  if (
    /after[- ]visit\s+summary|progress\s+note|office\s+visit|consultation|clinical\s+note|discharge\s+summary|assessment\s+and\s+plan|chief\s+complaint/i.test(
      sample
    )
  ) {
    return "clinical_note";
  }
  if (/doctor\s+prep|visit\s+questions|appointment\s+checklist/i.test(sample)) return "prep";
  return "other";
}

function extractFacility(sample: string): string | null {
  const matched: string[] = [];
  let hasQuest = false;
  let hasCleveland = false;
  for (const entry of KNOWN_FACILITIES) {
    if (entry.pattern.test(sample)) {
      if (entry.name === "Quest Diagnostics") {
        hasQuest = true;
        continue;
      }
      if (entry.name === "Cleveland HeartLab") {
        hasCleveland = true;
        continue;
      }
      if (!matched.includes(entry.name)) {
        matched.push(entry.name);
      }
    }
  }
  if (hasQuest && hasCleveland) {
    return "Quest Diagnostics / Cleveland HeartLab";
  }
  if (hasQuest) return "Quest Diagnostics";
  if (hasCleveland) return "Cleveland HeartLab";
  if (matched.length > 0) return matched[0];

  const labeled = /(?:^|\n)\s*(?:Facility|Location|Clinic)\s*:\s*([^\n]{2,80})/i.exec(sample);
  if (labeled) {
    const cleaned = labeled[1].replace(/\s+/g, " ").trim().replace(/[.,;:]+$/, "");
    if (cleaned.length >= 2 && !/\bpatient\b/i.test(cleaned)) {
      return cleaned.slice(0, 80);
    }
  }
  return null;
}

function normalizeProviderName(raw: string): string {
  const cleaned = raw
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[,;:\s]+|[,;:\s]+$/g, "");

  // Normalize all-caps names like "JILL B. COHEN, D.O." -> "Jill B. Cohen, D.O."
  const isAllCaps = cleaned === cleaned.toUpperCase() && /[A-Z]{2,}/.test(cleaned);
  if (!isAllCaps) return cleaned;

  return cleaned
    .split(" ")
    .map((tok) => {
      // Keep medical credentials uppercased (e.g., M.D., D.O., MD, DO, DMD, DDS, NP, PA-C)
      if (/^(?:M\.?D\.?|D\.?O\.?|D\.?M\.?D\.?|D\.?D\.?S\.?|N\.?P\.?|P\.?A\.?-?C?)\.?$/i.test(tok)) {
        return tok.toUpperCase();
      }
      // Keep single initials uppercased (e.g., B.)
      if (/^[A-Z]\.?$/.test(tok)) {
        return tok;
      }
      return tok.replace(/[A-Z]+/g, (word) => word[0] + word.slice(1).toLowerCase());
    })
    .join(" ");
}

function isBadProviderCandidate(candidate: string): boolean {
  if (!candidate || candidate.length < 3 || candidate.length > 70) return true;
  if (/\b(?:patient|date|dob|birth|phone|fax|address|order|specimen|account|member)\b/i.test(candidate)) {
    return true;
  }
  return false;
}

function extractProvider(sample: string): string | null {
  const credPattern =
    /\b([A-Za-z][A-Za-z'-]+(?:\s+[A-Za-z]\.?)?\s+[A-Za-z][A-Za-z'-]+),?\s+(M\.D\.|D\.O\.|D\.M\.D\.|D\.D\.S\.|N\.P\.|P\.A\.-C|MD|DO|DMD|DDS|NP|PA-C)(?=$|[\s,;:|)])/;

  // 1) Look in labeled lines first
  const labelRegex =
    /(?:Ordering\s+Physician|Client\s+Information|Provider|Attending(?:\s+Physician)?|Electronically\s+signed\s+by|Clinician)\s*:\s*([^\n]{3,80})/gi;
  let m: RegExpExecArray | null;
  while ((m = labelRegex.exec(sample)) !== null) {
    const line = m[1].trim();
    if (/\bpatient\b/i.test(line)) continue;
    const cm = credPattern.exec(line);
    if (cm) {
      const cand = normalizeProviderName(`${cm[1]}, ${cm[2]}`);
      if (!isBadProviderCandidate(cand)) return cand;
    }
    const stripped = line.split(/[|•·]/)[0].trim();
    const drM = /\b(Dr\.\s+[A-Z][a-zA-Z'-]+(?:\s+[A-Z][a-zA-Z'-]+)?)\b/.exec(stripped);
    if (drM) {
      const cand = drM[1].trim();
      if (!isBadProviderCandidate(cand)) return cand;
    }
    const norm = normalizeProviderName(stripped);
    if (!isBadProviderCandidate(norm) && /^[A-Z][a-zA-Z'-]+(?:\s+[A-Z]\.?)?\s+[A-Z][a-zA-Z'-]+$/.test(norm)) {
      return norm;
    }
  }

  // 2) Scan for credentialed clinician names line-by-line (skipping patient lines)
  const globalCred =
    /\b([A-Za-z][A-Za-z'-]+(?:\s+[A-Za-z]\.?)?\s+[A-Za-z][A-Za-z'-]+),?\s+(M\.D\.|D\.O\.|D\.M\.D\.|D\.D\.S\.|N\.P\.|P\.A\.-C|MD|DO|DMD|DDS|NP|PA-C)(?=$|[\s,;:|)])/g;
  for (const line of sample.split(/\r?\n/)) {
    if (/\bpatient\b/i.test(line)) continue;
    let gm: RegExpExecArray | null;
    while ((gm = globalCred.exec(line)) !== null) {
      const firstWord = gm[1].split(/\s+/)[0];
      if (/^(?:the|and|for|from|with|client|ordering|medical|director|physician|doctor)$/i.test(firstWord)) {
        continue;
      }
      // Require either Title Case or ALL CAPS for the name portion to avoid prose false positives
      const rawName = gm[1].trim();
      const isTitle = rawName
        .split(/\s+/)
        .every((w) => /^[A-Z][a-zA-Z'-]*\.?$/.test(w));
      const isCaps = rawName === rawName.toUpperCase() && /^[A-Z.\s'-]+$/.test(rawName);
      if (!isTitle && !isCaps) continue;
      const cand = normalizeProviderName(`${rawName}, ${gm[2]}`);
      if (!isBadProviderCandidate(cand)) return cand;
    }
    globalCred.lastIndex = 0;
  }

  // 3) Fallback to "Dr. First Last"
  const drRegex = /\b(Dr\.\s+[A-Z][a-zA-Z'-]+(?:\s+[A-Z][a-zA-Z'-]+)?)\b/g;
  while ((m = drRegex.exec(sample)) !== null) {
    const cand = m[1].trim();
    if (!isBadProviderCandidate(cand)) return cand;
  }

  return null;
}

function buildValidIsoDate(year: number, month: number, day: number, dobSet: Set<string>): string | null {
  const maxYear = new Date().getFullYear() + 1;
  if (year < 1990 || year > maxYear) return null;
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > 31) return null;
  const d = new Date(Date.UTC(year, month - 1, day));
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day
  ) {
    return null;
  }
  const iso = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  if (dobSet.has(iso)) return null;
  return iso;
}

function isPrecededByDob(text: string, index: number): boolean {
  const lineStart = text.lastIndexOf("\n", Math.max(0, index - 1)) + 1;
  const prefix = text.slice(Math.max(lineStart, index - 25), index);
  return /(?:DOB|Date\s+of\s+Birth|Birth\s*Date)\s*[:#]?\s*$/i.test(prefix);
}

function parseDateFromSnippet(
  snippet: string,
  dobSet: Set<string>,
  allowCompactYmd = false
): string | null {
  const candidates: Array<{ index: number; iso: string }> = [];

  const record = (index: number, iso: string | null) => {
    if (!iso) return;
    if (isPrecededByDob(snippet, index)) return;
    candidates.push({ index, iso });
  };

  // YYYY-MM-DD
  for (const m of snippet.matchAll(/\b(19\d{2}|20\d{2})-(\d{1,2})-(\d{1,2})\b/g)) {
    record(
      m.index ?? 0,
      buildValidIsoDate(Number(m[1]), Number(m[2]), Number(m[3]), dobSet)
    );
  }
  // M/D/YYYY or M-D-YYYY
  for (const m of snippet.matchAll(/\b(\d{1,2})[\/\-](\d{1,2})[\/\-](19\d{2}|20\d{2})\b/g)) {
    record(
      m.index ?? 0,
      buildValidIsoDate(Number(m[3]), Number(m[1]), Number(m[2]), dobSet)
    );
  }
  // Written month name: Month DD, YYYY
  for (const m of snippet.matchAll(
    /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(\d{1,2}),?\s+(19\d{2}|20\d{2})\b/gi
  )) {
    const mon = MONTH_MAP[m[1].toLowerCase()];
    if (mon) record(m.index ?? 0, buildValidIsoDate(Number(m[3]), mon, Number(m[2]), dobSet));
  }
  // Written month name: DD Month YYYY
  for (const m of snippet.matchAll(
    /\b(\d{1,2})\s+(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(19\d{2}|20\d{2})\b/gi
  )) {
    const mon = MONTH_MAP[m[2].toLowerCase()];
    if (mon) record(m.index ?? 0, buildValidIsoDate(Number(m[3]), mon, Number(m[1]), dobSet));
  }
  if (allowCompactYmd) {
    // YYYYMMDD
    for (const m of snippet.matchAll(/(?:^|[^0-9])(19\d{2}|20\d{2})(\d{2})(\d{2})(?=[^0-9]|$)/g)) {
      record(
        m.index ?? 0,
        buildValidIsoDate(Number(m[1]), Number(m[2]), Number(m[3]), dobSet)
      );
    }
    // MMDDYYYY
    for (const m of snippet.matchAll(/(?:^|[^0-9])(\d{2})(\d{2})(19\d{2}|20\d{2})(?=[^0-9]|$)/g)) {
      record(
        m.index ?? 0,
        buildValidIsoDate(Number(m[3]), Number(m[1]), Number(m[2]), dobSet)
      );
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.index - b.index);
  return candidates[0].iso;
}

function extractDocDate(
  filename: string,
  text: string,
  dobSet: Set<string>
): { docDate: string; dateSource: DateSource } {
  // Pass 1: labeled clinical/report dates
  const labeledSlice = text.slice(0, 5000);
  const labelRe =
    /\b(?:Collected|Collection\s+Date|Date\s+of\s+Service|Service\s+Date|Visit\s+Date|Exam\s+Date|Procedure\s+Date|Study\s+Date|Report\s+Date|Statement\s+Date|Date\s+Printed|Date)\s*[:#]?\s*([^\n]{6,40})/gi;
  let lm: RegExpExecArray | null;
  while ((lm = labelRe.exec(labeledSlice)) !== null) {
    const labelText = lm[0];
    if (/birth/i.test(labelText)) continue;
    const found = parseDateFromSnippet(lm[1], dobSet, false);
    if (found) {
      return { docDate: found, dateSource: "text_labeled" };
    }
  }

  // Pass 2: first valid non-DOB date in text
  const textDate = parseDateFromSnippet(text.slice(0, 4000), dobSet, false);
  if (textDate) {
    return { docDate: textDate, dateSource: "text_date" };
  }

  // Pass 3: date in filename (excluding DOB)
  const fileDate = parseDateFromSnippet(filename, dobSet, true);
  if (fileDate) {
    return { docDate: fileDate, dateSource: "filename" };
  }

  // Pass 4: fallback to today
  return { docDate: new Date().toISOString().slice(0, 10), dateSource: "auto" };
}

function buildSuggestedTitle(params: {
  filename: string;
  ext: string;
  docType: string;
  facility: string | null;
  provider: string | null;
  docDate: string;
  dateSource: DateSource;
}): string {
  const rawStem = stripExt(params.filename).trim();
  if (!isGenericDocumentTitle(rawStem, params.filename)) {
    return rawStem;
  }

  const label =
    params.docType === "imaging" && params.ext.toLowerCase() === ".7z"
      ? "Imaging Study Archive"
      : DOC_TYPE_LABELS[params.docType] || "Medical Document";

  let title: string;
  if (params.facility) {
    title = `${params.facility} — ${label}`;
  } else if (params.provider) {
    title = `${label} — ${params.provider}`;
  } else {
    title = label;
  }

  if (params.dateSource !== "auto" && params.docDate.length >= 4) {
    const year = params.docDate.slice(0, 4);
    if (!title.includes(year)) {
      title = `${title} (${year})`;
    }
  }

  return title;
}

function buildSummary(filename: string, text: string): string {
  const line = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 3 && !l.startsWith("--- Page "))
    .slice(0, 5)
    .join(" | ")
    .slice(0, 400);
  return line || `Imported ${filename}`;
}

export function classifyHealthDocument(
  filename: string,
  ext: string,
  text: string,
  options?: ClassifyOptions
): HealthDocumentClassification {
  const dobSet = new Set<string>();
  if (options?.dobExcludeDates) {
    for (const d of options.dobExcludeDates) {
      if (d) dobSet.add(d.trim());
    }
  }

  const safeExt = (ext || "").toLowerCase();
  const sample = `${filename}\n${text.slice(0, 8000)}`;
  const docType = detectDocType(filename, safeExt, text);
  const category = categoryForDocType(docType, safeExt);
  const facility = extractFacility(sample);
  const provider = extractProvider(sample);
  const { docDate, dateSource } = extractDocDate(filename, text, dobSet);
  const suggestedTitle = buildSuggestedTitle({
    filename,
    ext: safeExt,
    docType,
    facility,
    provider,
    docDate,
    dateSource,
  });
  const summary = buildSummary(filename, text);

  return {
    category,
    docType,
    provider,
    facility,
    docDate,
    dateSource,
    suggestedTitle,
    summary,
  };
}
