import { describe, expect, it } from "vitest";
import {
  isSummaryTableRow,
  parseInlineTokens,
  parseMarkdownBlocks,
  tableToTsv,
} from "../src/utils/markdownReport";

describe("markdownReport", () => {
  it("parses headings, GFM tables, lists, and callouts", () => {
    const md = [
      "## Lipid Summary",
      "",
      "| Biomarker | Value | Source |",
      "| --- | --- | --- |",
      "| LDL Cholesterol | 112 | [Doc #12, p.2] |",
      "| Total Cholesterol | 192 | [Doc #12] |",
      "",
      "- Follow up in 6 months",
      "",
      "Note: Fasting sample used.",
    ].join("\n");

    const blocks = parseMarkdownBlocks(md);
    expect(blocks.map((b) => b.type)).toEqual(["heading", "table", "list", "paragraph"]);
    if (blocks[1].type === "table") {
      expect(blocks[1].alignments).toEqual(["left", "right", "left"]);
      expect(tableToTsv(blocks[1].headers, blocks[1].rows)).toContain("Doc #12, Page 2");
    }
    expect(isSummaryTableRow("**Total**")).toBe(true);
    expect(isSummaryTableRow("LDL")).toBe(false);
  });

  it("tokenizes doc citations and PHI tokens cleanly", () => {
    const tokens = parseInlineTokens("See [Doc #42, p.3] and [Doc #7] for [MRN-1] / [DOB-1].");
    expect(tokens.some((t) => t.type === "doc_citation" && t.docId === 42 && t.page === 3)).toBe(true);
    expect(tokens.some((t) => t.type === "doc_citation" && t.docId === 7 && t.page === undefined)).toBe(true);
    expect(tokens.some((t) => t.type === "phi_token" && t.label === "[MRN-1]")).toBe(true);
    expect(tokens.some((t) => t.type === "phi_token" && t.label === "[DOB-1]")).toBe(true);
  });
});
