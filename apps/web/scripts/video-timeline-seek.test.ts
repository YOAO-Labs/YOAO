import assert from "node:assert/strict";
import { test } from "vitest";

import { invalidSeekTarget, timelineClickX } from "../e2e/helpers/video-timeline-seek";

const FULL = { from: 0, to: 179 };

test("非法目标帧被拒绝，合法非负整数帧放行", () => {
  for (const frame of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.match(invalidSeekTarget(frame) ?? "", /非负整数/);
  }
  assert.equal(invalidSeekTarget(0), null);
  assert.equal(invalidSeekTarget(179), null);
});

test("点击横坐标在端点内缩、中间帧按精确比例", () => {
  const width = 800;
  for (const shellWidth of [360, width, 1200]) {
    assert.equal(timelineClickX(0, FULL, shellWidth), 2);
    assert.equal(timelineClickX(179, FULL, shellWidth), shellWidth - 2);
  }
  assert.ok(Math.abs(timelineClickX(120, FULL, width) - (120 / 179) * width) < 1e-9);
  assert.throws(() => timelineClickX(90, FULL, 0), /宽度不可用/);
  assert.throws(() => timelineClickX(90, { from: 5, to: 5 }, width), /退化/);
});
