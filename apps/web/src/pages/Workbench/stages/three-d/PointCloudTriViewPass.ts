import * as THREE from "three";

import type { ColorAdjust } from "./geometry/colorize";
import { boxAxisWorldDir, boxLocalClipPlanes } from "./geometry/box3d";
import {
  clampTriZoom,
  clampVicinityMargin,
  frameOrtho,
  FRAME_MARGIN,
  TRI_ZOOM_DEFAULT,
  VIEW_AXES,
  type Psr,
  type TriView,
} from "./geometry/triview";
import type { GpuCameraTextureSample } from "./rendering/cameraTextureColorNode";
import type { PointCloudActualBackend, PointCloudRenderer } from "./rendering/pointCloudRenderer";
import type {
  createWebGpuPointCloudLayer as CreateWebGpuPointCloudLayerFn,
  WebGpuPointCloudLayer,
} from "./rendering/webgpuPointCloudLayer";

export interface ClientRectSnapshot {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface TriViewClientRect extends ClientRectSnapshot {
  view: TriView;
}

export interface TriViewClientLayout {
  panel: ClientRectSnapshot;
  views: TriViewClientRect[];
  visibleRegions?: readonly ClientRectSnapshot[];
}

export type PointCloudVisibleRegions = (element: HTMLElement) => readonly ClientRectSnapshot[];

export interface RendererViewportRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function normalizeRenderTargetReadbackRgba(
  raw: ArrayBufferView,
  width: number,
  height: number,
  flipY: boolean,
): Uint8ClampedArray {
  const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  const rowBytes = width * 4;
  const packedBytes = rowBytes * height;
  const alignedStride = Math.ceil(rowBytes / 256) * 256;
  const rowStride = bytes.byteLength > packedBytes ? alignedStride : rowBytes;
  const out = new Uint8ClampedArray(packedBytes);
  for (let y = 0; y < height; y += 1) {
    const srcY = flipY ? height - 1 - y : y;
    const srcOffset = srcY * rowStride;
    out.set(bytes.subarray(srcOffset, srcOffset + rowBytes), y * rowBytes);
  }
  return out;
}

export function createRenderTargetScopedRenderer(
  renderer: PointCloudRenderer,
  target: THREE.RenderTarget,
): PointCloudRenderer {
  return {
    get domElement() {
      return renderer.domElement;
    },
    get autoClear() {
      return renderer.autoClear;
    },
    set autoClear(value: boolean) {
      renderer.autoClear = value;
    },
    getPixelRatio: renderer.getPixelRatio ? () => renderer.getPixelRatio!() : undefined,
    setPixelRatio: (value) => renderer.setPixelRatio(value),
    setSize: (w, h, updateStyle) => renderer.setSize(w, h, updateStyle),
    setClearColor: (color, alpha) => renderer.setClearColor(color, alpha),
    setScissorTest: (enabled) => {
      target.scissorTest = enabled;
      renderer.setScissorTest(enabled);
    },
    setScissor: (x, y, w, h) => {
      target.scissor.set(x, y, w, h);
      renderer.setScissor(x, y, w, h);
    },
    setViewport: (x, y, w, h) => {
      target.viewport.set(x, y, w, h);
      renderer.setViewport(x, y, w, h);
    },
    getRenderTarget: renderer.getRenderTarget ? () => renderer.getRenderTarget!() : undefined,
    setRenderTarget: renderer.setRenderTarget ? (rt) => renderer.setRenderTarget!(rt) : undefined,
    readRenderTargetPixelsAsync: renderer.readRenderTargetPixelsAsync
      ? (rt, x, y, w, h) => renderer.readRenderTargetPixelsAsync!(rt, x, y, w, h)
      : undefined,
    clearDepth: () => renderer.clearDepth(),
    clear: (color, depth, stencil) => renderer.clear(color, depth, stencil),
    compileAsync: (scene, camera) => renderer.compileAsync(scene, camera),
    render: (scene, camera) => renderer.render(scene, camera),
    dispose: () => renderer.dispose(),
  };
}

function samePsr(a: Psr | null, b: Psr | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.center.every((value, index) => value === b.center[index]) &&
    a.size.every((value, index) => value === b.size[index]) &&
    a.rotation.every((value, index) => value === b.rotation[index])
  );
}

function sameRect(a: ClientRectSnapshot, b: ClientRectSnapshot): boolean {
  const epsilon = 0.75;
  return (
    Math.abs(a.left - b.left) <= epsilon &&
    Math.abs(a.top - b.top) <= epsilon &&
    Math.abs(a.width - b.width) <= epsilon &&
    Math.abs(a.height - b.height) <= epsilon
  );
}

function sameLayout(a: TriViewClientLayout | null, b: TriViewClientLayout | null): boolean {
  if (a === b) return true;
  if (!a || !b || !sameRect(a.panel, b.panel) || a.views.length !== b.views.length) return false;
  const aRegions = a.visibleRegions ?? [a.panel];
  const bRegions = b.visibleRegions ?? [b.panel];
  if (
    aRegions.length !== bRegions.length ||
    !aRegions.every((rect, index) => sameRect(rect, bRegions[index]))
  )
    return false;
  return a.views.every((rect, index) => {
    const other = b.views[index];
    return rect.view === other.view && sameRect(rect, other);
  });
}

export function intersectClientRects(
  a: ClientRectSnapshot,
  b: ClientRectSnapshot,
): ClientRectSnapshot | null {
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const right = Math.min(a.left + a.width, b.left + b.width);
  const bottom = Math.min(a.top + a.height, b.top + b.height);
  return right > left && bottom > top
    ? { left, top, width: right - left, height: bottom - top }
    : null;
}

export function subtractClientRect(
  rect: ClientRectSnapshot,
  occluder: ClientRectSnapshot,
): ClientRectSnapshot[] {
  const overlap = intersectClientRects(rect, occluder);
  if (!overlap) return [rect];
  const right = rect.left + rect.width;
  const bottom = rect.top + rect.height;
  const overlapRight = overlap.left + overlap.width;
  const overlapBottom = overlap.top + overlap.height;
  return [
    { left: rect.left, top: rect.top, width: rect.width, height: overlap.top - rect.top },
    { left: rect.left, top: overlapBottom, width: rect.width, height: bottom - overlapBottom },
    { left: rect.left, top: overlap.top, width: overlap.left - rect.left, height: overlap.height },
    { left: overlapRight, top: overlap.top, width: right - overlapRight, height: overlap.height },
  ].filter((piece) => piece.width > 0 && piece.height > 0);
}

export function clientRectToRendererScissors(
  rect: ClientRectSnapshot,
  canvasRect: ClientRectSnapshot,
  backend: PointCloudActualBackend,
  visibleRegions: readonly ClientRectSnapshot[] = [rect],
): RendererViewportRect[] {
  return visibleRegions.flatMap((region) => {
    const visible = intersectClientRects(rect, region);
    const scissor = visible && clientRectToRendererViewport(visible, canvasRect, backend);
    return scissor ? [scissor] : [];
  });
}

export function setClientCameraViewport(
  camera: THREE.PerspectiveCamera | THREE.OrthographicCamera,
  rect: ClientRectSnapshot,
  canvasRect: ClientRectSnapshot,
  backend: PointCloudActualBackend,
): RendererViewportRect | null {
  const visible = intersectClientRects(rect, canvasRect);
  if (!visible) return null;
  camera.clearViewOffset();
  if (
    rect.left !== visible.left ||
    rect.top !== visible.top ||
    rect.width !== visible.width ||
    rect.height !== visible.height
  ) {
    camera.setViewOffset(
      rect.width,
      rect.height,
      visible.left - rect.left,
      visible.top - rect.top,
      visible.width,
      visible.height,
    );
  }
  return clientRectToRendererViewport(visible, canvasRect, backend);
}

export function clientRectToCanvasClipPath(
  rect: ClientRectSnapshot,
  canvasRect: ClientRectSnapshot,
): string | null {
  const canvasWidth = Math.round(canvasRect.width);
  const canvasHeight = Math.round(canvasRect.height);
  const left = Math.max(0, Math.round(rect.left - canvasRect.left));
  const top = Math.max(0, Math.round(rect.top - canvasRect.top));
  const right = Math.min(canvasWidth, Math.round(rect.left + rect.width - canvasRect.left));
  const bottom = Math.min(canvasHeight, Math.round(rect.top + rect.height - canvasRect.top));
  if (right <= left || bottom <= top) return null;
  return `inset(${top}px ${canvasWidth - right}px ${canvasHeight - bottom}px ${left}px)`;
}

export function clientRectToRendererViewport(
  rect: ClientRectSnapshot,
  canvasRect: ClientRectSnapshot,
  _backend?: PointCloudActualBackend,
): RendererViewportRect | null {
  const left = Math.max(0, Math.round(rect.left - canvasRect.left));
  const top = Math.max(0, Math.round(rect.top - canvasRect.top));
  const right = Math.min(
    Math.round(canvasRect.width),
    Math.round(rect.left + rect.width - canvasRect.left),
  );
  const bottom = Math.min(
    Math.round(canvasRect.height),
    Math.round(rect.top + rect.height - canvasRect.top),
  );
  const width = right - left;
  const height = bottom - top;
  if (width <= 0 || height <= 0) return null;
  return {
    x: left,
    y: top,
    width,
    height,
  };
}

const TRI_VIEW_PREWARM_BOX: Psr = {
  center: [0, 0, 0],
  size: [1, 1, 1],
  rotation: [0, 0, 0],
};

export class PointCloudTriViewPass {
  private readonly scene = new THREE.Scene();
  private readonly cameras: Record<TriView, THREE.OrthographicCamera>;
  private points: THREE.Object3D | null = null;
  private geometry: THREE.BufferGeometry | null = null;
  private boundPositionAttribute: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | null =
    null;
  private boundColorAttribute: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | null =
    null;
  private webGpuPointLayer: WebGpuPointCloudLayer | null = null;
  private layout: TriViewClientLayout | null = null;
  private box: Psr | null = null;
  private overviewBox: Psr | null = null;
  private cameraRef: Psr | null = null;
  private zoomByView: Record<TriView, number> = {
    top: TRI_ZOOM_DEFAULT,
    side: TRI_ZOOM_DEFAULT,
    front: TRI_ZOOM_DEFAULT,
  };
  private vicinityMargin = FRAME_MARGIN;
  private worldPointSize = 0.06;
  private active = false;
  private visible = true;
  private geometryGeneration = 0;
  private prewarmedGeneration = -1;
  private prewarmPromise: Promise<void> | null = null;

  constructor(
    private readonly backend: PointCloudActualBackend,
    private readonly pixelRatio: number,
    private readonly createWebGpuLayer: typeof CreateWebGpuPointCloudLayerFn,
  ) {
    const makeCamera = () => new THREE.OrthographicCamera(-1, 1, 1, -1, 0.01, 1000);
    this.cameras = { top: makeCamera(), side: makeCamera(), front: makeCamera() };
  }

  setGeometry(geometry: THREE.BufferGeometry | null): boolean {
    const nextPositionAttribute = geometry?.getAttribute("position") ?? null;
    const nextColorAttribute = geometry?.getAttribute("color") ?? null;
    if (
      this.geometry === geometry &&
      this.boundPositionAttribute === nextPositionAttribute &&
      this.boundColorAttribute === nextColorAttribute
    ) {
      if (geometry && this.webGpuPointLayer) {
        const count = Number.isFinite(geometry.drawRange.count)
          ? geometry.drawRange.count
          : geometry.getAttribute("position").count;
        this.webGpuPointLayer.setPointCount(count);
      }
      return false;
    }
    this.removePoints();
    this.geometryGeneration += 1;
    this.prewarmPromise = null;
    this.geometry = geometry;
    this.boundPositionAttribute = nextPositionAttribute;
    this.boundColorAttribute = nextColorAttribute;
    if (!geometry) return true;
    this.webGpuPointLayer = this.createWebGpuLayer(geometry, {
      pointSize: 2,
      sizeAttenuation: false,
      clipping: true,
    });
    this.points = this.webGpuPointLayer.object;
    this.points.frustumCulled = false;
    this.scene.add(this.points);
    this.applyClippingPlanes();
    return true;
  }

  prewarm(renderer: Pick<PointCloudRenderer, "compileAsync">): Promise<void> | null {
    if (
      this.backend !== "webgpu" ||
      this.prewarmedGeneration === this.geometryGeneration ||
      this.prewarmPromise ||
      !this.points
    ) {
      return null;
    }
    const usesPlaceholderBox = this.box === null;
    const compileBox = this.box ?? TRI_VIEW_PREWARM_BOX;
    if (usesPlaceholderBox) {
      this.webGpuPointLayer?.setClippingPlanes(
        boxLocalClipPlanes(
          compileBox.center,
          compileBox.size,
          compileBox.rotation,
          this.vicinityMargin,
        ),
      );
    }
    this.updateCamera("top", 1, compileBox);
    const generation = this.geometryGeneration;
    const promise = renderer
      .compileAsync(this.scene, this.cameras.top)
      .then(() => {
        if (generation === this.geometryGeneration) this.prewarmedGeneration = generation;
      })
      .catch(() => undefined)
      .finally(() => {
        if (usesPlaceholderBox && generation === this.geometryGeneration) {
          this.applyClippingPlanes();
        }
        this.camerasDirty = true;
        if (this.prewarmPromise === promise) this.prewarmPromise = null;
      });
    this.prewarmPromise = promise;
    return promise;
  }

  getInflightPrewarm(): Promise<void> | null {
    return this.prewarmPromise;
  }

  setLayout(layout: TriViewClientLayout | null): boolean {
    if (sameLayout(this.layout, layout)) return false;
    this.layout = layout;
    this.camerasDirty = true;
    return true;
  }

  setBox(box: Psr | null): boolean {
    if (samePsr(this.box, box)) return false;
    this.box = box;
    this.camerasDirty = true;
    this.applyClippingPlanes();
    return true;
  }

  setOverviewBox(box: Psr | null): boolean {
    if (samePsr(this.overviewBox, box)) return false;
    this.overviewBox = box;
    if (!this.box) this.camerasDirty = true;
    return true;
  }

  setCameraRef(cameraRef: Psr | null): boolean {
    if (samePsr(this.cameraRef, cameraRef)) return false;
    this.cameraRef = cameraRef;
    this.camerasDirty = true;
    return true;
  }

  setZoomByView(zoomByView: Record<TriView, number>): boolean {
    const next = {
      top: clampTriZoom(zoomByView.top),
      side: clampTriZoom(zoomByView.side),
      front: clampTriZoom(zoomByView.front),
    };
    if (
      next.top === this.zoomByView.top &&
      next.side === this.zoomByView.side &&
      next.front === this.zoomByView.front
    ) {
      return false;
    }
    this.zoomByView = next;
    this.camerasDirty = true;
    return true;
  }

  setVicinityMargin(margin: number): boolean {
    const next = clampVicinityMargin(margin);
    if (next === this.vicinityMargin) return false;
    this.vicinityMargin = next;
    this.camerasDirty = true;
    this.applyClippingPlanes();
    return true;
  }

  setPointSize(size: number): boolean {
    if (size === this.worldPointSize) return false;
    this.worldPointSize = size;
    return true;
  }

  setActive(active: boolean): boolean {
    if (active === this.active) return false;
    this.active = active;
    return true;
  }

  setVisible(visible: boolean): boolean {
    if (visible === this.visible) return false;
    this.visible = visible;
    return true;
  }

  setCameraTextureColorization(samples: readonly GpuCameraTextureSample[] | null): void {
    this.webGpuPointLayer?.setCameraColorization(samples);
  }

  setCameraTextureColorAdjust(adjust: ColorAdjust): void {
    this.webGpuPointLayer?.setColorAdjust(adjust);
  }

  getOccludingRegions(): readonly ClientRectSnapshot[] {
    return this.active && this.layout ? (this.layout.visibleRegions ?? [this.layout.panel]) : [];
  }

  private cachedViewAspects: Record<TriView, number> = { top: 0, side: 0, front: 0 };
  private camerasDirty = true;

  render(renderer: PointCloudRenderer, canvasRect: ClientRectSnapshot, triDirty = true): number {
    const layout = this.layout;
    const isBoxMode = this.box !== null;
    const activeBox = this.box ?? this.overviewBox;
    if (
      !this.active ||
      !this.visible ||
      this.prewarmPromise ||
      !layout ||
      !activeBox ||
      !this.points ||
      layout.views.length === 0
    ) {
      return 0;
    }

    renderer.setScissorTest(true);
    const panelScissors = clientRectToRendererScissors(
      layout.panel,
      canvasRect,
      this.backend,
      layout.visibleRegions,
    );
    for (const ps of panelScissors) {
      renderer.setScissor(ps.x, ps.y, ps.width, ps.height);
      renderer.clear(true, true, true);
    }
    const needsCameraUpdate = triDirty || this.camerasDirty;
    const margin = isBoxMode ? this.vicinityMargin : 0;
    const minPointSize = isBoxMode ? 1 : 1.25;
    let passCount = 0;
    for (const rect of layout.views) {
      const scissors = clientRectToRendererScissors(
        rect,
        canvasRect,
        this.backend,
        layout.visibleRegions,
      );
      if (scissors.length === 0) continue;
      const aspect = rect.width / rect.height;
      const camera = this.cameras[rect.view];
      if (needsCameraUpdate || Math.abs(this.cachedViewAspects[rect.view] - aspect) > 1e-4) {
        this.updateCamera(rect.view, aspect);
        this.cachedViewAspects[rect.view] = aspect;
      }
      const viewport = setClientCameraViewport(camera, rect, canvasRect, this.backend);
      if (!viewport) continue;
      renderer.setViewport(viewport.x, viewport.y, viewport.width, viewport.height);
      const cameraBox = isBoxMode ? (this.cameraRef ?? activeBox) : activeBox;
      const { halfW } = frameOrtho(
        cameraBox.size,
        rect.view,
        aspect,
        margin,
        this.zoomByView[rect.view],
      );
      const cssPixelsPerMeter = rect.width / 2 / halfW;
      const pointSize = Math.max(
        minPointSize,
        this.worldPointSize * cssPixelsPerMeter * this.pixelRatio,
      );
      this.webGpuPointLayer?.setPointSize(pointSize);
      for (const scissor of scissors) {
        renderer.setScissor(scissor.x, scissor.y, scissor.width, scissor.height);
        renderer.render(this.scene, camera);
        passCount += 1;
      }
      camera.clearViewOffset();
    }
    this.camerasDirty = false;
    renderer.setScissorTest(false);
    return passCount;
  }

  async renderOffscreenReadbackRgba(
    renderer: PointCloudRenderer,
    width: number,
    height: number,
    layoutOverride?: TriViewClientLayout,
  ): Promise<Uint8ClampedArray | null> {
    if (!renderer.setRenderTarget || !renderer.readRenderTargetPixelsAsync) return null;
    if (this.prewarmPromise) await this.prewarmPromise;
    const physW = Math.max(1, Math.round(width));
    const physH = Math.max(1, Math.round(height));
    const target = new THREE.RenderTarget(physW, physH, {
      type: THREE.UnsignedByteType,
      format: THREE.RGBAFormat,
      depthBuffer: true,
      stencilBuffer: false,
    });
    const prevTarget = renderer.getRenderTarget?.() ?? null;
    const prevAutoClear = renderer.autoClear;
    const prevLayout = this.layout;
    const prevActive = this.active;
    const prevVisible = this.visible;
    const scopedRenderer = createRenderTargetScopedRenderer(renderer, target);
    try {
      renderer.setRenderTarget(target);
      renderer.autoClear = false;
      scopedRenderer.setScissorTest(false);
      scopedRenderer.setViewport(0, 0, physW, physH);
      scopedRenderer.clear(true, true, true);
      if (layoutOverride) {
        this.layout = layoutOverride;
        this.camerasDirty = true;
      }
      this.active = true;
      this.visible = true;
      this.render(scopedRenderer, { left: 0, top: 0, width: physW, height: physH }, true);
      const raw = await renderer.readRenderTargetPixelsAsync(target, 0, 0, physW, physH);
      return normalizeRenderTargetReadbackRgba(
        raw,
        physW,
        physH,
        this.backend === "webgl2-fallback",
      );
    } finally {
      this.layout = prevLayout;
      this.active = prevActive;
      this.visible = prevVisible;
      this.camerasDirty = true;
      renderer.setScissorTest(false);
      renderer.setRenderTarget(prevTarget);
      renderer.autoClear = prevAutoClear;
      target.dispose();
    }
  }

  dispose(): void {
    this.removePoints();
    this.layout = null;
    this.box = null;
    this.overviewBox = null;
    this.cameraRef = null;
  }

  private applyClippingPlanes(): void {
    const planes = this.box
      ? boxLocalClipPlanes(this.box.center, this.box.size, this.box.rotation, this.vicinityMargin)
      : [];
    this.webGpuPointLayer?.setClippingPlanes(planes);
  }

  private updateCamera(view: TriView, aspect: number, boxOverride?: Psr): void {
    const isBoxMode = Boolean(boxOverride ?? this.box);
    const box = boxOverride ?? (this.box ? (this.cameraRef ?? this.box) : this.overviewBox);
    if (!box) return;
    const camera = this.cameras[view];
    const { u, v, normal } = VIEW_AXES[view];
    const uDirection = boxAxisWorldDir(box.rotation, u);
    const vDirection = boxAxisWorldDir(box.rotation, v);
    const normalDirection = uDirection.clone().cross(vDirection).normalize();
    const center = new THREE.Vector3(box.center[0], box.center[1], box.center[2]);
    const margin = isBoxMode ? this.vicinityMargin : 0;
    const depthSpan = isBoxMode ? box.size[normal] : Math.max(box.size[normal], 400);
    const distance = depthSpan / 2 + margin + (isBoxMode ? 10 : 100);
    camera.position.copy(center).addScaledVector(normalDirection, distance);
    camera.up.copy(vDirection);
    camera.lookAt(center);
    const { halfW, halfH } = frameOrtho(box.size, view, aspect, margin, this.zoomByView[view]);
    camera.left = -halfW;
    camera.right = halfW;
    camera.top = halfH;
    camera.bottom = -halfH;
    camera.near = 0.01;
    camera.far = distance * 2 + depthSpan;
    camera.updateProjectionMatrix();
  }

  private removePoints(): void {
    if (this.points) this.scene.remove(this.points);
    this.points = null;
    this.geometry = null;
    this.boundPositionAttribute = null;
    this.boundColorAttribute = null;
    const layerToDispose = this.webGpuPointLayer;
    this.webGpuPointLayer = null;
    if (layerToDispose) {
      const inflight = this.prewarmPromise;
      if (inflight) {
        void inflight.finally(() => {
          layerToDispose.dispose();
        });
      } else {
        layerToDispose.dispose();
      }
    }
  }
}
