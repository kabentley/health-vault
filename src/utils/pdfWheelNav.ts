export const EDGE_EPSILON_PX = 2;
export const WHEEL_STEP_THRESHOLD = 50;
export const WHEEL_STEP_COOLDOWN_MS = 260;
export const WHEEL_IDLE_RESET_MS = 240;

export interface WheelNavState {
  accumDelta: number;
  lastEventAt: number;
  lastStepAt: number;
}

export function createWheelNavState(): WheelNavState {
  return {
    accumDelta: 0,
    lastEventAt: 0,
    lastStepAt: 0,
  };
}

export function normalizeWheelDeltaY(deltaY: number, deltaMode: number): number {
  if (deltaMode === 1) return deltaY * 40;
  if (deltaMode === 2) return deltaY * 120;
  return deltaY;
}

export interface EvaluatePdfWheelInput {
  deltaX: number;
  deltaY: number;
  deltaMode: number;
  ctrlKey: boolean;
  metaKey: boolean;
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
  pageNum: number;
  numPages: number;
  now: number;
  state: WheelNavState;
}

export interface EvaluatePdfWheelResult {
  step: -1 | 0 | 1;
  preventDefault: boolean;
}

export function evaluatePdfWheelStep(input: EvaluatePdfWheelInput): EvaluatePdfWheelResult {
  const {
    deltaX,
    deltaY,
    deltaMode,
    ctrlKey,
    metaKey,
    scrollTop,
    clientHeight,
    scrollHeight,
    pageNum,
    numPages,
    now,
    state,
  } = input;

  if (numPages <= 1 || ctrlKey || metaKey || deltaY === 0) {
    return { step: 0, preventDefault: false };
  }
  if (Math.abs(deltaX) > Math.abs(deltaY)) {
    return { step: 0, preventDefault: false };
  }

  const atTop = scrollTop <= EDGE_EPSILON_PX;
  const atBottom = scrollTop + clientHeight >= scrollHeight - EDGE_EPSILON_PX;
  const scrollingDown = deltaY > 0;
  const atBlockingEdge = scrollingDown ? atBottom : atTop;

  if (!atBlockingEdge) {
    state.accumDelta = 0;
    return { step: 0, preventDefault: false };
  }

  if ((scrollingDown && pageNum >= numPages) || (!scrollingDown && pageNum <= 1)) {
    state.accumDelta = 0;
    return { step: 0, preventDefault: false };
  }

  if (state.lastStepAt > 0 && now - state.lastStepAt < WHEEL_STEP_COOLDOWN_MS) {
    state.accumDelta = 0;
    return { step: 0, preventDefault: true };
  }

  const normY = normalizeWheelDeltaY(deltaY, deltaMode);
  if (state.lastEventAt > 0 && now - state.lastEventAt > WHEEL_IDLE_RESET_MS) {
    state.accumDelta = 0;
  } else if (state.accumDelta !== 0 && state.accumDelta * normY < 0) {
    state.accumDelta = 0;
  }

  state.lastEventAt = now;
  state.accumDelta += normY;

  if (Math.abs(state.accumDelta) >= WHEEL_STEP_THRESHOLD) {
    state.accumDelta = 0;
    state.lastStepAt = now;
    return { step: scrollingDown ? 1 : -1, preventDefault: true };
  }

  return { step: 0, preventDefault: true };
}
