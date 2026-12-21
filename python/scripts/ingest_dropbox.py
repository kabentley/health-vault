"""Ingest medical documents, imaging indexes, and cardio CSVs from Dropbox into HealthVault."""

from __future__ import annotations

import csv
import datetime as dt
import re
import sys
from pathlib import Path
from typing import Any

import docx
import pymupdf

sys.path.insert(0, str(Path(__file__).resolve().parent))
from db import (
    canonicalize_biomarker,
    connect_write,
    load_config,
    make_dedup_key,
    make_lab_dedup_key,
    sha256_file,
)


SUPPORTED_DOC_EXTS = {".pdf", ".docx", ".txt", ".md"}
IMAGING_ARCHIVE_EXTS = {".7z"}

MONTH_MAP = {
    "jan": 1, "january": 1,
    "feb": 2, "february": 2,
    "mar": 3, "march": 3,
    "apr": 4, "april": 4,
    "may": 5,
    "jun": 6, "june": 6,
    "jul": 7, "july": 7,
    "aug": 8, "august": 8,
    "sep": 9, "sept": 9, "september": 9,
    "oct": 10, "october": 10,
    "nov": 11, "november": 11,
    "dec": 12, "december": 12,
}

PROVIDER_PATTERNS = [
    ("Quest Diagnostics", re.compile(r"quest\s+diagnostics?", re.I)),
    ("CenterWell Pharmacy", re.compile(r"centerwell", re.I)),
    ("LabCorp", re.compile(r"labcorp", re.I)),
    ("Humana", re.compile(r"\bhumana\b", re.I)),
    ("Cigna", re.compile(r"\bcigna\b", re.I)),
    ("Mutual of Omaha", re.compile(r"mutu?al\s+of\s+omaha", re.I)),
    ("Transamerica", re.compile(r"transamerica", re.I)),
    ("Medicare / SSA", re.compile(r"\bmedicare\b|social\s+security\s+administration", re.I)),
]


def _matches_any(text: str, patterns: list[re.Pattern[str]]) -> bool:
    return any(p.search(text) for p in patterns)


def _valid_date_parts(y: int, m: int, d: int, dob_excludes: set[str]) -> str | None:
    if y < 1990 or y > 2030 or not (1 <= m <= 12) or not (1 <= d <= 31):
        return None
    try:
        iso = dt.date(y, m, d).isoformat()
    except ValueError:
        return None
    if iso in dob_excludes:
        return None
    return iso


def _parse_date_string(raw: str, dob_excludes: set[str]) -> str | None:
    raw = raw.strip()
    if raw in dob_excludes:
        return None
    # YYYY-MM-DD or YYYY/MM/DD or YYYY_MM_DD
    m = re.match(r"^(19\d{2}|20\d{2})[-/_](\d{1,2})[-/_](\d{1,2})$", raw)
    if m:
        return _valid_date_parts(int(m.group(1)), int(m.group(2)), int(m.group(3)), dob_excludes)
    # YYYYMMDD
    m = re.match(r"^(19\d{2}|20\d{2})(\d{2})(\d{2})$", raw)
    if m:
        return _valid_date_parts(int(m.group(1)), int(m.group(2)), int(m.group(3)), dob_excludes)
    # MMDDYYYY (ScanSnap prefix like 02012025_...)
    m = re.match(r"^(\d{2})(\d{2})(19\d{2}|20\d{2})$", raw)
    if m:
        return _valid_date_parts(int(m.group(3)), int(m.group(1)), int(m.group(2)), dob_excludes)
    # MM/DD/YYYY or MM-DD-YYYY or MM_DD_YYYY
    m = re.match(r"^(\d{1,2})[-/_](\d{1,2})[-/_](19\d{2}|20\d{2})$", raw)
    if m:
        return _valid_date_parts(int(m.group(3)), int(m.group(1)), int(m.group(2)), dob_excludes)
    # Month DD, YYYY
    m = re.match(r"^([A-Za-z]+)\s+(\d{1,2}),?\s+(19\d{2}|20\d{2})$", raw)
    if m:
        mon = MONTH_MAP.get(m.group(1).lower())
        if mon:
            return _valid_date_parts(int(m.group(3)), mon, int(m.group(2)), dob_excludes)
    return None


def extract_doc_date(
    text: str, filename: str, mtime_iso: str, dob_excludes: set[str]
) -> tuple[str, str]:
    """Return (date_iso_or_ym, date_source) preferring clinical labels in text, ignoring DOB."""
    if text:
        label_regex = re.compile(
            r"(?:Collection\s+Date|Date\s+Collected|Specimen\s+Collected|Date\s+of\s+Service|"
            r"Service\s+Date|Exam\s+Date|Study\s+Date|Procedure\s+Date|Report\s+Date|"
            r"Reported\s+Date|Visit\s+Date|Discharge\s+Date|Test\s+Date|Date\s+of\s+Exam)"
            r"\s*[:\-]?\s*("
            r"(?:19\d{2}|20\d{2})[-/]\d{1,2}[-/]\d{1,2}"
            r"|\d{1,2}[-/]\d{1,2}[-/](?:19\d{2}|20\d{2})"
            r"|[A-Za-z]{3,9}\s+\d{1,2},?\s+(?:19\d{2}|20\d{2})"
            r")",
            re.I,
        )
        for match in label_regex.finditer(text[:8000]):
            parsed = _parse_date_string(match.group(1), dob_excludes)
            if parsed:
                return parsed, "text_label"

    # Filename explicit date patterns (ignoring configured DOB dates)
    fn = Path(filename).stem
    fn_patterns = [
        r"\b(19\d{2}|20\d{2})[-_](\d{1,2})[-_](\d{1,2})\b",
        r"(?:^|[^0-9])(19\d{2}|20\d{2})(\d{2})(\d{2})(?:[^0-9]|$)",
        r"(?:^|[^0-9])(\d{2})(\d{2})(19\d{2}|20\d{2})(?:[^0-9]|$)",
        r"\b(\d{1,2})[-_](\d{1,2})[-_](19\d{2}|20\d{2})\b",
    ]
    for pat in fn_patterns:
        for m in re.finditer(pat, fn):
            token = "".join(m.groups()) if pat.endswith("(?:[^0-9]|$)") and len(m.groups()) == 3 else m.group(0).strip("_- ")
            # Reconstruct cleanly from groups
            g = m.groups()
            if len(g) == 3:
                if len(g[0]) == 4:
                    parsed = _valid_date_parts(int(g[0]), int(g[1]), int(g[2]), dob_excludes)
                elif len(g[2]) == 4:
                    parsed = _valid_date_parts(int(g[2]), int(g[0]), int(g[1]), dob_excludes)
                else:
                    parsed = _parse_date_string(token, dob_excludes)
                if parsed:
                    return parsed, "filename"

    # Month-Year in filename like "4-2022", "Nov 2019", "8-27-2014"
    m = re.search(r"\b(\d{1,2})[-_](19\d{2}|20\d{2})\b", fn)
    if m:
        mon, yr = int(m.group(1)), int(m.group(2))
        if 1990 <= yr <= 2030 and 1 <= mon <= 12:
            return f"{yr:04d}-{mon:02d}", "filename_ym"

    m = re.search(r"\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*[\s_-]+(19\d{2}|20\d{2})\b", fn, re.I)
    if m:
        mon = MONTH_MAP.get(m.group(1).lower()[:3])
        yr = int(m.group(2))
        if mon and 1990 <= yr <= 2030:
            return f"{yr:04d}-{mon:02d}", "filename_ym"

    # Year-only in filename (e.g. "Annual Physical 2023")
    m = re.search(r"\b(199\d|20[0-2]\d)\b", fn)
    if m:
        return f"{m.group(1)}", "filename_year"

    # Year-only from text if nothing else
    if text:
        m = re.search(r"\b(20[0-2]\d)\b", text[:2500])
        if m:
            return f"{m.group(1)}", "text_year"

    return mtime_iso[:10], "file_mtime"


def classify_document(
    rel_or_full_path: str,
    filename: str,
    text: str,
    admin_patterns: list[re.Pattern[str]],
    prep_patterns: list[re.Pattern[str]],
) -> tuple[str, str]:
    """Return (category, doc_type)."""
    combined = f"{rel_or_full_path} {filename} {text[:2500]}"
    if Path(filename).suffix.lower() in IMAGING_ARCHIVE_EXTS:
        return "imaging", "imaging"
    if _matches_any(rel_or_full_path, admin_patterns) or _matches_any(filename, admin_patterns):
        if re.search(r"medicare|cms-l564|social security", combined, re.I):
            return "admin", "medicare"
        if re.search(r"receipt|payment|invoice|dental arts", combined, re.I):
            return "admin", "receipt"
        return "admin", "insurance"
    if _matches_any(rel_or_full_path, prep_patterns) or _matches_any(filename, prep_patterns):
        return "prep", "prep"

    if re.search(r"blood\s+pressure\s+readings", combined, re.I):
        return "clinical", "blood_pressure"
    if re.search(r"pathology\s+report|surgical\s+pathology|biopsy", combined, re.I):
        return "clinical", "pathology"
    if re.search(r"colonoscopy|endoscopy|esophagogastroduodenoscopy|procedure\s+order|discharge\s+instructions", combined, re.I):
        return "clinical", "procedure"
    if re.search(r"\bmri\b|\bct\s+scan\b|computed\s+tomography|radiology|x-ray|spinexray|study\s+result", combined, re.I):
        return "clinical", "imaging"
    if re.search(r"quest\s+diagnostics|labcorp|blood\s+test|\blabs?\b|myeloperoxidase|lipid\s+panel|comprehensive\s+metabolic|hemoglobin\s+a1c|health\s+screening", combined, re.I):
        return "clinical", "lab"
    if re.search(r"physical|internal\s+medicine|wellness\s+exam", combined, re.I):
        return "clinical", "physical"
    if re.search(r"dental\s+arts|dentist", combined, re.I):
        return "clinical", "dental"
    if re.search(r"pharmacy|prescription|movip|rx", combined, re.I):
        return "clinical", "pharmacy"
    if re.search(r"kidney\s+stone|hospital|medical\s+center|gastroenterology|cardiology|urology", combined, re.I):
        return "clinical", "clinical_note"
    return "clinical", "other"


def detect_provider_facility(filename: str, text: str) -> tuple[str | None, str | None]:
    sample = f"{filename}\n{text[:4000]}"
    hits: list[str] = []
    for label, pat in PROVIDER_PATTERNS:
        if pat.search(sample):
            hits.append(label)
    if not hits:
        return None, None
    provider = hits[0]
    facility = hits[1] if len(hits) > 1 else hits[0]
    return provider, facility


def extract_pdf_content(pdf_path: Path) -> tuple[str, int, int, int]:
    """Return (extracted_text, page_count, ocr_char_count, needs_vision_ocr)."""
    doc = pymupdf.open(str(pdf_path))
    try:
        page_count = len(doc)
        pages_text: list[str] = []
        for idx, page in enumerate(doc, start=1):
            t = page.get_text("text") or ""
            pages_text.append(f"--- Page {idx} ---\n{t.strip()}")
        full_text = "\n\n".join(pages_text).strip()
        non_ws = re.sub(r"\s+", "", full_text)
        char_count = len(non_ws)
        alnum_count = len(re.findall(r"[A-Za-z0-9.,:/()%-]", non_ws))
        ratio = (alnum_count / char_count) if char_count > 0 else 0.0
        chars_per_page = (char_count / page_count) if page_count > 0 else 0.0
        needs_ocr = 1 if (page_count > 0 and (chars_per_page < 120 or ratio < 0.72)) else 0
        return full_text, page_count, char_count, needs_ocr
    finally:
        doc.close()


def extract_docx_content(docx_path: Path) -> tuple[str, int, int, int]:
    d = docx.Document(str(docx_path))
    lines = [p.text.strip() for p in d.paragraphs if p.text and p.text.strip()]
    for table in d.tables:
        for row in table.rows:
            cells = [c.text.strip() for c in row.cells if c.text.strip()]
            if cells:
                lines.append(" | ".join(cells))
    full_text = "\n".join(lines).strip()
    char_count = len(re.sub(r"\s+", "", full_text))
    return full_text, 1, char_count, 0


def make_summary(text: str, filename: str) -> str:
    if not text:
        return f"Document indexed from {filename} (no embedded text; requires vision OCR)."
    lines = []
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("--- Page "):
            continue
        if len(line) < 4:
            continue
        lines.append(line)
        if sum(len(x) for x in lines) >= 320 or len(lines) >= 6:
            break
    joined = " | ".join(lines)
    return joined[:400] if joined else f"Indexed {filename}"


def parse_clean_lab_lines(
    text: str,
    test_date: str | None,
    document_id: int,
    synonym_map: dict[str, list[str]],
    person: str = "Patient",
) -> list[dict[str, Any]]:
    """Conservatively extract well-formed lab rows from clean digital lab PDFs."""
    if not text or not test_date:
        return []
    known_aliases: set[str] = set()
    for canon, aliases in synonym_map.items():
        known_aliases.add(canon.lower())
        for a in aliases:
            known_aliases.add(a.lower())

    rows: list[dict[str, Any]] = []
    page_num = 1
    # Match lines like: "LDL Cholesterol 98 mg/dL 0-99" or "Hemoglobin A1c 5.6 % <5.7" or "Glucose 95 H 65-99 mg/dL"
    line_re = re.compile(
        r"^([A-Za-z][A-Za-z0-9 ,()/%.-]{1,48}?)\s+"
        r"([<>]?\d+(?:\.\d+)?)\s*"
        r"(H|L|HIGH|LOW|A|ABNORMAL)?\s*"
        r"(?:(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)|([<>]=?\s*\d+(?:\.\d+)?))?\s*"
        r"([A-Za-z/%0-9*^]+(?:/[A-Za-z0-9]+)*)?$"
    )
    for raw_line in text.splitlines():
        line = re.sub(r"\s+", " ", raw_line.strip())
        if line.startswith("--- Page "):
            m_pg = re.search(r"Page\s+(\d+)", line)
            if m_pg:
                page_num = int(m_pg.group(1))
            continue
        m = line_re.match(line)
        if not m:
            continue
        raw_name = m.group(1).strip(" :-")
        canon = canonicalize_biomarker(raw_name, synonym_map)
        if canon == raw_name and raw_name.lower() not in known_aliases:
            continue
        val_str = m.group(2)
        try:
            val_num = float(val_str.lstrip("<>"))
        except ValueError:
            val_num = None
        flag = m.group(3)
        ref_low = float(m.group(4)) if m.group(4) else None
        ref_high = float(m.group(5)) if m.group(5) else None
        ref_text = (
            f"{m.group(4)}-{m.group(5)}"
            if m.group(4) and m.group(5)
            else (m.group(6) or None)
        )
        unit = m.group(7)
        dedup = make_lab_dedup_key(person, test_date, canon, val_num, val_str)
        rows.append(
            {
                "person": person,
                "test_date": test_date,
                "canonical_name": canon,
                "raw_name": raw_name,
                "value_num": val_num,
                "value_text": val_str,
                "unit": unit,
                "ref_low": ref_low,
                "ref_high": ref_high,
                "ref_text": ref_text,
                "flag": flag,
                "loinc_code": None,
                "source_system": "dropbox_pdf",
                "document_id": document_id,
                "page_num": page_num,
                "notes": None,
                "dedup_key": dedup,
            }
        )
    return rows


def parse_workout_datetime(raw: str) -> str | None:
    raw = raw.strip()
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%m/%d/%Y %H:%M", "%m/%d/%Y %H:%M:%S"):
        try:
            return dt.datetime.strptime(raw, fmt).strftime("%Y-%m-%d %H:%M:%S")
        except ValueError:
            continue
    return None


def parse_duration_minutes(raw: str) -> float | None:
    raw = raw.strip()
    if not raw:
        return None
    parts = raw.split(":")
    try:
        if len(parts) == 2:
            return round(int(parts[0]) + int(parts[1]) / 60.0, 2)
        if len(parts) == 3:
            return round(int(parts[0]) * 60 + int(parts[1]) + int(parts[2]) / 60.0, 2)
    except ValueError:
        return None
    return None


def _to_float(val: str | None) -> float | None:
    if not val or not val.strip():
        return None
    try:
        return float(val.strip())
    except ValueError:
        return None


def ingest_running_csvs(conn, running_dir: Path, glob_pat: str, person: str = "Patient") -> tuple[int, int]:
    files_scanned = 0
    rows_added = 0
    if not running_dir.exists():
        return 0, 0
    for csv_path in sorted(running_dir.glob(glob_pat)):
        files_scanned += 1
        with csv_path.open("r", encoding="utf-8-sig", newline="") as f:
            reader = csv.DictReader(f)
            for row in reader:
                w_date = parse_workout_datetime(row.get("Date", ""))
                if not w_date:
                    continue
                activity = (row.get("Type") or "Workout").strip()
                dist = _to_float(row.get("Distance (mi)"))
                dur_min = parse_duration_minutes(row.get("Duration", ""))
                cal = _to_float(row.get("Calories Burned"))
                avg_hr = _to_float(row.get("Average Heart Rate (bpm)"))
                dedup = make_dedup_key("runkeeper_csv", w_date, activity, dist, dur_min)
                cur = conn.execute(
                    """
                    INSERT OR IGNORE INTO workouts (
                        person, workout_date, activity_type, duration_min,
                        distance_miles, calories, avg_hr, source_system, source_file, dedup_key
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        person,
                        w_date,
                        activity,
                        dur_min,
                        dist,
                        cal,
                        avg_hr,
                        "runkeeper_csv",
                        str(csv_path),
                        dedup,
                    ),
                )
                rows_added += cur.rowcount
    return files_scanned, rows_added


def gather_candidate_files(cfg: dict[str, Any]) -> list[tuple[Path, str]]:
    """Return list of (path, source_origin) respecting exclude and allowlist rules."""
    exclude_res = [re.compile(p, re.I) for p in cfg.get("exclude_path_patterns", [])]
    scansnap_allow_re = re.compile(
        cfg["dropbox_sources"]["scansnap_allowlist_regex"], re.I
    )

    candidates: list[tuple[Path, str]] = []
    seen_paths: set[str] = set()

    def add_if_valid(p: Path, origin: str, ignore_excludes: bool = False) -> None:
        s = str(p)
        if s.lower() in seen_paths:
            return
        if not ignore_excludes and _matches_any(s, exclude_res):
            return
        seen_paths.add(s.lower())
        candidates.append((p, origin))

    # 1. Medical root
    med_root = Path(cfg["dropbox_sources"]["medical_root"])
    if med_root.exists():
        for p in sorted(med_root.rglob("*")):
            if not p.is_file():
                continue
            ext = p.suffix.lower()
            if ext not in SUPPORTED_DOC_EXTS and ext not in IMAGING_ARCHIVE_EXTS:
                continue
            # Skip DICOM CD viewer autorun files
            if "dicom" in p.name.lower() or p.name.lower() in {"autorun.bat", "autorun.inf", "discview.htm"}:
                continue
            add_if_valid(p, "dropbox_medical")

    # 2. Extra files
    for extra in cfg["dropbox_sources"].get("extra_files", []):
        ep = Path(extra)
        if ep.exists() and ep.is_file():
            add_if_valid(ep, "dropbox_root")

    # 3. ScanSnap - home (medical allowlist)
    ss_dir = Path(cfg["dropbox_sources"]["scansnap_dir"])
    if ss_dir.exists():
        for p in sorted(ss_dir.iterdir()):
            if not p.is_file():
                continue
            if p.suffix.lower() not in SUPPORTED_DOC_EXTS:
                continue
            if scansnap_allow_re.search(p.name):
                add_if_valid(p, "dropbox_scansnap")

    # 4. inbox/manual
    manual_dir = Path(cfg["vault_root"]) / "inbox" / "manual"
    if manual_dir.exists():
        for p in sorted(manual_dir.rglob("*")):
            if p.is_file() and p.suffix.lower() in SUPPORTED_DOC_EXTS:
                add_if_valid(p, "inbox_manual", ignore_excludes=True)

    return candidates


def ingest_dropbox(config_path: str | Path | None = None) -> dict[str, int]:
    cfg = load_config(config_path)
    dob_excludes = set(cfg.get("dob_exclude_dates", []))
    admin_res = [re.compile(p, re.I) for p in cfg.get("admin_path_patterns", [])]
    prep_res = [re.compile(p, re.I) for p in cfg.get("prep_path_patterns", [])]
    synonym_map = cfg.get("biomarker_synonyms", {})
    default_person = cfg.get("default_person", "Patient")

    conn = connect_write(cfg["db_path"])
    files_scanned = 0
    files_added = 0
    labs_added = 0
    events_added = 0
    errors = 0

    try:
        candidates = gather_candidate_files(cfg)
        for path, origin in candidates:
            files_scanned += 1
            try:
                file_hash = sha256_file(path)
                existing = conn.execute(
                    "SELECT id FROM documents WHERE sha256 = ?", (file_hash,)
                ).fetchone()
                if existing:
                    continue

                stat = path.stat()
                mtime_iso = dt.datetime.fromtimestamp(stat.st_mtime).isoformat(timespec="seconds")
                ext = path.suffix.lower()

                if ext == ".pdf":
                    text, pages, char_count, needs_ocr = extract_pdf_content(path)
                    status = "needs_vision_ocr" if needs_ocr else "extracted"
                elif ext == ".docx":
                    text, pages, char_count, needs_ocr = extract_docx_content(path)
                    status = "extracted"
                elif ext in {".txt", ".md"}:
                    text = path.read_text(encoding="utf-8", errors="replace").strip()
                    pages = 1
                    char_count = len(re.sub(r"\s+", "", text))
                    needs_ocr = 0
                    status = "extracted"
                elif ext in IMAGING_ARCHIVE_EXTS:
                    text = (
                        f"Medical imaging archive ({path.name}, "
                        f"{round(stat.st_size / (1024 * 1024), 1)} MB) at {path}."
                    )
                    pages = 0
                    char_count = 0
                    needs_ocr = 0
                    status = "imaging_index_only"
                else:
                    continue

                category, doc_type = classify_document(
                    str(path), path.name, text, admin_res, prep_res
                )
                doc_date, date_source = extract_doc_date(
                    text, path.name, mtime_iso, dob_excludes
                )
                provider, facility = detect_provider_facility(path.name, text)
                title = path.stem
                summary = make_summary(text, path.name)
                now_iso = dt.datetime.now().isoformat(timespec="seconds")

                cur = conn.execute(
                    """
                    INSERT INTO documents (
                        sha256, source_path, source_origin, filename, file_ext,
                        file_size, file_mtime, person, category, doc_type,
                        doc_date, date_source, provider, facility, title,
                        page_count, ocr_char_count, needs_vision_ocr,
                        extracted_text, summary, extraction_status, ingested_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        file_hash,
                        str(path),
                        origin,
                        path.name,
                        ext,
                        stat.st_size,
                        mtime_iso,
                        default_person,
                        category,
                        doc_type,
                        doc_date,
                        date_source,
                        provider,
                        facility,
                        title,
                        pages,
                        char_count,
                        needs_ocr,
                        text,
                        summary,
                        status,
                        now_iso,
                    ),
                )
                doc_id = cur.lastrowid
                files_added += 1

                # Conservative structured lab parsing on clean digital lab PDFs
                if category == "clinical" and doc_type == "lab" and needs_ocr == 0:
                    lab_rows = parse_clean_lab_lines(text, doc_date, doc_id, synonym_map, default_person)
                    for lr in lab_rows:
                        lcur = conn.execute(
                            """
                            INSERT OR IGNORE INTO lab_results (
                                person, test_date, canonical_name, raw_name, value_num,
                                value_text, unit, ref_low, ref_high, ref_text, flag,
                                loinc_code, source_system, document_id, page_num, notes, dedup_key
                            ) VALUES (
                                :person, :test_date, :canonical_name, :raw_name, :value_num,
                                :value_text, :unit, :ref_low, :ref_high, :ref_text, :flag,
                                :loinc_code, :source_system, :document_id, :page_num, :notes, :dedup_key
                            )
                            """,
                            lr,
                        )
                        labs_added += lcur.rowcount

                # Major clinical events
                is_event_doc = (
                    (category == "clinical" and doc_type in {"procedure", "pathology", "imaging", "physical"})
                    or (category == "imaging")
                    or bool(re.search(r"kidney\s+stone|hospital|medical\s+center", path.name, re.I))
                )
                if is_event_doc:
                    findings = summary
                    if path.name.lower() == "study result.docx":
                        findings = f"{summary} | Study folder: {path.parent}"
                    ev_dedup = make_dedup_key("doc_event", doc_id, doc_date, title)
                    ecur = conn.execute(
                        """
                        INSERT OR IGNORE INTO events (
                            person, event_date, category, title, provider,
                            facility, findings, document_id, dedup_key
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            default_person,
                            doc_date,
                            doc_type,
                            title,
                            provider,
                            facility,
                            findings,
                            doc_id,
                            ev_dedup,
                        ),
                    )
                    events_added += ecur.rowcount

            except Exception as exc:
                errors += 1
                print(f"[WARN] Failed ingesting {path}: {exc}", file=sys.stderr)

        # Ingest Running cardio CSVs
        run_dir = Path(cfg["dropbox_sources"]["running_dir"])
        run_glob = cfg["dropbox_sources"].get("running_glob", "cardioActivities*.csv")
        csv_scanned, workouts_added = ingest_running_csvs(conn, run_dir, run_glob, default_person)
        files_scanned += csv_scanned

        conn.execute(
            """
            INSERT INTO ingest_runs (run_at, source, files_scanned, files_added, rows_added, notes)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (
                dt.datetime.now().isoformat(timespec="seconds"),
                "dropbox",
                files_scanned,
                files_added,
                labs_added + events_added + workouts_added,
                f"labs={labs_added}, events={events_added}, workouts={workouts_added}, errors={errors}",
            ),
        )
        conn.commit()
    finally:
        conn.close()

    return {
        "files_scanned": files_scanned,
        "files_added": files_added,
        "labs_added": labs_added,
        "events_added": events_added,
        "workouts_added": workouts_added,
        "errors": errors,
    }


if __name__ == "__main__":
    stats = ingest_dropbox()
    print("Dropbox ingestion summary:", stats)
