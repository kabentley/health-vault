import { describe, expect, it } from "vitest";
import {
  findMatchingPagesInIndexedText,
  findTextHighlightsOnPage,
  hasIndexedPageMarkers,
} from "../src/utils/pdfSearch";

describe("pdfSearch", () => {
  it("detects both TaxVault OCR markers and HealthVault [Page N] markers", () => {
    expect(hasIndexedPageMarkers("--- Page 1 (OCR) ---\nHello")).toBe(true);
    expect(hasIndexedPageMarkers("[Page 2]\nLDL Cholesterol 112")).toBe(true);
    expect(hasIndexedPageMarkers("No markers here")).toBe(false);
    expect(hasIndexedPageMarkers(null)).toBe(false);
  });

  it("finds matching pages with whitespace-flexible matching", () => {
    const text = [
      "[Page 1]",
      "Quest Diagnostics Summary",
      "LDL   Cholesterol 118 mg/dL",
      "[Page 2]",
      "Creatinine 0.92 mg/dL",
      "[Page 3]",
      "Follow-up on LDL cholesterol next year.",
    ].join("\n");

    expect(findMatchingPagesInIndexedText(text, "ldl cholesterol")).toEqual([
      { page: 1, count: 1 },
      { page: 3, count: 1 },
    ]);
  });

  it("handles --- Page N --- OCR markers", () => {
    const text = "--- Page 1 (OCR) ---\nHemoglobin A1c 5.4\n\n--- Page 2 (OCR) ---\nRepeat A1c 5.6";
    expect(findMatchingPagesInIndexedText(text, "a1c")).toEqual([
      { page: 1, count: 1 },
      { page: 2, count: 1 },
    ]);
  });

  it("computes highlight rects on a page", () => {
    const rects = findTextHighlightsOnPage(
      [
        { str: "Total Cholesterol:", transform: [12, 0, 0, 12, 50, 700], width: 100, height: 12 },
        { str: "198 mg/dL", transform: [12, 0, 0, 12, 160, 700], width: 60, height: 12 },
      ],
      [1, 0, 0, -1, 0, 800],
      1,
      "Cholesterol"
    );
    expect(rects).toHaveLength(1);
    expect(rects[0].matchIndex).toBe(0);
    expect(rects[0].width).toBeGreaterThan(4);
    expect(rects[0].height).toBeGreaterThan(0);
  });
});
