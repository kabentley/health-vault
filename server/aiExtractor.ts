import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { callAiProvider, collectVaultPhiContext, getProviderConfig } from "./aiService.js";
import { readAiSettings } from "./aiSettings.js";
import { getDbPath, isVaultEncrypted, withDb, withWriteDb } from "./db.js";
import { categoryForDocType, isGenericDocumentTitle } from "./documentClassifier.js";
import { maskPhi, unmaskPhi } from "./phiMasker.js";

export const VALID_DOC_TYPES = new Set([
  "lab",
  "physical",
  "procedure",
  "pathology",
  "imaging",
  "blood_pressure",
  "dental",
  "pharmacy",
  "clinical_note",
  "insurance",
  "medicare",
  "receipt",
  "prep",
  "other",
]);

const EXACT_ONLY_ALIASES = new Set([
  "protein",
  "cholesterol",
  "glucose",
  "albumin",
  "calcium",
  "creatinine",
  "bilirubin",
  "hemoglobin",
  "platelet",
  "platelets",
]);

export interface DocumentAiExtractOptions {
  piiMaskingEnabled?: boolean;
  piiStrictMode?: boolean;
  persistJson?: boolean;
}

export interface DocumentAiExtractResult {
  ok: boolean;
  documentId: number;
  model: string;
  piiRedactionCount: number;
  summary: string | null;
  labsAdded: number;
  eventsAdded: number;
  medsAdded: number;
  immsAdded: number;
  savedExtractionPath: string | null;
}

export interface VaultExtractorConfig {
  defaultPerson: string;
  dobExcludeDates: Set<string>;
  synonymMap: Record<string, string[]>;
}

const EXTRACT_SYSTEM_PROMPT = [
  "You are a clinical medical record extraction assistant.",
  "Extract structured data from the provided medical document text and return ONLY a single valid JSON object matching this exact schema:",
  `{
  "doc_date": "YYYY-MM-DD or null (collection/visit/service/report date; never patient DOB)",
  "doc_type": "one of: lab, physical, procedure, pathology, imaging, blood_pressure, dental, pharmacy, clinical_note, insurance, medicare, receipt, prep, other",
  "title": "concise human-readable title (e.g., 'Quest Diagnostics — Cardiometabolic Lab Panel (2026)') or null",
  "provider": "physician/clinician name or null",
  "facility": "hospital/lab/clinic/insurer name or null",
  "summary": "concise 1-3 sentence factual clinical summary",
  "lab_results": [
    {
      "test_date": "YYYY-MM-DD or null",
      "raw_name": "exact test name",
      "value_text": "exact result value as string",
      "unit": "unit string or null",
      "ref_text": "reference range string or null",
      "flag": "H, L, HH, LL, A, or null",
      "page_num": 1
    }
  ],
  "events": [
    {
      "event_date": "YYYY-MM-DD or null",
      "category": "procedure, pathology, imaging, visit, diagnosis, physical, or clinical",
      "title": "short descriptive title",
      "findings": "key findings/impression or null"
    }
  ],
  "medications": [
    {
      "name": "medication name",
      "dosage": "dose/frequency or null",
      "status": "active, discontinued, prescribed, or null",
      "start_date": "YYYY-MM-DD or null"
    }
  ],
  "immunizations": [
    {
      "vaccine_name": "vaccine name",
      "admin_date": "YYYY-MM-DD or null"
    }
  ]
}`,
  "Preserve masked placeholder tokens like [PATIENT-1], [SURNAME-1], [SSN-1], [MRN-1], [MEMBER-ID-1], [DOB-1], [PHONE-1], [EMAIL-1], [ADDR-1], [ORDER-1] verbatim if referenced.",
  "Never invent values not explicitly stated in the document. Use empty arrays [] when a section has no items.",
].join("\n");

export function loadVaultExtractorConfig(): VaultExtractorConfig {
  const cfgPath = path.join(path.dirname(getDbPath()), "config.json");
  try {
    if (fs.existsSync(cfgPath)) {
      const raw = JSON.parse(fs.readFileSync(cfgPath, "utf-8")) as {
        default_person?: unknown;
        dob_exclude_dates?: unknown;
        biomarker_synonyms?: unknown;
      };
      const defaultPerson =
        typeof raw.default_person === "string" && raw.default_person.trim()
          ? raw.default_person.trim()
          : "Patient";
      const dobExcludeDates = new Set<string>(
        Array.isArray(raw.dob_exclude_dates)
          ? raw.dob_exclude_dates.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
          : []
      );
      const synonymMap: Record<string, string[]> = {};
      if (raw.biomarker_synonyms && typeof raw.biomarker_synonyms === "object") {
        for (const [k, v] of Object.entries(raw.biomarker_synonyms as Record<string, unknown>)) {
          if (Array.isArray(v)) {
            synonymMap[k] = v.filter((a): a is string => typeof a === "string");
          }
        }
      }
      return { defaultPerson, dobExcludeDates, synonymMap };
    }
  } catch {
    // fall through to defaults
  }
  return { defaultPerson: "Patient", dobExcludeDates: new Set(), synonymMap: {} };
}

export function makeDedupKey(...parts: Array<string | number | null | undefined>): string {
  const joined = parts.map((p) => (p == null ? "" : String(p).trim())).join("|");
  return crypto.createHash("sha256").update(joined, "utf-8").digest("hex");
}

function formatPythonG(num: number): string {
  if (!Number.isFinite(num)) return String(num);
  return String(Number(num.toPrecision(6)));
}

export function makeLabDedupKey(
  person: string,
  testDate: string | null | undefined,
  canonicalName: string,
  valueNum: number | null | undefined,
  valueText: string | null | undefined
): string {
  const valNorm =
    valueNum != null && Number.isFinite(valueNum)
      ? formatPythonG(valueNum)
      : String(valueText ?? "")
          .trim()
          .toLowerCase()
          .replace(/\s+/g, " ");
  return makeDedupKey(person, testDate ?? "", canonicalName, valNorm);
}

export function stripBiomarkerFootnotes(rawName: string): string {
  return rawName
    .replace(/\(\d+\)/g, "")
    .replace(/[*†‡^#]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function normBiomarkerKey(text: string): string {
  return stripBiomarkerFootnotes(text).toLowerCase().replace(/[,:;]+$/g, "");
}

export function canonicalizeBiomarker(
  rawName: string,
  synonymMap: Record<string, string[]>
): string {
  if (!rawName) return "";
  const stripped = stripBiomarkerFootnotes(rawName);
  const norm = normBiomarkerKey(stripped);
  for (const [canonical, aliases] of Object.entries(synonymMap)) {
    if (norm === normBiomarkerKey(canonical)) return canonical;
    for (const alias of aliases) {
      if (norm === normBiomarkerKey(alias)) return canonical;
    }
  }
  for (const [canonical, aliases] of Object.entries(synonymMap)) {
    for (const alias of aliases) {
      const a = normBiomarkerKey(alias);
      if (
        a.length >= 6 &&
        !EXACT_ONLY_ALIASES.has(a) &&
        (norm.startsWith(`${a} `) || norm.startsWith(`${a},`))
      ) {
        return canonical;
      }
    }
  }
  return stripped;
}

export function parseValidDate(
  raw: unknown,
  dobExcludes?: ReadonlySet<string>
): string | null {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (dobExcludes) {
    for (const d of dobExcludes) {
      if (s.startsWith(d)) return null;
    }
  }
  const m = /^(199\d|20[0-2]\d|2030)(?:-(0[1-9]|1[0-2])(?:-(0[1-9]|[12]\d|3[01]))?)?/.exec(s);
  return m ? m[0] : null;
}

export function parseFloatValue(raw: unknown): number | null {
  if (raw == null) return null;
  const cleaned = String(raw).trim().replace(/^[<>=]+/, "").replace(/,/g, "");
  const m = /^-?\d+(?:\.\d+)?/.exec(cleaned);
  if (!m) return null;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : null;
}

export function parseRefBounds(refText: string | null): [number | null, number | null] {
  if (!refText) return [null, null];
  const m = /(\d+(?:\.\d+)?)\s*[-–]\s*(\d+(?:\.\d+)?)/.exec(refText);
  if (!m) return [null, null];
  const lo = Number(m[1]);
  const hi = Number(m[2]);
  return Number.isFinite(lo) && Number.isFinite(hi) ? [lo, hi] : [null, null];
}

export function normalizeFlag(rawFlag: unknown): string | null {
  if (rawFlag == null) return null;
  const f = String(rawFlag).trim().toUpperCase();
  const mapping: Record<string, string> = {
    H: "H",
    HIGH: "H",
    HH: "HH",
    "CRITICAL HIGH": "HH",
    L: "L",
    LOW: "L",
    LL: "LL",
    "CRITICAL LOW": "LL",
    A: "A",
    ABNORMAL: "A",
  };
  return mapping[f] ?? null;
}

export function parseJsonObjectFromText(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  try {
    const direct: unknown = JSON.parse(trimmed);
    if (direct && typeof direct === "object" && !Array.isArray(direct)) {
      return direct as Record<string, unknown>;
    }
  } catch {
    // fall through
  }

  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fence?.[1]) {
    try {
      const inner: unknown = JSON.parse(fence[1].trim());
      if (inner && typeof inner === "object" && !Array.isArray(inner)) {
        return inner as Record<string, unknown>;
      }
    } catch {
      // fall through
    }
  }

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const slice = trimmed.slice(firstBrace, lastBrace + 1);
    const parsed: unknown = JSON.parse(slice);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  }
  throw new Error("AI response did not contain a valid JSON object.");
}

export function applyExtractedPayloadToDb(
  docId: number,
  data: Record<string, unknown>,
  cfg: VaultExtractorConfig = loadVaultExtractorConfig()
): {
  summary: string | null;
  labsAdded: number;
  eventsAdded: number;
  medsAdded: number;
  immsAdded: number;
} {
  return withWriteDb((db) => {
    const docRow = db
      .prepare(
        "SELECT id, filename, title, category, doc_date, date_source, doc_type, provider, facility, summary FROM documents WHERE id = ?"
      )
      .get(docId) as
      | {
          id: number;
          filename: string;
          title: string | null;
          category: string;
          doc_date: string | null;
          date_source: string | null;
          doc_type: string;
          provider: string | null;
          facility: string | null;
          summary: string | null;
        }
      | undefined;

    if (!docRow) {
      throw new Error(`Document #${docId} not found.`);
    }

    const aiDate = parseValidDate(data.doc_date, cfg.dobExcludeDates);
    const rawType = typeof data.doc_type === "string" ? data.doc_type.trim().toLowerCase() : "";
    const aiType = VALID_DOC_TYPES.has(rawType) ? rawType : "";
    const aiTitle = typeof data.title === "string" ? data.title.trim() : "";
    const aiProvider = typeof data.provider === "string" ? data.provider.trim() : "";
    const aiFacility = typeof data.facility === "string" ? data.facility.trim() : "";
    const aiSummary = typeof data.summary === "string" ? data.summary.trim() : "";

    const existingDate = docRow.doc_date ?? "";
    const existingSrc = docRow.date_source ?? "";
    const improveDate = Boolean(
      aiDate &&
        (aiDate.length > existingDate.length ||
          existingSrc === "auto" ||
          existingSrc === "file_mtime" ||
          existingSrc === "filename" ||
          existingSrc === "filename_year" ||
          existingSrc === "text_year")
    );
    const newDate = improveDate ? aiDate : existingDate || null;
    const newDateSrc = improveDate ? "ai_structured" : existingSrc || null;
    const newType = aiType && aiType !== "other" ? aiType : docRow.doc_type;
    const mappedCat = aiType && aiType !== "other" ? categoryForDocType(newType, "") : docRow.category;
    const newCategory =
      mappedCat === "admin" || mappedCat === "prep" ? mappedCat : docRow.category;
    const newTitle =
      aiTitle && isGenericDocumentTitle(docRow.title, docRow.filename) ? aiTitle : docRow.title;
    const newProvider = aiProvider || docRow.provider;
    const newFacility = aiFacility || docRow.facility;
    const newSummary = aiSummary || docRow.summary;
    const effectiveDocDate = newDate;

    let labsAdded = 0;
    let eventsAdded = 0;
    let medsAdded = 0;
    let immsAdded = 0;

    db.exec("BEGIN");
    try {
      db.prepare(
        `UPDATE documents
         SET summary = ?,
             doc_date = ?,
             date_source = ?,
             doc_type = ?,
             category = ?,
             title = ?,
             provider = ?,
             facility = ?,
             extraction_status = 'ai_structured'
         WHERE id = ?`
      ).run(newSummary, newDate, newDateSrc, newType, newCategory, newTitle, newProvider, newFacility, docId);

      const labStmt = db.prepare(
        `INSERT OR IGNORE INTO lab_results (
           person, test_date, canonical_name, raw_name, value_num,
           value_text, unit, ref_low, ref_high, ref_text, flag,
           loinc_code, source_system, document_id, page_num, notes, dedup_key
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'ai_inapp', ?, ?, NULL, ?)`
      );
      const rawLabs = Array.isArray(data.lab_results) ? data.lab_results : [];
      for (const item of rawLabs) {
        if (!item || typeof item !== "object") continue;
        const lr = item as Record<string, unknown>;
        const rawName = typeof lr.raw_name === "string" ? lr.raw_name.trim() : "";
        const valueText = lr.value_text == null ? "" : String(lr.value_text).trim();
        if (!rawName || !valueText) continue;
        const testDate = parseValidDate(lr.test_date, cfg.dobExcludeDates) ?? effectiveDocDate;
        const canon = canonicalizeBiomarker(rawName, cfg.synonymMap);
        const unit = typeof lr.unit === "string" && lr.unit.trim() ? lr.unit.trim() : null;
        const refText = typeof lr.ref_text === "string" && lr.ref_text.trim() ? lr.ref_text.trim() : null;
        const [refLow, refHigh] = parseRefBounds(refText);
        const valNum = parseFloatValue(valueText);
        const flag = normalizeFlag(lr.flag);
        const pageNum =
          typeof lr.page_num === "number" && Number.isInteger(lr.page_num) && lr.page_num > 0
            ? lr.page_num
            : null;
        const dkey = makeLabDedupKey(cfg.defaultPerson, testDate, canon, valNum, valueText);
        const res = labStmt.run(
          cfg.defaultPerson,
          testDate,
          canon,
          rawName,
          valNum,
          valueText,
          unit,
          refLow,
          refHigh,
          refText,
          flag,
          docId,
          pageNum,
          dkey
        );
        labsAdded += Number(res.changes);
      }

      const evStmt = db.prepare(
        `INSERT OR IGNORE INTO events (
           person, event_date, category, title, provider, facility, findings, document_id, dedup_key
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      const rawEvents = Array.isArray(data.events) ? data.events : [];
      for (const item of rawEvents) {
        if (!item || typeof item !== "object") continue;
        const ev = item as Record<string, unknown>;
        const title = typeof ev.title === "string" ? ev.title.trim() : "";
        if (!title) continue;
        const evDate = parseValidDate(ev.event_date, cfg.dobExcludeDates) ?? effectiveDocDate;
        const cat =
          (typeof ev.category === "string" && ev.category.trim().toLowerCase()) ||
          aiType ||
          "clinical";
        const findings =
          typeof ev.findings === "string" && ev.findings.trim() ? ev.findings.trim() : null;
        const dkey = makeDedupKey("ai_event", evDate ?? "", title.toLowerCase(), docId);
        const res = evStmt.run(
          cfg.defaultPerson,
          evDate,
          cat,
          title,
          aiProvider || null,
          aiFacility || null,
          findings,
          docId,
          dkey
        );
        eventsAdded += Number(res.changes);
      }

      const medStmt = db.prepare(
        `INSERT OR IGNORE INTO medications (
           person, name, dosage, status, start_date, end_date, prescriber, source_system, document_id, dedup_key
         ) VALUES (?, ?, ?, ?, ?, NULL, ?, 'ai_inapp', ?, ?)`
      );
      const rawMeds = Array.isArray(data.medications) ? data.medications : [];
      for (const item of rawMeds) {
        if (!item || typeof item !== "object") continue;
        const md = item as Record<string, unknown>;
        const mname = typeof md.name === "string" ? md.name.trim() : "";
        if (!mname) continue;
        const dosage = typeof md.dosage === "string" && md.dosage.trim() ? md.dosage.trim() : null;
        const status = typeof md.status === "string" && md.status.trim() ? md.status.trim() : null;
        const startDate = parseValidDate(md.start_date, cfg.dobExcludeDates) ?? effectiveDocDate;
        const dkey = makeDedupKey("ai_med", mname.toLowerCase(), dosage ?? "", startDate ?? "");
        const res = medStmt.run(
          cfg.defaultPerson,
          mname,
          dosage,
          status,
          startDate,
          aiProvider || null,
          docId,
          dkey
        );
        medsAdded += Number(res.changes);
      }

      const immStmt = db.prepare(
        `INSERT OR IGNORE INTO immunizations (
           person, vaccine_name, admin_date, source_system, document_id, dedup_key
         ) VALUES (?, ?, ?, 'ai_inapp', ?, ?)`
      );
      const rawImms = Array.isArray(data.immunizations) ? data.immunizations : [];
      for (const item of rawImms) {
        if (!item || typeof item !== "object") continue;
        const imm = item as Record<string, unknown>;
        const vname = typeof imm.vaccine_name === "string" ? imm.vaccine_name.trim() : "";
        if (!vname) continue;
        const adminDate = parseValidDate(imm.admin_date, cfg.dobExcludeDates) ?? effectiveDocDate;
        const dkey = makeDedupKey("ai_imm", vname.toLowerCase(), adminDate ?? "");
        const res = immStmt.run(cfg.defaultPerson, vname, adminDate, docId, dkey);
        immsAdded += Number(res.changes);
      }

      const totalRows = labsAdded + eventsAdded + medsAdded + immsAdded;
      db.prepare(
        `INSERT INTO ingest_runs (run_at, source, files_scanned, files_added, rows_added, notes)
         VALUES (?, 'ai_inapp_extract', 1, 1, ?, ?)`
      ).run(
        new Date().toISOString().slice(0, 19),
        totalRows,
        `doc_id=${docId}, labs=${labsAdded}, events=${eventsAdded}, meds=${medsAdded}, imms=${immsAdded}`
      );

      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }

    return {
      summary: newSummary,
      labsAdded,
      eventsAdded,
      medsAdded,
      immsAdded,
    };
  });
}

export async function analyzeDocumentWithAi(
  docId: number,
  options: DocumentAiExtractOptions = {}
): Promise<DocumentAiExtractResult> {
  const doc = withDb(
    (db) =>
      db
        .prepare(
          "SELECT id, sha256, filename, title, doc_date, doc_type, provider, extracted_text FROM documents WHERE id = ?"
        )
        .get(docId) as
        | {
            id: number;
            sha256: string | null;
            filename: string;
            title: string | null;
            doc_date: string | null;
            doc_type: string;
            provider: string | null;
            extracted_text: string | null;
          }
        | undefined
  );

  if (!doc) {
    throw Object.assign(new Error(`Document #${docId} not found.`), { statusCode: 404 });
  }

  const rawText = (doc.extracted_text ?? "").trim();
  if (!rawText) {
    throw Object.assign(
      new Error("This document has no extracted text yet. Run OCR first, then try AI Extract."),
      { statusCode: 400 }
    );
  }

  const settings = readAiSettings();
  const providerCfg = getProviderConfig(settings, "extract");
  const useMask = options.piiMaskingEnabled ?? settings.piiMaskingEnabled;
  const strict = options.piiStrictMode ?? settings.piiStrictMode;

  const userPayload = [
    `Filename: ${doc.filename}`,
    `Title: ${doc.title ?? ""}`,
    `Existing Date: ${doc.doc_date ?? ""}`,
    `Existing Type: ${doc.doc_type}`,
    `Existing Provider: ${doc.provider ?? ""}`,
    "",
    "Document Text:",
    rawText.slice(0, 36_000),
  ].join("\n");

  const phiCtx = useMask ? collectVaultPhiContext(settings) : null;
  const masked = useMask && phiCtx
    ? maskPhi(userPayload, {
        strict,
        patientNames: phiCtx.patientNames,
        dobDates: phiCtx.dobDates,
      })
    : { maskedText: userPayload, redactionCount: 0, tokenTypes: {}, map: new Map<string, string>() };

  const responseText = await callAiProvider({
    ...providerCfg,
    systemPrompt: EXTRACT_SYSTEM_PROMPT,
    userPrompt: masked.maskedText,
    jsonMode: true,
  });

  const parsed = parseJsonObjectFromText(responseText);
  if (useMask && masked.map.size > 0) {
    if (typeof parsed.title === "string") {
      parsed.title = unmaskPhi(parsed.title, masked.map);
    }
    if (typeof parsed.summary === "string") {
      parsed.summary = unmaskPhi(parsed.summary, masked.map);
    }
    if (Array.isArray(parsed.events)) {
      for (const item of parsed.events) {
        if (!item || typeof item !== "object") continue;
        const ev = item as Record<string, unknown>;
        if (typeof ev.title === "string") ev.title = unmaskPhi(ev.title, masked.map);
        if (typeof ev.findings === "string") ev.findings = unmaskPhi(ev.findings, masked.map);
      }
    }
  }
  const vaultCfg = loadVaultExtractorConfig();
  const applied = applyExtractedPayloadToDb(docId, parsed, vaultCfg);

  let savedExtractionPath: string | null = null;
  if (options.persistJson !== false && doc.sha256 && !isVaultEncrypted()) {
    try {
      const extractionsDir = path.join(path.dirname(getDbPath()), "extractions");
      fs.mkdirSync(extractionsDir, { recursive: true });
      const targetPath = path.join(extractionsDir, `${doc.sha256}.json`);
      fs.writeFileSync(
        targetPath,
        JSON.stringify({ sha256: doc.sha256, mode: "text_md", ...parsed }, null, 2),
        "utf-8"
      );
      savedExtractionPath = targetPath;
    } catch {
      savedExtractionPath = null;
    }
  }

  return {
    ok: true,
    documentId: docId,
    model: `${providerCfg.provider}:${providerCfg.model}`,
    piiRedactionCount: masked.redactionCount,
    summary: applied.summary,
    labsAdded: applied.labsAdded,
    eventsAdded: applied.eventsAdded,
    medsAdded: applied.medsAdded,
    immsAdded: applied.immsAdded,
    savedExtractionPath,
  };
}
