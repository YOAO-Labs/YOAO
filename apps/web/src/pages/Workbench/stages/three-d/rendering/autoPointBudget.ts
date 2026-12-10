export type PointBudgetMode = "auto" | "manual";

export interface PointBudgetConfig {
  readonly mode: PointBudgetMode;
  readonly manualBudget: number;
}

export interface PointBudgetSnapshot {
  readonly mode: PointBudgetMode;
  readonly manualBudget: number;
  readonly totalPoints: number;
  readonly activeDrawCount: number;
  readonly rollingFrameMs: number;
  readonly throttled: boolean;
}

export const DEFAULT_POINT_BUDGET_CONFIG: PointBudgetConfig = {
  mode: "auto",
  manualBudget: 1_000_000,
};

export const POINT_BUDGET_MIN_POINTS = 100_000;
export const POINT_BUDGET_MAX_MANUAL = 5_000_000;

const WINDOW_SIZE = 10;
const SLOW_FRAME_MS = 26;
const FAST_FRAME_MS = 14;
const SCALE_DOWN_FACTOR = 0.75;
const SCALE_UP_FACTOR = 1.25;
const MIN_CHANGE_RATIO = 0.08;

function clampBudget(value: number, min: number, max: number): number {
  if (max <= 0) return 0;
  const lo = Math.min(min, max);
  return Math.max(lo, Math.min(max, Math.round(value)));
}

export class AutoPointBudgetController {
  private mode: PointBudgetMode = "auto";
  private manualBudget: number = DEFAULT_POINT_BUDGET_CONFIG.manualBudget;
  private totalPoints = 0;
  private interactiveBudget = 0;
  private interacting = false;
  private readonly samples: number[] = [];

  setTotalPoints(totalPoints: number): void {
    const safeTotal = Math.max(0, Math.round(totalPoints));
    this.totalPoints = safeTotal;
    this.interactiveBudget = safeTotal;
    this.samples.length = 0;
  }

  setConfig(config: Partial<PointBudgetConfig>): boolean {
    const prevDraw = this.getActiveDrawCount();
    if (config.mode === "auto" || config.mode === "manual") {
      this.mode = config.mode;
    }
    if (typeof config.manualBudget === "number" && Number.isFinite(config.manualBudget)) {
      this.manualBudget = Math.max(
        POINT_BUDGET_MIN_POINTS,
        Math.min(POINT_BUDGET_MAX_MANUAL, Math.round(config.manualBudget)),
      );
    }
    if (this.mode === "auto") {
      this.interactiveBudget = Math.min(
        this.totalPoints,
        Math.max(POINT_BUDGET_MIN_POINTS, this.interactiveBudget || this.totalPoints),
      );
    }
    return this.getActiveDrawCount() !== prevDraw;
  }

  setInteracting(active: boolean): boolean {
    if (this.interacting === active) return false;
    const prevDraw = this.getActiveDrawCount();
    this.interacting = active;
    if (!active) {
      this.samples.length = 0;
    }
    return this.getActiveDrawCount() !== prevDraw;
  }

  recordFrameDuration(frameMs: number): boolean {
    if (this.mode !== "auto" || !this.interacting || this.totalPoints <= POINT_BUDGET_MIN_POINTS) {
      return false;
    }
    if (!Number.isFinite(frameMs) || frameMs <= 0) return false;
    this.samples.push(frameMs);
    if (this.samples.length < WINDOW_SIZE) return false;
    if (this.samples.length > WINDOW_SIZE) this.samples.shift();

    let sum = 0;
    for (let i = 0; i < this.samples.length; i += 1) sum += this.samples[i];
    const avgMs = sum / this.samples.length;

    const current = this.interactiveBudget || this.totalPoints;
    let next = current;
    if (avgMs > SLOW_FRAME_MS) {
      next = clampBudget(current * SCALE_DOWN_FACTOR, POINT_BUDGET_MIN_POINTS, this.totalPoints);
    } else if (avgMs < FAST_FRAME_MS) {
      next = clampBudget(current * SCALE_UP_FACTOR, POINT_BUDGET_MIN_POINTS, this.totalPoints);
    }

    if (next === current) return false;
    if (
      Math.abs(next - current) / Math.max(1, current) < MIN_CHANGE_RATIO &&
      next !== this.totalPoints
    ) {
      return false;
    }
    this.interactiveBudget = next;
    this.samples.length = 0;
    return true;
  }

  getActiveDrawCount(): number {
    if (this.totalPoints <= 0) return 0;
    if (this.mode === "manual") {
      return clampBudget(this.manualBudget, 1, this.totalPoints);
    }
    if (!this.interacting) return this.totalPoints;
    return clampBudget(
      this.interactiveBudget || this.totalPoints,
      POINT_BUDGET_MIN_POINTS,
      this.totalPoints,
    );
  }

  getSnapshot(): PointBudgetSnapshot {
    const activeDrawCount = this.getActiveDrawCount();
    const rollingFrameMs =
      this.samples.length > 0
        ? this.samples.reduce((acc, v) => acc + v, 0) / this.samples.length
        : 0;
    return {
      mode: this.mode,
      manualBudget: this.manualBudget,
      totalPoints: this.totalPoints,
      activeDrawCount,
      rollingFrameMs,
      throttled: activeDrawCount < this.totalPoints,
    };
  }
}

export function buildStridedPointIndices(totalPoints: number, drawCount: number): Uint32Array {
  const count = Math.max(0, Math.min(totalPoints, Math.round(drawCount)));
  const indices = new Uint32Array(count);
  if (count === 0) return indices;
  const step = totalPoints / count;
  for (let i = 0; i < count; i += 1) {
    indices[i] = Math.floor(i * step);
  }
  return indices;
}
