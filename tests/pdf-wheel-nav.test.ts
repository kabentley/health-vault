import { describe, expect, it } from "vitest";
import {
  WHEEL_STEP_COOLDOWN_MS,
  WHEEL_STEP_THRESHOLD,
  createWheelNavState,
  evaluatePdfWheelStep,
} from "../src/utils/pdfWheelNav";

describe("pdfWheelNav", () => {
  it("advances to next page when scrolling down past threshold at bottom edge", () => {
    const state = createWheelNavState();
    const res = evaluatePdfWheelStep({
      deltaX: 0,
      deltaY: WHEEL_STEP_THRESHOLD + 10,
      deltaMode: 0,
      ctrlKey: false,
      metaKey: false,
      scrollTop: 500,
      clientHeight: 500,
      scrollHeight: 1000,
      pageNum: 1,
      numPages: 3,
      now: 1000,
      state,
    });
    expect(res).toEqual({ step: 1, preventDefault: true });
  });

  it("does not turn pages while mid-page or zooming with Ctrl", () => {
    const state = createWheelNavState();
    expect(
      evaluatePdfWheelStep({
        deltaX: 0,
        deltaY: 120,
        deltaMode: 0,
        ctrlKey: false,
        metaKey: false,
        scrollTop: 200,
        clientHeight: 500,
        scrollHeight: 1000,
        pageNum: 1,
        numPages: 3,
        now: 1000,
        state,
      })
    ).toEqual({ step: 0, preventDefault: false });

    expect(
      evaluatePdfWheelStep({
        deltaX: 0,
        deltaY: 120,
        deltaMode: 0,
        ctrlKey: true,
        metaKey: false,
        scrollTop: 500,
        clientHeight: 500,
        scrollHeight: 1000,
        pageNum: 1,
        numPages: 3,
        now: 1000,
        state,
      })
    ).toEqual({ step: 0, preventDefault: false });
  });

  it("respects cooldown and steps backward at top edge", () => {
    const state = createWheelNavState();
    const first = evaluatePdfWheelStep({
      deltaX: 0,
      deltaY: -100,
      deltaMode: 0,
      ctrlKey: false,
      metaKey: false,
      scrollTop: 0,
      clientHeight: 500,
      scrollHeight: 1000,
      pageNum: 2,
      numPages: 3,
      now: 1000,
      state,
    });
    expect(first).toEqual({ step: -1, preventDefault: true });

    const duringCooldown = evaluatePdfWheelStep({
      deltaX: 0,
      deltaY: -100,
      deltaMode: 0,
      ctrlKey: false,
      metaKey: false,
      scrollTop: 0,
      clientHeight: 500,
      scrollHeight: 1000,
      pageNum: 2,
      numPages: 3,
      now: 1000 + WHEEL_STEP_COOLDOWN_MS - 10,
      state,
    });
    expect(duringCooldown).toEqual({ step: 0, preventDefault: true });
  });
});
