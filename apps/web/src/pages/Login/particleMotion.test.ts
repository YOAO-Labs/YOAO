import { describe, expect, it } from "vitest";
import { buildScenes, scenes } from "./particleModels";
import {
  burstDuration,
  createCloud,
  explode,
  integrate,
  projectCloud,
  type XY,
} from "./particleMotion";
import { schoolPoses } from "./particleWater";

describe("粒子标注场景", () => {
  it.each([24, 60, 120])("在 %i fps 下先向外飞散，受重力下坠，再聚合到新目标", (fps) => {
    const cloud = createCloud(1);
    const pixel = cloud[0];
    pixel.x = 1;
    pixel.targetX = -1;
    pixel.targetY = 0.5;
    explode(cloud, () => 0.5);
    const { vx, vy } = pixel;
    const step = 1 / fps;
    for (let frame = 0; frame < Math.ceil(fps * burstDuration); frame++) {
      integrate(cloud, frame * step, step);
      if (frame === Math.floor(fps / 5)) {
        expect(pixel.x).toBeGreaterThan(1);
        expect(pixel.vx).toBeGreaterThan(0);
        expect(pixel.vx).toBeLessThan(vx);
        expect(pixel.vy).toBeGreaterThan(vy);
      }
    }
    expect(pixel.x).toBeCloseTo(-1, 2);
    expect(pixel.y).toBeCloseTo(0.5, 2);
  });

  it.each([24, 60])("在 %i fps 下，粒子在转场结束前就跟上移动目标", (fps) => {
    const cloud = createCloud(1);
    const [pixel] = cloud;
    pixel.x = 1;
    explode(cloud, () => 0.5);
    for (let frame = 0; frame < Math.ceil(burstDuration * fps); frame++) {
      const elapsed = frame / fps;
      const next = Math.min((frame + 1) / fps, burstDuration);
      pixel.targetX = -1 + 1.2 * next;
      pixel.targetY = 0.5 - 0.8 * next;
      integrate(cloud, elapsed, next - elapsed);
      if (next >= burstDuration - 0.2) {
        expect(Math.hypot(pixel.x - pixel.targetX, pixel.y - pixel.targetY)).toBeLessThan(0.04);
      }
    }
    expect(pixel.x).toBeCloseTo(pixel.targetX, 3);
    expect(pixel.y).toBeCloseTo(pixel.targetY, 3);
  });

  it("鱼群和水母群在一幕内游到纵长画布的四边", () => {
    const models = buildScenes(() => 0.43);
    const cloud = createCloud(models[0][0].points.length);
    const halfWidth = 3.11;
    const halfHeight = 4.5;
    scenes.forEach((scene, index) => {
      if (scene.name !== "鱼群" && scene.name !== "水母群") return;
      let left = 0,
        right = 0,
        top = 0,
        bottom = 0;
      for (let time = 0; time < 30; time += 2) {
        projectCloud(cloud, scene, models[index], time, [0, 0], [halfWidth, halfHeight]);
        for (const { targetX, targetY } of cloud) {
          left = Math.min(left, targetX);
          right = Math.max(right, targetX);
          top = Math.min(top, targetY);
          bottom = Math.max(bottom, targetY);
        }
      }
      expect(Math.min(-left, right)).toBeGreaterThan(halfWidth * 0.9);
      expect(Math.min(-top, bottom)).toBeGreaterThan(halfHeight * 0.9);
    });
  });

  it("水母游动时，画面上下和左右两侧始终各有多只水母", () => {
    const models = buildScenes(() => 0.43);
    const cloud = createCloud(models[0][0].points.length);
    const jellyfish = models[3];
    for (let t = 0; t < 190; t += 3) {
      const boxes = projectCloud(cloud, scenes[3], jellyfish, t, [0, 0], [3.11, 4.08]);
      for (const axis of [0, 1]) {
        const negative = boxes.filter(
          ({ corners }) => corners.reduce((sum, p) => sum + p[axis], 0) < 0,
        ).length;
        expect(Math.min(negative, boxes.length - negative)).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it("鱼和水母的远景比前景更淡", () => {
    const models = buildScenes(() => 0.43);
    const cloud = createCloud(models[0][0].points.length);
    for (const index of [1, 3]) {
      const group = models[index];
      const boxes = projectCloud(cloud, scenes[index], group, 5, [0, 0]);
      const sizes = group.map((s) => s.size);
      const back = boxes[sizes.indexOf(Math.min(...sizes))];
      const front = boxes[sizes.indexOf(Math.max(...sizes))];
      expect(front.opacity! - back.opacity!).toBeGreaterThan(0.3);
    }
  });

  it("切换后每个粒子都有归属，随动框覆盖对应物体", () => {
    let seed = 73;
    const models = buildScenes(() => (seed = (seed * 16807) % 2147483647) / 2147483647);
    const cloud = createCloud(models[0][0].points.length);
    scenes.forEach((scene, index) => {
      const boxes = projectCloud(cloud, scene, models[index], 2.4, [0.3, -0.2]);
      expect(boxes).toHaveLength([1, 25, 1, 15, 5, 13][index]);
      expect(boxes[boxes.length - 1].end).toBe(cloud.length);
      for (const { start, end, corners } of boxes) {
        expect(end).toBeGreaterThan(start);
        if (scene.annotation === "segment") continue;
        expect(corners).toHaveLength(scene.dimension === "3D" ? 8 : 4);
        const xs = corners.map(([x]) => x);
        const ys = corners.map(([, y]) => y);
        const left = Math.min(...xs),
          right = Math.max(...xs);
        const top = Math.min(...ys),
          bottom = Math.max(...ys);
        expect(
          cloud
            .slice(start, end)
            .every(
              ({ targetX, targetY }) =>
                targetX >= left && targetX <= right && targetY >= top && targetY <= bottom,
            ),
        ).toBe(true);
      }
    });
  });

  it("真实鱼身有两侧，深度改变投影但标注仍是平面矩形", () => {
    let seed = 73;
    const fish = buildScenes(() => (seed = (seed * 16807) % 2147483647) / 2147483647)[1];
    for (const { points } of fish) {
      expect(points.some((p) => p.z > 0.035)).toBe(true);
      expect(points.some((p) => p.z < -0.035)).toBe(true);
    }
    const sample = {
      ...fish[0],
      size: 1,
      points: [-0.175, 0.175].map((z) => ({ x: 0.14, y: 0, z, light: 0.5 })),
    };
    const cloud = createCloud(2);
    const [box] = projectCloud(cloud, scenes[1], [sample], 1.3, [0, 0]);
    expect(box.corners).toHaveLength(4);
    const [a, b] = cloud;
    expect(Math.hypot(a.targetX - b.targetX, a.targetY - b.targetY)).toBeGreaterThan(0.02);
  });

  it("游动一整幕时鱼群保持间距，转弯不会瞬间翻面", () => {
    const fish = buildScenes(() => 0.43)[1];
    const extents: XY = [3.11, 4.1];
    let poses = schoolPoses(fish, 0, extents);
    let gap = Infinity,
      turn = 0;
    for (let i = 1; i <= 30 * 24; i++) {
      const previous = poses;
      poses = schoolPoses(fish, i / 24, extents, previous, 1 / 24);
      poses.forEach((a, id) => {
        const angle = a.yaw - previous[id].yaw;
        turn = Math.max(turn, Math.abs(Math.atan2(Math.sin(angle), Math.cos(angle))));
        for (let j = 0; j < id; j++) {
          const b = poses[j];
          gap = Math.min(gap, Math.hypot(a.x - b.x, a.y - b.y) / (a.size + b.size));
        }
      });
    }
    expect(gap).toBeGreaterThan(0.3);
    expect(turn).toBeLessThan(Math.PI / 10);
  });

  it("水母保持自主游动，不随鼠标位置偏移", () => {
    const jellyfish = buildScenes(() => 0.43)[3];
    const cloud = createCloud(jellyfish.reduce((n, item) => n + item.points.length, 0));
    const positions = (time: number, pointer: XY) => {
      projectCloud(cloud, scenes[3], jellyfish, time, pointer);
      return cloud.map(({ targetX, targetY }) => [targetX, targetY]);
    };
    const initial = positions(1, [-0.4, 0]);
    expect(positions(1, [0.4, 0])).toEqual(initial);
    expect(positions(1.5, [0.4, 0])).not.toEqual(initial);
  });

  it("山景的分割轮廓和街区的立体点集在等待点选时保持静止", () => {
    const models = buildScenes(() => 0.43);
    const cloud = createCloud(models[0][0].points.length);
    scenes.forEach((scene, index) => {
      if (scene.annotation !== "segment") return;
      const subjects = models[index];
      expect(new Set(subjects.map((subject) => subject.label)).size).toBe(subjects.length);
      for (const { outline, points } of subjects) {
        if (scene.dimension === "2D") {
          expect(outline?.length).toBeGreaterThan(3);
          expect(points.every((p) => p.z === 0)).toBe(true);
        } else {
          expect(points.some((p) => p.z !== points[0].z)).toBe(true);
        }
      }
      projectCloud(cloud, scene, subjects, 1, [0, 0]);
      const initial = cloud.map((p) => [p.targetX, p.targetY]);
      projectCloud(cloud, scene, subjects, 7, [0.43, -0.21]);
      expect(
        cloud.every((p, i) => p.targetX === initial[i][0] && p.targetY === initial[i][1]),
      ).toBe(true);
    });
  });
});
