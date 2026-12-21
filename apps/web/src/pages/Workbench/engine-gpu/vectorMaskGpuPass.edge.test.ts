import type { Annotation } from "@/types";
import tgpu from "typegpu";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_ANNOTATION_VISUAL } from "../stage/annotationVisual";
import { createWorkbenchMediaBudget } from "../stage/shared/workbenchMediaBudget";
import { GpuR32UintPicker } from "./gpuPicker";
import { IncrementalBitMaskPacker } from "./maskBitTileShader";
import { WorkbenchGpuRuntime } from "./runtime";
import { GPU_BUFFER_USAGE, type GpuViewportTransform } from "./schemas";
import { VectorMaskGpuPass } from "./VectorMaskGpuPass";
import {
  IncrementalVectorScenePacker,
  type PackedVectorSceneBuffers,
  type VectorScenePackInput,
} from "./vectorPacker";

const viewport: GpuViewportTransform = {
  canvasWidth: 2560,
  canvasHeight: 1440,
  panX: 37,
  panY: 49.5,
  scale: 0.9,
  dpr: 2,
};
const scene: VectorScenePackInput = {
  imgW: 2560,
  imgH: 1440,
  visual: { ...DEFAULT_ANNOTATION_VISUAL, fillOpacity: 0.5 },
  fadedOpacity: 0.35,
  objectColorState: { mode: "class", seed: 1 },
  colorConfig: {
    red: { color: "#ff0000" },
    blue: { color: "#0000ff" },
    green: { color: "#00ff00" },
  },
  aiBoxes: [],
  visibleSortedUserBoxes: [],
  excludedIds: new Set(),
};

function box(id: string, cls = "red", x = 0.25): Annotation {
  return { id, cls, source: "manual", conf: 1, x, y: 0.25, w: 0.5, h: 0.5 };
}

class TestBuffer {
  readonly bytes: ArrayBuffer;
  mapped = false;
  destroyed = false;
  constructor(
    readonly size: number,
    private readonly waitForMap: () => Promise<void> | undefined,
  ) {
    this.bytes = new ArrayBuffer(size);
  }
  async mapAsync(): Promise<void> {
    if (this.mapped) throw new Error("Readback buffer is still mapped");
    await this.waitForMap();
    this.mapped = true;
  }
  getMappedRange(): ArrayBuffer {
    return this.bytes;
  }
  unmap(): void {
    this.mapped = false;
  }
  destroy(): void {
    this.destroyed = true;
  }
}

interface SubmittedDraw {
  readonly pipeline: GPURenderPipelineDescriptor;
  readonly group: GPUBindGroupDescriptor;
  readonly vertices: number;
  readonly instances: number;
  readonly firstVertex: number;
  readonly firstInstance: number;
}

function getBoundData(draw: SubmittedDraw, binding: number): ArrayBuffer {
  const entry = Array.from(draw.group.entries).find((e) => e.binding === binding);
  const resource = entry?.resource;
  if (!resource || !("buffer" in resource) || !(resource.buffer instanceof TestBuffer)) {
    throw new Error(`No test buffer at binding ${binding}`);
  }
  return resource.buffer.bytes;
}

function gpuFixture() {
  vi.stubGlobal("GPUBufferUsage", GPU_BUFFER_USAGE);
  const draws: SubmittedDraw[] = [];
  const orderBuffers: TestBuffer[] = [];
  const readbacks: TestBuffer[] = [];
  const writes: { offset: number; size: number; target: TestBuffer }[] = [];
  let gate: Promise<void> | undefined;
  let submissions = 0;
  const view = {} as GPUTextureView;
  const writeBuffer = (
    target: TestBuffer,
    offset: number,
    data: ArrayBuffer | ArrayBufferView,
    start = 0,
    size?: number,
  ) => {
    const bytes =
      data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const length = size ?? bytes.length - start;
    new Uint8Array(target.bytes).set(bytes.subarray(start, start + length), offset);
    writes.push({ offset, size: length, target });
  };
  const createCommandEncoder = (target: SubmittedDraw[] = draws) => ({
    beginRenderPass() {
      let pipeline: GPURenderPipelineDescriptor;
      let group: GPUBindGroupDescriptor;
      return {
        setPipeline(p: GPURenderPipelineDescriptor) {
          pipeline = p;
        },
        setBindGroup(_index: number, g: GPUBindGroupDescriptor) {
          group = g;
        },
        setVertexBuffer(_index: number, buffer: TestBuffer) {
          orderBuffers.push(buffer);
        },
        draw(vertices: number, instances = 1, firstVertex = 0, firstInstance = 0) {
          target.push({ pipeline, group, vertices, instances, firstVertex, firstInstance });
        },
        executeBundles(bundles: SubmittedDraw[][]) {
          for (const bundle of bundles) target.push(...bundle);
        },
        end() {},
      };
    },
    copyTextureToBuffer(
      _source: unknown,
      target: { buffer: TestBuffer; bytesPerRow: number },
      [w, h]: number[],
    ) {
      if (target.buffer.mapped) throw new Error("Cannot copy to a mapped readback buffer");
      readbacks.push(target.buffer);
      let i = draws.length - 1;
      while (i >= 0 && draws[i].pipeline.fragment?.entryPoint !== "fsObbPick") i--;
      const draw = draws[i];
      if (!draw) return;
      const out = new Uint32Array(target.buffer.bytes);
      out.fill(0);
      const uniform = new Float32Array(getBoundData(draw, 0));
      const [canvasW, canvasH, panX, panY, scale, , imgW, imgH] = uniform;
      const boxes = getBoundData(draw, 2);
      const positions = new Float32Array(boxes);
      const ids = new Uint32Array(boxes);
      for (let i = draw.firstInstance; i < draw.firstInstance + draw.instances; i++) {
        const base = i * 12;
        const x = Math.floor(((positions[base] * imgW * scale + panX) / canvasW) * w);
        const y = Math.floor(((positions[base + 1] * imgH * scale + panY) / canvasH) * h);
        if (0 <= x && x < w && 0 <= y && y < h)
          out[y * (target.bytesPerRow / 4) + x] = ids[base + 10];
      }
    },
    finish() {
      return {};
    },
  });
  const createRenderBundleEncoder = vi.fn(() => {
    const recorded: SubmittedDraw[] = [];
    return { ...createCommandEncoder(recorded).beginRenderPass(), finish: () => recorded };
  });
  const device = {
    createRenderBundleEncoder,
    createBuffer: (descriptor: GPUBufferDescriptor) =>
      new TestBuffer(descriptor.size, () => {
        const pending = gate;
        gate = undefined;
        return pending;
      }),
    createTexture: () => ({ createView: () => view, destroy() {} }),
    createShaderModule: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createRenderPipeline: (descriptor: GPURenderPipelineDescriptor) => descriptor,
    createBindGroup: (descriptor: GPUBindGroupDescriptor) => descriptor,
    createCommandEncoder,
    queue: {
      writeBuffer,
      submit() {
        submissions++;
      },
    },
  } as unknown as GPUDevice;
  const runtime = new WorkbenchGpuRuntime({
    coordinator: createWorkbenchMediaBudget({ deviceMemory: 8 }),
  });
  const session = {
    root: tgpu.initFromDevice({ device }),
    device,
    generation: 1,
    workbenchId: "test-workbench",
    domain: "2d-media" as const,
    hasTimestampQuery: false,
    hasCoreFeaturesAndLimits: true,
    negotiatedFeatures: ["core-features-and-limits"],
    adapterInfo: {
      vendor: "",
      architecture: "",
      device: "",
      description: "",
      isFallbackAdapter: false,
    },
    preferredFormat: "rgba8unorm" as const,
  };
  return {
    runtime,
    pass: new VectorMaskGpuPass(runtime, session),
    picker: () => new GpuR32UintPicker(runtime, session),
    encoder: () => device.createCommandEncoder(),
    createRenderBundleEncoder,
    view,
    draws,
    orderBuffers,
    readbacks,
    writes,
    holdNextReadback() {
      let release!: () => void;
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    },
    get submissions() {
      return submissions;
    },
  };
}

afterEach(() => vi.unstubAllGlobals());

it("rasterizes and reads a pick map in viewport coordinates above the horizontal texture cap", async () => {
  const gpu = gpuFixture();
  const picker = gpu.picker();
  const packer = new IncrementalVectorScenePacker();
  gpu.pass.syncScene({
    masks: null,
    vectors: packer.packImageScene({
      ...scene,
      visibleSortedUserBoxes: [box("center")],
    }),
    imageWidth: scene.imgW,
    imageHeight: scene.imgH,
  });

  const x = 37 + (2560 * 0.9) / 2;
  const y = 49.5 + (1440 * 0.9) / 2;
  expect((await picker.pickAtScreenPoint(gpu.pass, viewport, x, y)).annotationId).toBe("center");
  expect((await picker.pickAtScreenPoint(gpu.pass, viewport, x, y - 120)).annotationId).toBeNull();
  expect(gpu.submissions).toBe(1);
  picker.dispose();
  gpu.pass.dispose();
});

it("prepares one map without inventing a hover and shares pending work with real pointers", async () => {
  const gpu = gpuFixture();
  const picker = gpu.picker();
  const vectorPacker = new IncrementalVectorScenePacker();
  const maskPacker = new IncrementalBitMaskPacker();
  const vectors = vectorPacker.packImageScene({
    ...scene,
    visibleSortedUserBoxes: [box("center")],
  });
  gpu.pass.syncScene({ masks: null, vectors, imageWidth: scene.imgW, imageHeight: scene.imgH });
  const click = () =>
    picker.pickImmediateForPointerEvent({
      pass: gpu.pass,
      viewport,
      cssX: 1189,
      cssY: 697.5,
      normX: 0.5,
      normY: 0.5,
      imgW: scene.imgW,
      imgH: scene.imgH,
      scale: viewport.scale,
      vectorPacker,
      maskPacker,
    });
  const prepare = () => picker.prepareViewport(gpu.pass, viewport);
  await prepare();
  expect(picker.getCachedHoverPick(0, 0)).toBeUndefined();
  expect(gpu.runtime.getStatus(true).lastPickLatencyMs).toBeNull();
  expect(click()).toMatchObject({ annotationId: "center", source: "r32uint-gpu" });
  await prepare();
  expect(gpu.submissions).toBe(1);
  picker.invalidateHoverCache();
  const release = gpu.holdNextReadback();
  const idle = prepare();
  const hover = picker.pickAtScreenPoint(gpu.pass, viewport, 1189, 697.5);
  expect(click()).toMatchObject({ annotationId: "center", source: "packed-table-sync" });
  release();
  await idle;
  expect((await hover).annotationId).toBe("center");
  expect(gpu.submissions).toBe(2);
  expect(gpu.runtime.getStatus(true).lastPickLatencyMs).not.toBeNull();
  picker.invalidateHoverCache();
  const releaseOld = gpu.holdNextReadback();
  const stale = prepare();
  picker.invalidateHoverCache();
  releaseOld();
  await stale;
  expect(gpu.readbacks[gpu.readbacks.length - 1].mapped).toBe(false);
  expect(click().source).toBe("packed-table-sync");
  picker.dispose();
  gpu.pass.dispose();
});

it("reads padded pick rows in place and unmaps before a new viewport, invalidation or disposal", async () => {
  const gpu = gpuFixture();
  const picker = gpu.picker();
  const small = { ...viewport, canvasWidth: 333, canvasHeight: 257, panY: 20, scale: 0.1 };
  const vectors = new IncrementalVectorScenePacker().packImageScene({
    ...scene,
    visibleSortedUserBoxes: [box("center")],
  });
  gpu.pass.syncScene({ masks: null, vectors, imageWidth: scene.imgW, imageHeight: scene.imgH });
  const pick = (panX: number, x: number) =>
    picker.pickAtScreenPoint(gpu.pass, { ...small, panX }, x, 92);
  expect((await pick(37, 12)).annotationId).toBeNull();
  const [grid] = gpu.readbacks;
  expect(grid.mapped).toBe(true);
  expect((await pick(37, 165)).annotationId).toBe("center");
  expect(gpu.submissions).toBe(1);
  expect((await pick(38, 166)).annotationId).toBe("center");
  expect(gpu.submissions).toBe(2);
  picker.invalidateHoverCache();
  expect(grid.mapped).toBe(false);
  expect((await pick(38, 166)).annotationId).toBe("center");
  expect(grid.mapped).toBe(true);
  picker.dispose();
  expect(grid.mapped).toBe(false);
  gpu.pass.dispose();
});

it("discards pending IDs after clear, repack or a viewport invalidation and coalesces the replacement map", async () => {
  const gpu = gpuFixture();
  const picker = gpu.picker();
  const pack = (id: string) =>
    new IncrementalVectorScenePacker().packImageScene({
      ...scene,
      visibleSortedUserBoxes: [box(id)],
    });
  const update = (id: string | null) =>
    gpu.pass.syncScene({
      masks: null,
      vectors: id === null ? null : pack(id),
      imageWidth: scene.imgW,
      imageHeight: scene.imgH,
    });
  update("old");
  const release = gpu.holdNextReadback();
  const stale = picker.pickAtScreenPoint(gpu.pass, viewport, 1189, 697);
  update(null);
  update("replacement");
  const latest = picker.pickAtScreenPoint(gpu.pass, viewport, 1189, 697);
  const sameMap = picker.pickAtScreenPoint(gpu.pass, viewport, 1189, 697);
  release();

  expect((await stale).annotationId).toBeNull();
  expect((await latest).annotationId).toBe("replacement");
  expect((await sameMap).annotationId).toBe("replacement");
  expect(gpu.submissions).toBe(2);
  update(null);
  expect(picker.getCachedHoverPick(1189, 697)).toBeUndefined();
  update("new viewport");
  const releasePan = gpu.holdNextReadback();
  const canceled = picker.pickAtScreenPoint(gpu.pass, viewport, 1189, 697);
  picker.invalidateHoverCache();
  releasePan();
  expect((await canceled).annotationId).toBeNull();
  expect(picker.getCachedHoverPick(1189, 697)).toBeUndefined();
  picker.dispose();
  gpu.pass.dispose();
});

it("ignores packed-table hits from a layer removed from the presented scene", () => {
  const gpu = gpuFixture();
  const picker = gpu.picker();
  const vectorPacker = new IncrementalVectorScenePacker();
  const maskPacker = new IncrementalBitMaskPacker();
  const vectors = vectorPacker.packImageScene({
    ...scene,
    visibleSortedUserBoxes: [box("removed")],
  });
  gpu.pass.syncScene({ masks: null, vectors, imageWidth: scene.imgW, imageHeight: scene.imgH });
  const query = {
    pass: gpu.pass,
    viewport,
    cssX: 1189,
    cssY: 697.5,
    normX: 0.5,
    normY: 0.5,
    imgW: scene.imgW,
    imgH: scene.imgH,
    scale: viewport.scale,
    maskPacker,
    vectorPacker,
  };
  expect(picker.pickImmediateForPointerEvent(query).annotationId).toBe("removed");
  gpu.pass.syncScene({
    masks: null,
    vectors: null,
    imageWidth: scene.imgW,
    imageHeight: scene.imgH,
  });
  expect(picker.pickImmediateForPointerEvent(query).annotationId).toBeNull();
  picker.dispose();
  gpu.pass.dispose();
});

it("submits translucent fills and outlines back-to-front across primitive types", () => {
  const gpu = gpuFixture();
  const packer = new IncrementalVectorScenePacker();
  const polygon: Annotation = {
    ...box("polygon", "blue"),
    polygon: [
      [0.25, 0.25],
      [0.75, 0.25],
      [0.75, 0.75],
      [0.25, 0.75],
    ],
  };
  const vectors = packer.packImageScene({
    ...scene,
    visibleSortedUserBoxes: [box("bottom"), polygon, box("top", "green")],
  });
  gpu.pass.syncScene({ masks: null, vectors, imageWidth: scene.imgW, imageHeight: scene.imgH });
  gpu.pass.encodeColorOverlayPass(gpu.encoder(), gpu.view, viewport);

  expect(
    gpu.draws.map((draw) => [
      draw.pipeline.fragment?.entryPoint,
      draw.vertices,
      draw.instances,
      draw.firstInstance,
    ]),
  ).toEqual([
    ["fsObbColor", 6, 1, 0],
    ["fsPolyTriColor", 6, 1, 0],
    ["fsSegmentColor", 6, 4, 0],
    ["fsObbColor", 6, 1, 1],
  ]);
  let rgb = [0, 0, 0];
  for (const draw of gpu.draws) {
    const fragment = draw.pipeline.fragment?.entryPoint;
    if (fragment === "fsSegmentColor") continue;
    const obb = fragment === "fsObbColor";
    const rgba = new Uint32Array(getBoundData(draw, obb ? 2 : 1))[
      obb ? draw.firstInstance * 12 + 6 : draw.firstVertex * 8 + 2
    ];
    const [target] = Array.from(draw.pipeline.fragment?.targets ?? []);
    expect(target?.blend?.color).toMatchObject({
      srcFactor: "one",
      dstFactor: "one-minus-src-alpha",
    });
    expect(draw.pipeline.depthStencil).toBeUndefined();
    rgb = rgb.map(
      (under, channel) => ((rgba >>> (channel * 8)) & 255) + under * (1 - (rgba >>> 24) / 255),
    );
  }
  expect(rgb.map(Math.round)).toEqual([32, 128, 64]);
  expect(packer.pickExactAtNormalizedPoint(0.5, 0.5, scene.imgW, scene.imgH, 1)?.annotationId).toBe(
    "top",
  );
  gpu.pass.dispose();
});

it("replays ordered overlays while panning and drops the old draws when the scene changes", () => {
  const gpu = gpuFixture();
  const packer = new IncrementalVectorScenePacker();
  const polygon: Annotation = {
    ...box("poly"),
    polygon: [
      [0, 0],
      [0.5, 0],
      [0.5, 0.5],
    ],
  };
  const draw = (panX: number) => {
    gpu.draws.length = 0;
    gpu.pass.encodeColorOverlayPass(gpu.encoder(), gpu.view, { ...viewport, panX });
    return gpu.draws.map((d) => d.pipeline.fragment?.entryPoint);
  };
  const sync = (items: Annotation[]) =>
    gpu.pass.syncScene({
      masks: null,
      imageWidth: scene.imgW,
      imageHeight: scene.imgH,
      vectors: packer.packImageScene({ ...scene, visibleSortedUserBoxes: items }),
    });
  sync([box("back"), polygon, box("front")]);
  const expected = ["fsObbColor", "fsPolyTriColor", "fsSegmentColor", "fsObbColor"];
  expect(draw(0)).toEqual(expected);
  expect(gpu.createRenderBundleEncoder).not.toHaveBeenCalled();
  expect(draw(40)).toEqual(expected);
  expect(draw(90)).toEqual(expected);
  expect(gpu.createRenderBundleEncoder).toHaveBeenCalledOnce();
  expect(new Float32Array(getBoundData(gpu.draws[0], 0))[2]).toBe(90 * viewport.dpr);
  sync([polygon]);
  expect(draw(120)).toEqual(["fsPolyTriColor", "fsSegmentColor"]);
  expect(draw(130)).toEqual(["fsPolyTriColor", "fsSegmentColor"]);
  expect(gpu.createRenderBundleEncoder).toHaveBeenCalledTimes(2);
  gpu.pass.dispose();
});

it("batches alternating fills and outlines in rank order, reusing the order until shapes move between layers", () => {
  const gpu = gpuFixture();
  const packer = new IncrementalVectorScenePacker();
  const polygon = (id: string): Annotation => ({
    ...box(id, "blue"),
    polygon: [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ],
  });
  const render = (items: Annotation[]) => {
    gpu.draws.length = 0;
    gpu.writes.length = 0;
    gpu.pass.syncScene({
      masks: null,
      imageWidth: scene.imgW,
      imageHeight: scene.imgH,
      vectors: packer.packImageScene({ ...scene, visibleSortedUserBoxes: items }),
    });
    gpu.pass.encodeColorOverlayPass(gpu.encoder(), gpu.view, viewport);
  };
  const items = [box("a"), polygon("b"), box("c"), polygon("d"), box("e")];
  render(items);
  expect(gpu.draws).toHaveLength(1);
  expect(gpu.draws[0]).toMatchObject({ vertices: 3, instances: 26, firstInstance: 0 });
  const [order] = gpu.orderBuffers;
  const readOrder = () =>
    Array.from(new Uint32Array(order.bytes), (word) => [word >>> 30, word & 0x3fffffff]);
  const range = (kind: number, first: number, count: number) =>
    Array.from({ length: count }, (_, i) => [kind, first + i]);
  expect(readOrder()).toEqual([
    ...range(1, 0, 2),
    ...range(0, 0, 2),
    ...range(2, 0, 8),
    ...range(1, 2, 2),
    ...range(0, 2, 2),
    ...range(2, 8, 8),
    ...range(1, 4, 2),
  ]);
  items[2] = box("c", "green", 0.125);
  render(items);
  expect(gpu.writes.some((w) => w.target === order)).toBe(false);
  render([items[1], items[0], items[3], items[2], items[4]]);
  expect(gpu.writes.some((w) => w.target === order)).toBe(true);
  expect(readOrder().slice(0, 2)).toEqual(range(0, 0, 2));
  render([items[0]]);
  expect(order.destroyed).toBe(true);
  expect(gpu.draws[0].pipeline.fragment?.entryPoint).toBe("fsObbColor");
  gpu.pass.dispose();
});

it("uploads only the edited middle box and catches up with a full upload after a skipped predecessor", () => {
  const gpu = gpuFixture();
  const packer = new IncrementalVectorScenePacker();
  const boxes = Array.from({ length: 97 }, (_, i) => box(`box-${i}`, "red", i / 200));
  const pack = (visibleSortedUserBoxes: Annotation[]) =>
    packer.packImageScene({ ...scene, visibleSortedUserBoxes });
  const sync = (vectors: PackedVectorSceneBuffers) =>
    gpu.pass.syncScene({ masks: null, vectors, imageWidth: scene.imgW, imageHeight: scene.imgH });
  sync(pack(boxes));
  gpu.writes.length = 0;
  boxes[50] = box("box-50", "green", 0.25);
  const changed = pack(boxes);
  sync(changed);
  expect(gpu.writes.map(({ offset, size }) => [offset, size])).toEqual([[50 * 48, 48]]);
  boxes[49] = box("box-49", "blue", 0.245);
  pack(boxes);
  boxes[51] = box("box-51", "green", 0.255);
  const latest = pack(boxes);
  gpu.writes.length = 0;
  sync(latest);
  expect(gpu.writes.map(({ offset, size }) => [offset, size])).toEqual([[0, 97 * 48]]);
  expect(new Uint32Array(gpu.writes[0].target.bytes, 0, 97 * 12)).toEqual(
    new Uint32Array(latest.obbData),
  );
  gpu.pass.dispose();
});

it("uses the 64x64 compute spatial grid for cold picks, rebuilds only on scene changes, and honors invalidation and prepareViewport", async () => {
  vi.stubGlobal("GPUBufferUsage", GPU_BUFFER_USAGE);
  const packer = new IncrementalVectorScenePacker();
  const dispatches: Array<{ entryPoint: string; wgs: number }> = [];
  const copies: number[] = [];
  let computeHitPickId = 0;
  let mapCalls = 0;
  const view = {} as GPUTextureView;

  const createBuffer = (descriptor: GPUBufferDescriptor) =>
    new TestBuffer(descriptor.size, () => {
      mapCalls += 1;
      return undefined;
    });
  const writeBuffer = (
    target: TestBuffer,
    offset: number,
    data: ArrayBuffer | ArrayBufferView,
    start = 0,
    size?: number,
  ) => {
    const bytes =
      data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const length = size ?? bytes.length - start;
    new Uint8Array(target.bytes).set(bytes.subarray(start, start + length), offset);
  };

  const device = {
    createBuffer,
    createTexture: () => ({ createView: () => view, destroy() {} }),
    createShaderModule: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createRenderPipeline: (descriptor: GPURenderPipelineDescriptor) => descriptor,
    createComputePipeline: (descriptor: GPUComputePipelineDescriptor) => descriptor,
    createBindGroup: (descriptor: GPUBindGroupDescriptor) => descriptor,
    createCommandEncoder: () => ({
      beginComputePass() {
        let entryPoint = "";
        return {
          setPipeline(p: GPUComputePipelineDescriptor) {
            entryPoint = p.compute.entryPoint ?? "";
          },
          setBindGroup() {},
          dispatchWorkgroups(wgs: number) {
            dispatches.push({ entryPoint, wgs });
          },
          end() {},
        };
      },
      beginRenderPass() {
        return {
          setPipeline() {},
          setBindGroup() {},
          draw() {},
          end() {},
        };
      },
      copyBufferToBuffer(
        _src: TestBuffer,
        _so: number,
        dst: TestBuffer,
        dstOffset: number,
        size: number,
      ) {
        copies.push(size);
        new Uint32Array(dst.bytes, dstOffset, 1)[0] = computeHitPickId;
      },
      copyTextureToBuffer(_src: unknown, target: { buffer: TestBuffer }) {
        new Uint32Array(target.buffer.bytes).fill(computeHitPickId);
      },
      finish: () => ({}),
    }),
    queue: { writeBuffer, submit: () => {} },
  } as unknown as GPUDevice;

  const runtime = new WorkbenchGpuRuntime({
    coordinator: createWorkbenchMediaBudget({ deviceMemory: 8 }),
  });
  const session = {
    root: tgpu.initFromDevice({ device }),
    device,
    generation: 1,
    workbenchId: "test-workbench",
    domain: "2d-media" as const,
    hasTimestampQuery: false,
    hasCoreFeaturesAndLimits: true,
    negotiatedFeatures: ["core-features-and-limits"],
    adapterInfo: {
      vendor: "",
      architecture: "",
      device: "",
      description: "",
      isFallbackAdapter: false,
    },
    preferredFormat: "rgba8unorm" as const,
  };

  const pass = new VectorMaskGpuPass(runtime, session);
  const picker = new GpuR32UintPicker(runtime, session);
  const packed1 = packer.packImageScene({ ...scene, visibleSortedUserBoxes: [box("first")] });
  pass.syncScene({
    masks: null,
    vectors: packed1,
    imageWidth: scene.imgW,
    imageHeight: scene.imgH,
  });
  computeHitPickId = packed1.pickIdToAnnotationId.indexOf("first");

  const firstHit = await picker.pickAtScreenPoint(pass, viewport, 640, 360);
  expect(firstHit.annotationId).toBe("first");
  expect(firstHit.source).toBe("r32uint-gpu");
  expect(dispatches.map((d) => [d.entryPoint, d.wgs])).toEqual([
    ["clearGridCounts", 1],
    ["countGridCells", 1],
    ["prefixSumGrid", 1],
    ["scatterGridCells", 1],
    ["pickPointGrid", 1],
  ]);
  expect(copies).toEqual([4]);

  dispatches.length = 0;
  picker.invalidateHoverCache();
  const secondHit = await picker.pickAtScreenPoint(pass, { ...viewport, panX: 120 }, 700, 400);
  expect(secondHit.annotationId).toBe("first");
  expect(dispatches.map((d) => [d.entryPoint, d.wgs])).toEqual([["pickPointGrid", 1]]);

  const mapsBeforeCancel = mapCalls;
  const pendingCancel = picker.pickAtScreenPoint(pass, { ...viewport, panX: 150 }, 720, 420);
  picker.invalidateHoverCache();
  expect((await pendingCancel).annotationId).toBeNull();
  expect(mapCalls).toBe(mapsBeforeCancel);

  dispatches.length = 0;
  const packed2 = packer.packImageScene({
    ...scene,
    visibleSortedUserBoxes: [box("first"), box("second", "blue", 0.4)],
  });
  pass.syncScene({
    masks: null,
    vectors: packed2,
    imageWidth: scene.imgW,
    imageHeight: scene.imgH,
  });
  computeHitPickId = packed2.pickIdToAnnotationId.indexOf("second");
  const rebuiltHit = await picker.pickAtScreenPoint(pass, viewport, 800, 400);
  expect(rebuiltHit.annotationId).toBe("second");
  expect(dispatches.map((d) => d.entryPoint)).toEqual([
    "clearGridCounts",
    "countGridCells",
    "prefixSumGrid",
    "scatterGridCells",
    "pickPointGrid",
  ]);

  dispatches.length = 0;
  await picker.prepareViewport(pass, viewport);
  const preparedHit = await picker.pickAtScreenPoint(pass, viewport, 800, 400);
  expect(preparedHit.annotationId).toBe("second");
  expect(dispatches).toHaveLength(0);

  picker.dispose();
  pass.dispose();
  expect(runtime.getStatus(true).allocatedVramBytes).toBe(0);
  runtime.dispose();
});

it("splits prepareColorOverlay and encodeColorOverlayIntoPass with exact viewport uniform layout", () => {
  const gpu = gpuFixture();
  const packer = new IncrementalVectorScenePacker();
  gpu.pass.syncScene({
    masks: null,
    imageWidth: scene.imgW,
    imageHeight: scene.imgH,
    vectors: packer.packImageScene({ ...scene, visibleSortedUserBoxes: [box("merged")] }),
  });

  const enc = gpu.encoder();
  expect(gpu.pass.prepareColorOverlay(viewport)).toBe(true);
  const renderPass = enc.beginRenderPass({
    colorAttachments: [{ view: gpu.view, loadOp: "clear", storeOp: "store" }],
  });
  gpu.pass.encodeColorOverlayIntoPass(renderPass, false);
  renderPass.end();

  expect(gpu.draws).toHaveLength(1);
  const uniformBytes = getBoundData(gpu.draws[0], 0);
  const f32 = new Float32Array(uniformBytes);
  const u32 = new Uint32Array(uniformBytes);
  expect(Array.from(f32.slice(0, 10))).toEqual([
    Math.round(viewport.canvasWidth * viewport.dpr),
    Math.round(viewport.canvasHeight * viewport.dpr),
    viewport.panX * viewport.dpr,
    viewport.panY * viewport.dpr,
    Math.fround(viewport.scale * viewport.dpr),
    viewport.dpr,
    scene.imgW,
    scene.imgH,
    0,
    0,
  ]);
  expect(u32[10]).toBe(0);
  expect(u32[11]).toBeGreaterThanOrEqual(1);
  gpu.pass.dispose();
});
