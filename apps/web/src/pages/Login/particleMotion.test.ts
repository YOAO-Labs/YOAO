import { describe, expect, it } from "vitest";
import { buildScenes, scenes, type Subject } from "./particleModels";
import { LAKE_HALF_WIDTH, LAKE_TOP, lakeBottom } from "./particleLandscape";
import {
  burstDuration,
  createCloud,
  explode,
  integrate,
  projectCloud,
  type XY,
} from "./particleMotion";
import { schoolPoses } from "./particleWater";

const fishIndex = scenes.findIndex((scene) => scene.name === "鱼群");
const trafficIndex = scenes.findIndex((scene) => scene.name === "路口");

function cloudFor(models: Subject[][]) {
  return createCloud(models[0].reduce((sum, subject) => sum + subject.points.length, 0));
}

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
    const cloud = cloudFor(models);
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
    const cloud = cloudFor(models);
    const jellyIndex = scenes.findIndex((s) => s.name === "水母群");
    const jellyfish = models[jellyIndex];
    for (let t = 0; t < 190; t += 3) {
      const boxes = projectCloud(cloud, scenes[jellyIndex], jellyfish, t, [0, 0], [3.11, 4.08]);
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
    const cloud = cloudFor(models);
    for (const name of ["鱼群", "水母群"] as const) {
      const index = scenes.findIndex((s) => s.name === name);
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
    const cloud = cloudFor(models);
    scenes.forEach((scene, index) => {
      const boxes = projectCloud(cloud, scene, models[index], 2.4, [0.3, -0.2]);
      expect(boxes).toHaveLength(models[index].length);
      expect(boxes[boxes.length - 1].end).toBe(cloud.length);
      for (const { start, end, corners } of boxes) {
        expect(end).toBeGreaterThan(start);
        if (scene.annotation === "segment" || (scene.name === "路口" && !corners.length)) continue;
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

  it("悬停不改变路口机位，横向车辆和行人过街时纵向车辆等灯，放行后车辆和框一起驶远", () => {
    const models = buildScenes(() => 0.43);
    const group = models[trafficIndex];
    const cloud = cloudFor(models);
    const frame = (time: number, pointer: XY = [0, 0]) =>
      projectCloud(cloud, scenes[trafficIndex], group, time, pointer);
    const initial = frame(0);
    const road = group.findIndex((subject) => subject.label === "道路");
    const fixed = cloud[initial[road].start].targetX;
    const id = (kind: string, direction: string) =>
      group.findIndex(
        ({ traffic }) =>
          traffic &&
          traffic.kind !== "signal" &&
          traffic.kind === kind &&
          traffic.direction === direction,
      );
    const crossing = id("轿车", "west");
    const waiting = group.findIndex(
      ({ traffic }) =>
        traffic?.kind === "轿车" && traffic.direction === "north" && traffic.lane === 5.25,
    );
    const walker = id("行人", "west");
    const returns = (id: number) =>
      cloud.slice(initial[id].start, initial[id].end).map((p) => p.light);
    const parked = returns(waiting);
    const travelling = returns(crossing);
    const later = frame(1, [0.4, -0.2]);
    expect(later[road].corners).toEqual([]);
    expect(cloud[initial[road].start].targetX).toBe(fixed);
    for (const target of [crossing, walker]) {
      expect(later[target].corners).toHaveLength(8);
      expect(later[target].corners[0][0]).toBeLessThan(initial[target].corners[0][0]);
    }
    expect(later[waiting].corners).toEqual(initial[waiting].corners);
    expect(returns(waiting)).toEqual(parked);
    const changed = returns(crossing).map((light, i) => light - travelling[i]);
    expect(Math.min(...changed)).toBeLessThan(-0.1);
    expect(Math.max(...changed)).toBeGreaterThan(0.1);
    const exiting = frame(2.25)[crossing];
    const xs = exiting.corners.map(([x]) => x);
    expect(Math.min(...xs)).toBeLessThan(-3.11);
    expect(Math.max(...xs)).toBeGreaterThan(-3.11);
    expect(exiting.opacity).toBeGreaterThan(0);
    expect(frame(3.25)[crossing].corners).toEqual([]);
    const green = group.findIndex(
      ({ traffic }) => traffic?.kind === "signal" && traffic.lamp === "green",
    );
    const released = frame(13);
    expect(released[green].opacity).toBeGreaterThan(initial[green].opacity!);
    const moving = released[waiting];
    const width = (corners: XY[]) =>
      Math.max(...corners.map(([x]) => x)) - Math.min(...corners.map(([x]) => x));
    for (const box of [initial[waiting], moving]) {
      const xs = box.corners.map(([x]) => x);
      expect(Math.min(...xs) + Math.max(...xs)).toBeCloseTo(0);
    }
    expect(moving.corners).toHaveLength(8);
    expect(width(moving.corners)).toBeLessThan(width(initial[waiting].corners));
    expect(Math.max(...moving.corners.map(([, y]) => y))).toBeLessThan(
      Math.min(...initial[waiting].corners.map(([, y]) => y)),
    );
    expect(frame(30)[waiting].corners).toEqual(initial[waiting].corners);
  });

  it("两侧左转车等灯后沿弧线转向，驶入横向道路靠近中线的车道", () => {
    const models = buildScenes(() => 0.43);
    const group = models[trafficIndex];
    const cloud = cloudFor(models);
    const frame = (time: number) => projectCloud(cloud, scenes[trafficIndex], group, time, [0, 0]);
    const waiting = frame(0);
    const turning = frame(13.5);
    const exiting = frame(15.8);
    for (const dir of [1, -1]) {
      const id = group.findIndex(
        ({ traffic }) =>
          traffic && traffic.kind !== "signal" && traffic.lane === dir * 1.75 && !traffic.queue,
      );
      expect(waiting[id].placement).toMatchObject({ dx: 0, dz: dir });
      const mid = turning[id].placement!;
      expect(dir * mid.dx).toBeLessThan(-0.4);
      expect(dir * mid.dz).toBeGreaterThan(0.4);
      expect(turning[id].corners).toHaveLength(8);
      const exit = exiting[id].placement!;
      expect(exit.dx).toBe(-dir);
      expect(exit.dz).toBe(0);
      expect(dir * exit.x).toBeLessThan(-9);
      expect(exit.z).toBe(dir > 0 ? 30.25 : 26.75);
    }
  });

  it("暂停时转动路口，路面和车辆一起改变透视，车身点仍在标注框内", () => {
    const models = buildScenes(() => 0.43);
    const group = models[trafficIndex];
    const cloud = cloudFor(models);
    const frame = (orbit?: { azimuth: number; elevation: number }) =>
      projectCloud(cloud, scenes[trafficIndex], group, 0, [0, 0], undefined, undefined, 0, orbit);
    const home = frame();
    const car = group.findIndex(
      ({ traffic }) => traffic?.kind === "轿车" && traffic.direction === "west",
    );
    const road = group.findIndex(({ traffic }) => !traffic);
    const roadPoint = cloud[home[road].start];
    const homePaint = [roadPoint.targetX, roadPoint.targetY];
    for (const azimuth of [-0.85, 0.85]) {
      const { corners, start, end } = frame({ azimuth, elevation: 0.82 })[car];
      expect([roadPoint.targetX, roadPoint.targetY]).not.toEqual(homePaint);
      expect(corners).toHaveLength(8);
      expect(corners).not.toEqual(home[car].corners);
      const xs = corners.map(([x]) => x),
        ys = corners.map(([, y]) => y);
      const left = Math.min(...xs),
        right = Math.max(...xs),
        top = Math.min(...ys),
        bottom = Math.max(...ys);
      expect(
        cloud
          .slice(start, end)
          .every(
            ({ targetX: x, targetY: y }) => x >= left && x <= right && y >= top && y <= bottom,
          ),
      ).toBe(true);
    }
    expect(frame()[car].corners).toEqual(home[car].corners);
  });

  it("步行和骑行时双腿交替迈动，轮辐转动，关节在整轮通行中不脱框", () => {
    const models = buildScenes(() => 0.43);
    const group = models[trafficIndex];
    const cloud = cloudFor(models);
    const steps = new Map<string, number[]>();
    for (let tick = 0; tick < 120; tick++) {
      const boxes = projectCloud(cloud, scenes[trafficIndex], group, tick / 4, [0, 0]);
      for (const [id, { corners, start, end }] of boxes.entries()) {
        const { traffic, points } = group[id];
        if (!traffic || traffic.kind === "signal" || !corners.length) continue;
        const xs = corners.map(([x]) => x),
          ys = corners.map(([, y]) => y);
        const left = Math.min(...xs),
          right = Math.max(...xs);
        const top = Math.min(...ys),
          bottom = Math.max(...ys);
        let outside = 0;
        for (let i = start; i < end; i++) {
          const { targetX: x, targetY: y } = cloud[i];
          if (!(x >= left && x <= right && y >= top && y <= bottom)) outside++;
        }
        expect(outside, `${group[id].label} @ ${tick / 4}s`).toBe(0);
        if (traffic.direction !== "west") continue;
        const wheel = traffic.kind === "轿车";
        if (!wheel && traffic.kind !== "行人" && traffic.kind !== "骑行者") continue;
        const sample = (bone: number) => cloud[start + points.findIndex((p) => p.bone === bone)];
        const separation = wheel
          ? (sample(0).targetX - left) / (right - left)
          : (sample(6).targetX - sample(11).targetX) / (right - left);
        const history = steps.get(traffic.kind) ?? [];
        history.push(separation);
        steps.set(traffic.kind, history);
      }
    }
    for (const kind of ["行人", "骑行者"]) {
      const distances = steps.get(kind)!;
      expect(Math.min(...distances)).toBeLessThan(-0.05);
      expect(Math.max(...distances)).toBeGreaterThan(0.05);
    }
    const wheels = steps.get("轿车")!;
    expect(Math.max(...wheels) - Math.min(...wheels)).toBeGreaterThan(0.08);
  });

  it("真实鱼身有两侧，深度改变投影但标注仍是平面矩形", () => {
    let seed = 73;
    const fish = buildScenes(() => (seed = (seed * 16807) % 2147483647) / 2147483647)[fishIndex];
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
    const [box] = projectCloud(cloud, scenes[fishIndex], [sample], 1.3, [0, 0]);
    expect(box.corners).toHaveLength(4);
    const [a, b] = cloud;
    expect(Math.hypot(a.targetX - b.targetX, a.targetY - b.targetY)).toBeGreaterThan(0.02);
  });

  it("游动一整幕时鱼群保持间距，转弯不会瞬间翻面", () => {
    const fish = buildScenes(() => 0.43)[fishIndex];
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

  it("极端窄视口下鱼群位置与朝向始终有限，不会出现 NaN", () => {
    const fish = buildScenes(() => 0.43)[fishIndex];
    for (const extents of [
      [1.8, 1.5],
      [2.2, 2.2],
      [0.6, 0.6],
    ] as XY[]) {
      let poses = schoolPoses(fish, 0, extents);
      for (let i = 1; i <= 30; i++) {
        poses = schoolPoses(fish, i * 0.1, extents, poses, 0.1);
        expect(
          poses.every(
            (p) =>
              Number.isFinite(p.x) &&
              Number.isFinite(p.y) &&
              Number.isFinite(p.vx) &&
              Number.isFinite(p.vy) &&
              Number.isFinite(p.yaw) &&
              Number.isFinite(p.heading),
          ),
        ).toBe(true);
      }
    }
  });

  it("水母保持自主游动，不随鼠标位置偏移", () => {
    const jellyIndex = scenes.findIndex((s) => s.name === "水母群");
    const jellyfish = buildScenes(() => 0.43)[jellyIndex];
    const cloud = createCloud(jellyfish.reduce((n, item) => n + item.points.length, 0));
    const positions = (time: number, pointer: XY) => {
      projectCloud(cloud, scenes[jellyIndex], jellyfish, time, pointer);
      return cloud.map(({ targetX, targetY }) => [targetX, targetY]);
    };
    const initial = positions(1, [-0.4, 0]);
    expect(positions(1, [0.4, 0])).toEqual(initial);
    expect(positions(1.5, [0.4, 0])).not.toEqual(initial);
  });

  it("山景的月亮缓慢位移并同步分割轮廓，宽广湖面不作为分割对象且舒缓流动", () => {
    let seed = 73;
    const models = buildScenes(() => (seed = (seed * 16807) % 2147483647) / 2147483647);
    const landscapeIndex = scenes.findIndex((s) => s.name === "山景");
    const subjects = models[landscapeIndex];
    const cloud = cloudFor(models);
    expect(new Set(subjects.map((subject) => subject.label)).size).toBe(subjects.length);
    for (const { label, outline, points } of subjects) {
      if (label === "湖面") {
        expect(outline).toBeUndefined();
      } else {
        expect(outline?.length).toBeGreaterThan(3);
      }
      expect(points.every((p) => p.z === 0)).toBe(true);
    }

    const boxes0 = projectCloud(cloud, scenes[landscapeIndex], subjects, 0, [0, 0]);
    const snapshot0 = cloud.map((p) => [p.targetX, p.targetY]);
    projectCloud(cloud, scenes[landscapeIndex], subjects, 2, [0, 0]);
    const snapshot2 = cloud.map((p) => [p.targetX, p.targetY]);
    const boxes8 = projectCloud(cloud, scenes[landscapeIndex], subjects, 8, [0, 0]);

    const moonIdx = subjects.findIndex((s) => s.label === "月亮");
    const mountainIdx = subjects.findIndex((s) => s.label === "雪山");
    const waterIdx = subjects.findIndex((s) => s.label === "湖面");

    const moonDeltaX = cloud[boxes8[moonIdx].start].targetX - snapshot0[boxes0[moonIdx].start][0];
    const moonDeltaY = cloud[boxes8[moonIdx].start].targetY - snapshot0[boxes0[moonIdx].start][1];
    expect(Math.hypot(moonDeltaX, moonDeltaY)).toBeGreaterThan(0.1);
    expect(boxes8[moonIdx].offset?.[0]).toBeCloseTo(moonDeltaX, 6);
    expect(boxes8[moonIdx].offset?.[1]).toBeCloseTo(moonDeltaY, 6);

    for (let i = boxes8[mountainIdx].start; i < boxes8[mountainIdx].end; i++) {
      expect(cloud[i].targetX).toBe(snapshot0[i][0]);
      expect(cloud[i].targetY).toBe(snapshot0[i][1]);
    }

    let movedWater = 0;
    let maxWaterAbsX = 0;
    let maxWaterY = 0;
    let slowDriftCount = 0;
    let sampleCount = 0;
    for (let i = boxes8[waterIdx].start; i < boxes8[waterIdx].end; i++) {
      const p = cloud[i];
      const dx2 = snapshot2[i][0] - snapshot0[i][0];
      if (dx2 > 0 && dx2 < 1) {
        sampleCount++;
        if (dx2 / 2 < 0.12) slowDriftCount++;
      }
      if (Math.abs(p.targetX - snapshot0[i][0]) > 0.05) movedWater++;
      maxWaterAbsX = Math.max(maxWaterAbsX, Math.abs(p.targetX));
      maxWaterY = Math.max(maxWaterY, p.targetY);
      expect(Math.abs(p.targetX)).toBeLessThanOrEqual(LAKE_HALF_WIDTH);
      const maxY = lakeBottom(p.targetX);
      expect(p.targetY).toBeGreaterThanOrEqual(LAKE_TOP);
      expect(p.targetY).toBeLessThanOrEqual(maxY);
    }
    expect(maxWaterAbsX).toBeGreaterThan(3.0);
    expect(maxWaterY).toBeGreaterThan(2.2);
    expect(movedWater).toBeGreaterThan((boxes8[waterIdx].end - boxes8[waterIdx].start) * 0.8);
    expect(slowDriftCount).toBe(sampleCount);
    expect(sampleCount).toBeGreaterThan(100);
  });

  it("街区具备完整四面立面，支持 360 度旋转并在所有象限保持可见建筑点集", () => {
    const models = buildScenes(() => 0.43);
    const cityIndex = scenes.findIndex((s) => s.name === "街区");
    const subjects = models[cityIndex];
    const cloud = cloudFor(models);
    expect(new Set(subjects.map((subject) => subject.label)).size).toBe(subjects.length);
    for (const { points } of subjects) {
      expect(points.some((p) => p.z !== points[0].z)).toBe(true);
    }

    const allNormals = subjects.flatMap((s) => s.points.map((p) => p.normal));
    expect(allNormals.some((n) => n?.[0] === 1)).toBe(true);
    expect(allNormals.some((n) => n?.[0] === -1)).toBe(true);
    expect(allNormals.some((n) => n?.[2] === 1)).toBe(true);
    expect(allNormals.some((n) => n?.[2] === -1)).toBe(true);

    const projectAt = (az: number) => {
      projectCloud(cloud, scenes[cityIndex], subjects, 0, [0, 0], [3.11, 3.6], { school: [] }, 0, {
        azimuth: az,
        elevation: 0.45,
      });
      return {
        visible: cloud.filter((p) => p.light > 0).length,
        coords: cloud.map((p) => [p.targetX, p.targetY]),
      };
    };

    const at0 = projectAt(0.62);
    const at90 = projectAt(0.62 + Math.PI / 2);
    const at180 = projectAt(0.62 + Math.PI);
    const at270 = projectAt(0.62 + (Math.PI * 3) / 2);
    const at360 = projectAt(0.62 + Math.PI * 2);

    for (const view of [at0, at90, at180, at270]) {
      expect(view.visible).toBeGreaterThan(cloud.length * 0.4);
    }
    expect(at90.coords[0][0]).not.toBeCloseTo(at0.coords[0][0], 1);
    expect(at180.coords[0][0]).not.toBeCloseTo(at0.coords[0][0], 1);
    expect(at360.coords[0][0]).toBeCloseTo(at0.coords[0][0], 5);
    expect(at360.coords[0][1]).toBeCloseTo(at0.coords[0][1], 5);
  });
});
