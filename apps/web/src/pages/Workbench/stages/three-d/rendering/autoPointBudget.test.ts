import { describe, expect, it } from "vitest";
import {
  AutoPointBudgetController,
  POINT_BUDGET_MIN_POINTS,
  buildStridedPointIndices,
} from "./autoPointBudget";

describe("AutoPointBudgetController", () => {
  it("scales down interactive point budget on sustained slow frames and restores full cloud on idle", () => {
    const ctrl = new AutoPointBudgetController();
    ctrl.setTotalPoints(1_000_000);
    expect(ctrl.getActiveDrawCount()).toBe(1_000_000);

    ctrl.setInteracting(true);
    let changed = false;
    for (let i = 0; i < 10; i += 1) {
      changed = ctrl.recordFrameDuration(34) || changed;
    }
    expect(changed).toBe(true);
    expect(ctrl.getActiveDrawCount()).toBe(750_000);
    expect(ctrl.getSnapshot().throttled).toBe(true);

    ctrl.setInteracting(false);
    expect(ctrl.getActiveDrawCount()).toBe(1_000_000);
    expect(ctrl.getSnapshot().throttled).toBe(false);
  });

  it("scales back up on fast frames and clamps at minimum floor", () => {
    const ctrl = new AutoPointBudgetController();
    ctrl.setTotalPoints(200_000);
    ctrl.setInteracting(true);
    for (let r = 0; r < 5; r += 1) {
      for (let i = 0; i < 10; i += 1) ctrl.recordFrameDuration(45);
    }
    expect(ctrl.getActiveDrawCount()).toBe(POINT_BUDGET_MIN_POINTS);

    for (let i = 0; i < 10; i += 1) ctrl.recordFrameDuration(8);
    expect(ctrl.getActiveDrawCount()).toBeGreaterThan(POINT_BUDGET_MIN_POINTS);
  });

  it("enforces manual budget override continuously and generates uniform strided indices", () => {
    const ctrl = new AutoPointBudgetController();
    ctrl.setTotalPoints(2_000_000);
    ctrl.setConfig({ mode: "manual", manualBudget: 350_000 });
    expect(ctrl.getActiveDrawCount()).toBe(350_000);

    const indices = buildStridedPointIndices(100, 10);
    expect(Array.from(indices)).toEqual([0, 10, 20, 30, 40, 50, 60, 70, 80, 90]);
  });
});
