import { describe, expect, it } from "vitest";
import {
  computePageLayouts,
  computeVisiblePages,
  getPageScrollTop,
  type PageSize,
} from "../src/utils/pdfScroll";

describe("pdfScroll", () => {
  it("stacks pages continuously with gaps and respects measured mixed sizes", () => {
    const measured = new Map<number, PageSize>([
      [2, { width: 792, height: 612 }], // landscape page 2
    ]);
    const res = computePageLayouts(3, { width: 612, height: 792 }, measured, 1, 10);
    expect(res.items).toHaveLength(3);
    expect(res.items[0]).toEqual({ page: 1, top: 0, width: 612, height: 792 });
    expect(res.items[1]).toEqual({ page: 2, top: 802, width: 792, height: 612 });
    expect(res.items[2]).toEqual({ page: 3, top: 1424, width: 612, height: 792 });
    expect(res.totalHeight).toBe(2216);
    expect(getPageScrollTop(res.items, 2)).toBe(802);
    expect(getPageScrollTop(res.items, 99)).toBe(1424);
  });

  it("computes visible pages, overscan range, and active page on large PDFs", () => {
    const res = computePageLayouts(500, { width: 600, height: 800 }, new Map(), 1, 10);
    // Scrolled partway past page 10 into top of page 11
    const vis = computeVisiblePages(res.items, 10 * 810 - 120, 700, 2);
    expect(vis.renderStart).toBe(8);
    expect(vis.renderEnd).toBe(13);
    expect(vis.activePage).toBe(11);
  });

  it("handles empty document gracefully", () => {
    const res = computePageLayouts(0, { width: 612, height: 792 }, new Map(), 1);
    expect(res.items).toEqual([]);
    expect(res.totalHeight).toBe(0);
    expect(computeVisiblePages([], 0, 500)).toEqual({
      activePage: 1,
      renderStart: 1,
      renderEnd: 0,
    });
  });
});
