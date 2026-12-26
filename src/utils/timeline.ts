export type TimelineGroupKey =
  | "visits"
  | "procedures"
  | "imaging"
  | "labs"
  | "diagnoses"
  | "other";

export interface TimelineGroupDef {
  key: TimelineGroupKey;
  label: string;
  color: string;
}

export const TIMELINE_GROUPS: TimelineGroupDef[] = [
  { key: "visits", label: "Visits & Physicals", color: "#0f766e" },
  { key: "procedures", label: "Procedures & Pathology", color: "#be123c" },
  { key: "imaging", label: "Imaging", color: "#1d4ed8" },
  { key: "labs", label: "Labs & Diagnostics", color: "#0369a1" },
  { key: "diagnoses", label: "Diagnoses & Cardiac", color: "#b45309" },
  { key: "other", label: "Dental & Other", color: "#475569" },
];

const GROUP_BY_KEY = new Map<TimelineGroupKey, TimelineGroupDef>(
  TIMELINE_GROUPS.map((g) => [g.key, g])
);

export function getTimelineGroupDef(key: TimelineGroupKey): TimelineGroupDef {
  return GROUP_BY_KEY.get(key) ?? TIMELINE_GROUPS[TIMELINE_GROUPS.length - 1];
}

export function timelineGroupForCategory(category: string): TimelineGroupKey {
  const c = (category || "").trim().toLowerCase();
  if (
    c === "physical" ||
    c === "visit" ||
    c === "preventive_visit" ||
    c === "clinical_note" ||
    c === "documentreference"
  ) {
    return "visits";
  }
  if (c === "procedure" || c === "pathology") {
    return "procedures";
  }
  if (c === "imaging") {
    return "imaging";
  }
  if (
    c === "lab" ||
    c === "diagnosticreport" ||
    c === "diagnostic" ||
    c === "screening" ||
    c === "lab_order" ||
    c === "order"
  ) {
    return "labs";
  }
  if (
    c === "diagnosis" ||
    c === "cardiac" ||
    c === "allergyintolerance" ||
    c === "ecg"
  ) {
    return "diagnoses";
  }
  return "other";
}

const CATEGORY_LABELS: Record<string, string> = {
  ecg: "ECG",
  diagnosticreport: "Diagnostic Report",
  documentreference: "Clinical Document",
  allergyintolerance: "Allergy",
  preventive_visit: "Preventive Visit",
  clinical_note: "Clinical Note",
  lab_order: "Lab Order",
};

export function formatCategoryLabel(category: string): string {
  const raw = (category || "").trim();
  if (!raw) return "Other";
  const lower = raw.toLowerCase();
  if (CATEGORY_LABELS[lower]) return CATEGORY_LABELS[lower];
  return lower
    .replace(/_/g, " ")
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export function extractEventYear(dateStr: string | null | undefined): string {
  const s = (dateStr || "").trim();
  if (/^\d{4}/.test(s)) return s.slice(0, 4);
  return "Undated";
}

const MONTH_SHORT = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

export function formatTimelineDay(dateStr: string | null | undefined): string {
  const s = (dateStr || "").trim();
  if (!s) return "Undated";

  const full = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (full) {
    const mIdx = Number(full[2]) - 1;
    const day = Number(full[3]);
    if (mIdx >= 0 && mIdx < 12 && day >= 1 && day <= 31) {
      return `${MONTH_SHORT[mIdx]} ${day}`;
    }
  }

  const ym = /^(\d{4})-(\d{2})$/.exec(s);
  if (ym) {
    const mIdx = Number(ym[2]) - 1;
    if (mIdx >= 0 && mIdx < 12) return MONTH_SHORT[mIdx];
  }

  if (/^\d{4}$/.test(s)) return s;
  return s;
}

export interface YearGroup<T> {
  year: string;
  items: T[];
  categorySummary: Array<{ label: string; count: number }>;
}

export function groupEventsByYear<
  T extends { event_date: string | null; category: string }
>(events: T[]): YearGroup<T>[] {
  const buckets = new Map<string, T[]>();
  for (const ev of events) {
    const year = extractEventYear(ev.event_date);
    const list = buckets.get(year);
    if (list) list.push(ev);
    else buckets.set(year, [ev]);
  }

  const years = Array.from(buckets.keys()).sort((a, b) => {
    if (a === "Undated") return 1;
    if (b === "Undated") return -1;
    return b.localeCompare(a);
  });

  return years.map((year) => {
    const items = buckets.get(year) ?? [];
    const counts = new Map<string, number>();
    for (const item of items) {
      const cat = (item.category || "").toLowerCase();
      const label =
        cat === "ecg"
          ? "ECG"
          : getTimelineGroupDef(timelineGroupForCategory(cat)).label;
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    const categorySummary = Array.from(counts.entries())
      .map(([label, count]) => ({ label, count }))
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
      .slice(0, 4);
    return { year, items, categorySummary };
  });
}

export function summarizeEcgEvents<T extends { title: string }>(
  events: T[]
): Array<{ label: string; count: number }> {
  const counts = new Map<string, number>();
  for (const ev of events) {
    const m = /\(([^)]+)\)\s*$/.exec(ev.title || "");
    const label = (m ? m[1] : ev.title || "ECG").trim() || "ECG";
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return Array.from(counts.entries())
    .map(([label, count]) => ({ label, count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}
