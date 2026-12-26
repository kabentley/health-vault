import { describe, expect, it } from "vitest";
import {
  extractEventYear,
  formatCategoryLabel,
  formatTimelineDay,
  groupEventsByYear,
  summarizeEcgEvents,
  timelineGroupForCategory,
} from "../src/utils/timeline";

describe("timeline utilities", () => {
  it("extracts year or falls back to Undated", () => {
    expect(extractEventYear("2026-12-08")).toBe("2026");
    expect(extractEventYear("2023-03")).toBe("2023");
    expect(extractEventYear("2008")).toBe("2008");
    expect(extractEventYear(null)).toBe("Undated");
    expect(extractEventYear("")).toBe("Undated");
  });

  it("formats compact day labels", () => {
    expect(formatTimelineDay("2026-12-08")).toBe("Dec 8");
    expect(formatTimelineDay("2023-03")).toBe("Mar");
    expect(formatTimelineDay("2008")).toBe("2008");
    expect(formatTimelineDay(null)).toBe("Undated");
    expect(formatTimelineDay("")).toBe("Undated");
  });

  it("maps raw categories into clean groups and labels", () => {
    expect(timelineGroupForCategory("diagnosticreport")).toBe("labs");
    expect(timelineGroupForCategory("procedure")).toBe("procedures");
    expect(timelineGroupForCategory("imaging")).toBe("imaging");
    expect(timelineGroupForCategory("clinical_note")).toBe("visits");
    expect(timelineGroupForCategory("ecg")).toBe("diagnoses");
    expect(timelineGroupForCategory("dental")).toBe("other");

    expect(formatCategoryLabel("diagnosticreport")).toBe("Diagnostic Report");
    expect(formatCategoryLabel("ecg")).toBe("ECG");
    expect(formatCategoryLabel("clinical_note")).toBe("Clinical Note");
    expect(formatCategoryLabel("imaging")).toBe("Imaging");
  });

  it("groups events by year newest-first with Undated last and category summary", () => {
    const groups = groupEventsByYear([
      { event_date: "2023-05-01", category: "imaging" },
      { event_date: null, category: "dental" },
      { event_date: "2025-12-08", category: "procedure" },
      { event_date: "2025-09-16", category: "pathology" },
      { event_date: "2025-09-10", category: "lab" },
      { event_date: "2025-11-05", category: "ecg" },
    ]);

    expect(groups.map((g) => g.year)).toEqual(["2025", "2023", "Undated"]);
    expect(groups[0].items).toHaveLength(4);
    expect(groups[0].categorySummary).toEqual([
      { label: "Procedures & Pathology", count: 2 },
      { label: "ECG", count: 1 },
      { label: "Labs & Diagnostics", count: 1 },
    ]);
  });

  it("summarizes Apple Watch ECG rhythm labels sorted by frequency", () => {
    const summary = summarizeEcgEvents([
      { title: "Apple Watch ECG (Sinus Rhythm)" },
      { title: "Apple Watch ECG (Heart Rate Under 50)" },
      { title: "Apple Watch ECG (Sinus Rhythm)" },
      { title: "Apple Watch ECG (Sinus Rhythm)" },
      { title: "Apple Watch ECG (Inconclusive)" },
    ]);

    expect(summary).toEqual([
      { label: "Sinus Rhythm", count: 3 },
      { label: "Heart Rate Under 50", count: 1 },
      { label: "Inconclusive", count: 1 },
    ]);
  });
});
