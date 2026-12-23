import { describe, expect, it } from "vitest";
import {
  MAX_LIST_WIDTH,
  MIN_INSPECTOR_WIDTH,
  MIN_LIST_WIDTH,
  clampListWidth,
} from "../src/utils/paneResize";

describe("paneResize", () => {
  it("clamps below min and above max widths", () => {
    expect(clampListWidth(1200, 100)).toBe(MIN_LIST_WIDTH);
    expect(clampListWidth(1200, 900)).toBe(MAX_LIST_WIDTH);
  });

  it("reserves minimum inspector width inside smaller containers", () => {
    const container = 720;
    expect(clampListWidth(container, 500)).toBe(container - MIN_INSPECTOR_WIDTH);
  });

  it("keeps list width at least MIN_LIST_WIDTH even in very narrow containers", () => {
    expect(clampListWidth(400, 300)).toBe(MIN_LIST_WIDTH);
  });
});
