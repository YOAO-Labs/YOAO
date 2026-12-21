import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { TransformControls } from "three/examples/jsm/controls/TransformControls.js";

import { originalOwnerKey } from "@/api/originals";
import type { LidarAxisConvention } from "./geometry/axisConvention";
import { boxLocalClipPlanes, createUnitHeadingGeometry } from "./geometry/box3d";
import { aoiBoxClipPlanes, isPointInsideAoi, type AoiBoxState } from "./geometry/aoiBox";
import { isPointInPolygon, type ScreenPoint } from "./geometry/pointInPolygon";
import { euclideanRegionGrow, type PointMaskDepthGate } from "./geometry/pointMaskOps";
import { SpatialPointGrid } from "./geometry/spatialGrid";
import { framePerspectiveBox } from "./geometry/viewFraming";
import {
  computeAxisGizmoRect,
  computeFlyDisplacement,
  computeOrthoFrustum,
  computeOrthoPointSizePixels,
  getAxisViewSpec,
  isBoxInCameraFrustum,
  orthoHalfHeightFromPerspective,
  perspectiveDistanceFromOrtho,
  pickAxisGizmoView,
  type FlyKeyState,
  type StandardAxisView,
} from "./geometry/viewNavigation";
import {
  buildTriViewOverviewBoxFromBounds,
  clampVicinityMargin,
  computeTriViewOverviewBox,
  FRAME_MARGIN,
  type Psr,
  type TriView,
} from "./geometry/triview";
import {
  loadOctreeLodNodes,
  loadPointCloudLodManifestV1,
  type OctreeLodFetch,
} from "./pointCloudAssetCache";
import {
  GpuCuboidFitCompute,
  fitCuboidLimitsCpuFallback,
  selectPointMaskInScreenDiscCpu,
  type Brush3dComputeQuery,
  type CuboidFitComputeOptions,
  type CuboidFitComputeResult,
  type CuboidFitMode,
} from "../../engine-gpu/cuboidFitCompute";
import {
  decodePackedOctreeNodeV1,
  GpuOctreeCullUnpackPipeline,
  selectOctreeLodNodes,
  unpackSelectedOctreeNodesCpu,
  type AapPointCloudLodManifestV1,
  type AapPointCloudLodNodeV1,
} from "../../engine-gpu/octreeCullCompute";
import { getWorkbenchGpuRuntime, type WorkbenchGpuReadySession } from "../../engine-gpu/runtime";
import { isSoftwareAdapter } from "../../engine-gpu/schemas";
import {
  getThreeWebGpuBackend,
  SharedPointPositionBuffer,
  type SharedPointPositionSnapshot,
} from "../../engine-gpu/sharedPointPositionBuffer";
import { readUnifiedWebGpuExperiment } from "../../engine-gpu/unifiedGpuExperiment";
import { loadTimedDecodedPointCloudFrame } from "./pointCloudAssetCache";
import type { BinPointLayout, PointCloudFormat } from "./geometry/pointcloudDecoders";
import {
  computePointCloudModeColors,
  type DecodedPointCloudFrame,
  type PointCloudColorMode,
} from "./geometry/pointcloudFrame";
import {
  clientRectToCanvasClipPath,
  clientRectToRendererScissors,
  createRenderTargetScopedRenderer,
  intersectClientRects,
  normalizeRenderTargetReadbackRgba,
  setClientCameraViewport,
  PointCloudTriViewPass,
  type ClientRectSnapshot,
  type PointCloudVisibleRegions,
  type RendererViewportRect,
  type TriViewClientLayout,
} from "./PointCloudTriViewPass";
import {
  createPointCloudRenderer,
  disposePointCloudRenderer,
  pointCloudRendererModeFromExperiment,
  type PointCloudRenderer,
  type PointCloudRendererMode,
  type PointCloudRendererStatus,
  type PointCloudRendererSurface,
} from "./rendering/pointCloudRenderer";
import type {
  createWebGpuPointCloudLayer as CreateWebGpuPointCloudLayerFn,
  WebGpuPointCloudLayer,
} from "./rendering/webgpuPointCloudLayer";
import type { GpuCameraTextureSample } from "./rendering/cameraTextureColorNode";
import type { ColorAdjust } from "./geometry/colorize";
import type { MeasurementPosition } from "./geometry/measurement";
import {
  POINT_CLOUD_RENDER_ALL,
  POINT_CLOUD_RENDER_MAIN,
  POINT_CLOUD_RENDER_TRI,
  PointCloudRenderScheduler,
  resolvePointCloudRenderPlan,
} from "./rendering/pointCloudRenderScheduler";
import {
  AutoPointBudgetController,
  POINT_BUDGET_MIN_POINTS,
  type PointBudgetConfig,
  type PointBudgetSnapshot,
} from "./rendering/autoPointBudget";
import {
  createIdentityDrawSlotMapping,
  isPointCloudVersionCurrent,
  resolvePcdFilePointIndex,
  toPointCloudVersionToken,
  type PointCloudPointIdentity,
  type PointCloudPointVersion,
  type PointCloudRecoveryDescriptor,
  type PointCloudRecoveryState,
  type PointCloudSourceKind,
  type PointCloudVersionToken,
  type PointDrawSlotMapping,
} from "./pointCloudIdentity";

export type {
  PointCloudPointIdentity,
  PointCloudPointVersion,
  PointCloudRecoveryDescriptor,
  PointCloudRecoveryState,
  PointCloudSourceKind,
  PointCloudVersionToken,
  PointDrawSlotMapping,
};

const DEFAULT_DECIMATE_THRESHOLD = 1_500_000;
const WEBGPU_MIN_POINT_CAPACITY = 65_536;
const TRIVIEW_CULL_THRESHOLD = 4_096;
const TRIVIEW_OVERVIEW_MAX_POINTS = 4_096;
const POINT_CLOUD_TEST_PROBES_ENABLED = import.meta.env.DEV || import.meta.env.MODE === "e2e";
const EMPTY_FLOAT32_ARRAY = new Float32Array(0);

function webGpuPointCapacity(pointCount: number): number {
  if (pointCount <= WEBGPU_MIN_POINT_CAPACITY) return WEBGPU_MIN_POINT_CAPACITY;
  return Math.ceil((pointCount * 1.15) / 4096) * 4096;
}

const NEIGHBOR_PAST_COLOR = 0x4a90d9;
const NEIGHBOR_FUTURE_COLOR = 0xd98a4a;
function neighborOpacity(distance: number): number {
  return Math.max(0.15, 0.5 - (Math.max(1, distance) - 1) * 0.12);
}

interface NeighborPointLayer {
  object: THREE.Object3D;
  geometry: THREE.BufferGeometry;
  webGpuLayer: WebGpuPointCloudLayer;
}

const SELECTED_EDGE_COLOR = 0xffd54a;
const TRANSFORM_SIZE_MIN = 0.35;
const TRANSFORM_SIZE_MAX = 1.15;

export interface PointCloudStats {
  totalPoints: number;
  renderedPoints: number;
  decimated: boolean;
  decimateStride: number;
  hasIntensity?: boolean;
  hasNativeRgb?: boolean;
  groundZ?: number;
  zMin?: number;
  zMax?: number;
  overviewBox?: Psr | null;
}

export interface PointCloudElevationFilter {
  hideGround: boolean;
  groundOffset: number;
  zSliceEnabled: boolean;
  zMin: number;
  zMax: number;
}

export interface SceneBox {
  id: string;
  center: [number, number, number];
  size: [number, number, number];
  rotation: [number, number, number];
  color: string;
  selected: boolean;
  label?: string;
}

export interface ReferenceBox {
  id: string;
  center: [number, number, number];
  size: [number, number, number];
  rotation: [number, number, number];
  color: string;
  dim?: boolean;
}

export interface SceneMeasurementPath {
  id: string;
  positions: readonly MeasurementPosition[];
  active: boolean;
}

export interface PointCloudPick {
  pointIndex: number | null;
  position: MeasurementPosition;
}

export interface BoxPsr {
  center: [number, number, number];
  size: [number, number, number];
  rotation: [number, number, number];
}

export interface PointMaskSelection {
  pointIndices: number[];
  decimateStride: number;
  sourcePointCount: number;
}

export interface PointCloudViewState {
  position: [number, number, number];
  target: [number, number, number];
  up: [number, number, number];
  mode: "orbit" | "bev";
  orthoHalfHeight?: number;
  orthoZoom?: number;
}

export interface PointCloudLoadOptions {
  shouldCommit?: () => boolean;
  visible?: boolean;
  preserveView?: boolean;
  pointCloudFormat?: PointCloudFormat;
  binLayout?: BinPointLayout | null;
  sourceUrl?: string;
  axisConvention?: LidarAxisConvention;
  sourceIdentity?: string;
}

export interface OctreeLodLoadOptions extends PointCloudLoadOptions {
  chunkUrl?: string;
  preserveView?: boolean;
  awaitInitialRefinement?: boolean;
  frustumCullPoints?: boolean;
  fetchImpl?: OctreeLodFetch;
  signal?: AbortSignal;
  axisConvention?: LidarAxisConvention;
  onRefined?: (stats: OctreeLodStreamStats) => void;
  onUnavailable?: () => void;
}

export interface OctreeLodStreamStats extends PointCloudStats {
  rootFirstFrameMs: number;
  activeNodeCount: number;
  culledNodeCount: number;
  triViewLeafCount: number;
  unpackBackend: "webgpu" | "cpu";
}

export interface PointCloudReadbackCounters {
  readonly normalRefinementReadbackCount: number;
  readonly toolExplicitReadbackCount: number;
  readonly diagnosticReadbackCount: number;
  readonly recoveryCpuRebuildCount: number;
  readonly directGpuUnpackCount: number;
  readonly cpuMaterializationCount: number;
}

type TransformMode = "translate" | "rotate" | "scale";

export interface PointCloudSceneOptions {
  decimateThreshold?: number;
  rendererMode?: PointCloudRendererMode;
  onDeviceLost?: (reason: string) => void;
  renderSurface?: HTMLElement | null;
  getVisibleRegions?: PointCloudVisibleRegions;
  signal?: AbortSignal;
}

const AXIS_GIZMO_CAMERA_DISTANCE = 6.2;
const NOMINAL_FRAME_MS = 1000 / 60;
const MAX_DAMPING_DT_MS = 1000;

export function resolveFrameDampingFactor(configuredDamping: number, elapsedMs: number): number {
  if (!Number.isFinite(configuredDamping)) return 0;
  const clamped = Math.max(0, Math.min(1, configuredDamping));
  if (clamped <= 0 || clamped >= 1 || !Number.isFinite(elapsedMs)) return clamped;
  const clampedMs = Math.max(4, Math.min(MAX_DAMPING_DT_MS, elapsedMs));
  return 1 - Math.pow(1 - clamped, clampedMs / NOMINAL_FRAME_MS);
}

export class PointCloudScene {
  private renderer: PointCloudRenderer;
  private readonly rendererStatus: PointCloudRendererStatus;
  private readonly pixelRatio: number;
  private scene: THREE.Scene;
  private perspectiveCamera: THREE.PerspectiveCamera;
  private orthoCamera: THREE.OrthographicCamera;
  private projectionMode: "perspective" | "ortho" = "perspective";
  private orthoHalfHeight = 15;
  private controls: OrbitControls;
  private points: THREE.Object3D | null = null;
  private pointRaycastObject: THREE.Points<THREE.BufferGeometry, THREE.PointsMaterial> | null =
    null;
  private pointGeometry: THREE.BufferGeometry | null = null;
  private webGpuPointLayer: WebGpuPointCloudLayer | null = null;
  private pointIndexStride = 1;
  private sourcePointCount = 0;
  private renderedPointCount = 0;
  private heightColors: Float32Array | null = null;
  private intensities: Float32Array | null = null;
  private nativeRgb: Float32Array | null = null;
  private activeBaseColorMode: Exclude<PointCloudColorMode, "camera_rgb"> = "height";
  private baseColors: Float32Array | null = null;
  private usingCustomColors = false;
  private hasPointMaskHighlight = false;
  private spatialGrid: SpatialPointGrid | null = null;
  private triViewBox: Psr | null = null;
  private triViewOverviewBox: Psr | null = null;
  private triViewLocalGeometry: THREE.BufferGeometry | null = null;
  private triViewLocalCapacity = 0;
  private readonly pointBudgetController = new AutoPointBudgetController();
  private readonly gpuBudget = getWorkbenchGpuRuntime().registerBuffers("point-cloud");
  private orbitInteracting = false;
  private configuredCameraDamping = 0.1;
  private lastControlsUpdateMs: number | null = null;
  private lodRestoreTimer: number | null = null;
  private renderScheduler!: PointCloudRenderScheduler;
  private triViewPass: PointCloudTriViewPass;
  private triViewLayout: TriViewClientLayout | null = null;
  private triViewActive = false;
  private triViewGeometryStale = false;
  private triViewElevated = false;
  private renderSubmitCount = 0;
  private mainPassCount = 0;
  private triPassCount = 0;
  private disposed = false;
  private paused = false;
  private container: HTMLElement;
  private renderSurface: HTMLElement;
  private getVisibleRegions?: PointCloudVisibleRegions;
  private surfaceWidth = 0;
  private surfaceHeight = 0;
  private lastLayoutRenderKey = "";

  private boxLayer = new THREE.Group();
  private boxGroups = new Map<string, THREE.Group>();
  private boxGroupPool: THREE.Group[] = [];
  private boxSignature = "";
  private readonly unitEdges = new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1));
  private readonly unitBox = new THREE.BoxGeometry(1, 1, 1);
  private readonly unitHeading = createUnitHeadingGeometry();
  private readonly raycaster = new THREE.Raycaster();
  private showHeadingIndicator = true;
  private showEdgeDimensions = true;
  private triViewVicinityMargin = FRAME_MARGIN;
  private mainVicinityClip: { box: Psr; margin: number } | null = null;
  private elevationFilter: PointCloudElevationFilter = {
    hideGround: false,
    groundOffset: 0.18,
    zSliceEnabled: false,
    zMin: -5,
    zMax: 10,
  };
  private aoiBox: AoiBoxState | null = null;
  private readonly aoiOutline: THREE.LineSegments;
  private lastSelectedBox: BoxPsr | null = null;

  private labelLayer = new THREE.Group();
  private boxLabels = new Map<string, THREE.Sprite>();
  private labelSpritePool: THREE.Sprite[] = [];
  private labelTextureCache = new Map<string, { texture: THREE.CanvasTexture; aspect: number }>();
  private labelMeasureCtx: CanvasRenderingContext2D | null = null;
  private dimensionLabels: THREE.Sprite[] = [];
  private readonly scratchBoxEuler = new THREE.Euler(0, 0, 0, "XYZ");
  private readonly scratchLabelOffset = new THREE.Vector3();

  private referenceLayer = new THREE.Group();
  private referenceBoxes: THREE.LineSegments[] = [];
  private referenceBoxSignature = "";

  private measurementLayer = new THREE.Group();

  private neighborLayer = new THREE.Group();
  private neighborPoints: NeighborPointLayer[] = [];

  private readonly viewCenter = new THREE.Vector3();
  private viewRadius = 10;

  private readonly forward = new THREE.Vector3(0, 1, 0);

  private groundZ = 0;

  private readonly axisScene = new THREE.Scene();
  private readonly axisCamera = new THREE.PerspectiveCamera(35, 1, 0.1, 20);
  private readonly axisGroup = new THREE.Group();
  private readonly grid: THREE.GridHelper;
  private readonly qualityGroundGrid: THREE.GridHelper;
  private axisGizmoVisible = true;
  private pointSize = 0.06;
  private decimateThreshold = DEFAULT_DECIMATE_THRESHOLD;
  private orbitMode: PointCloudViewState["mode"] = "orbit";
  private lockedOrbitTarget: [number, number, number] | null = null;
  private onViewChange: ((view: PointCloudViewState) => void) | null = null;
  private allowPitchRollGizmo = false;
  private transformMode: TransformMode = "translate";

  private readonly transform: TransformControls;
  private onTransformChange: ((id: string, psr: BoxPsr, commit: boolean) => void) | null = null;
  private transformDragging = false;
  private transformChangedDuringDrag = false;
  private suppressClickAfterDrag = false;
  private computeSession: WorkbenchGpuReadySession | null = null;
  private unsubscribeCompute?: () => void;
  private sharedPointPositions: SharedPointPositionBuffer | null = null;
  private unsubscribeSharedPositions?: () => void;
  private readonly sharedPointPositionListeners = new Set<() => void>();
  private pointCloudCommitRevision = 0;
  private readonly pointCloudCommitListeners = new Set<(revision: number) => void>();
  private gpuCuboidCompute: GpuCuboidFitCompute | null = null;
  private gpuOctreePipeline: GpuOctreeCullUnpackPipeline | null = null;
  private pointPositionsGeneration = 0;
  private sceneGeneration = 0;
  private pointVersion = 0;
  private activeLoadSeq = 0;
  private cpuMaterializedVersion: {
    readonly sceneGeneration: number;
    readonly pointVersion: number;
  } | null = null;
  private normalRefinementReadbackCount = 0;
  private toolExplicitReadbackCount = 0;
  private diagnosticReadbackCount = 0;
  private recoveryCpuRebuildCount = 0;
  private directGpuUnpackCount = 0;
  private cpuMaterializationCount = 0;
  private activePointIdentity: Omit<PointCloudPointVersion, "drawSlotMapping"> | null = null;
  private recoveryDescriptor: PointCloudRecoveryDescriptor | null = null;
  private recoveryState: PointCloudRecoveryState | null = null;
  private readonly recoveryListeners = new Set<(state: PointCloudRecoveryState | null) => void>();
  private deviceLost = false;
  private activeRecoveryRunId = 0;
  private activeRecoveryController: AbortController | null = null;
  private readonly activeComputeControllers = new Set<AbortController>();
  private activePointMaskIndices: readonly number[] | null = null;
  private pointCloudKind: "pcd" | "octree" | null = null;
  private octreeLoad: AbortController | null = null;
  private octreeSession: {
    manifest: AapPointCloudLodManifestV1;
    manifestUrl: string | null;
    options: OctreeLodLoadOptions;
    signal: AbortSignal;
    activeNodeSignature: string;
    activeNodeIds: readonly string[];
    activeNodes: readonly AapPointCloudLodNodeV1[];
    activeNodeCount: number;
    unpackBackend: OctreeLodStreamStats["unpackBackend"];
    refineTimer: number | null;
    refinement: AbortController | null;
  } | null = null;

  static async create(
    container: HTMLElement,
    options: PointCloudSceneOptions = {},
  ): Promise<PointCloudScene> {
    if (options.signal?.aborted) {
      throw new DOMException("PointCloudScene creation aborted", "AbortError");
    }
    let createdScene: PointCloudScene | null = null;
    const surface = await createPointCloudRenderer({
      mode: options.rendererMode ?? pointCloudRendererModeFromExperiment(),
      antialias: true,
      onDeviceLost: (reason) => {
        createdScene?.invalidateGpuHandlesForDeviceLoss(reason);
        options.onDeviceLost?.(reason);
      },
    });
    if (options.signal?.aborted) {
      disposePointCloudRenderer(surface.renderer);
      throw new DOMException("PointCloudScene creation aborted", "AbortError");
    }
    const { createWebGpuPointCloudLayer } = await import("./rendering/webgpuPointCloudLayer");
    if (options.signal?.aborted) {
      disposePointCloudRenderer(surface.renderer);
      throw new DOMException("PointCloudScene creation aborted", "AbortError");
    }
    createdScene = new PointCloudScene(container, options, surface, createWebGpuPointCloudLayer);
    return createdScene;
  }

  private readonly createWebGpuLayer: typeof CreateWebGpuPointCloudLayerFn;

  private constructor(
    container: HTMLElement,
    options: PointCloudSceneOptions,
    surface: PointCloudRendererSurface,
    createWebGpuLayer: typeof CreateWebGpuPointCloudLayerFn,
  ) {
    this.createWebGpuLayer = createWebGpuLayer;
    this.container = container;
    this.renderSurface = options.renderSurface ?? container;
    this.getVisibleRegions = options.getVisibleRegions;
    if (POINT_CLOUD_TEST_PROBES_ENABLED) {
      (this.container as HTMLElement & { __pointCloudScene?: PointCloudScene }).__pointCloudScene =
        this;
    }
    this.setDecimateThreshold(options.decimateThreshold ?? DEFAULT_DECIMATE_THRESHOLD);
    const { clientWidth: w, clientHeight: h } = container;

    this.renderer = surface.renderer;
    this.rendererStatus = surface.status;
    const pixelRatio = Math.min(window.devicePixelRatio, 2);
    this.pixelRatio = pixelRatio;
    this.renderer.setPixelRatio(pixelRatio);
    this.surfaceWidth = this.renderSurface.clientWidth;
    this.surfaceHeight = this.renderSurface.clientHeight;
    this.renderer.setSize(this.surfaceWidth, this.surfaceHeight);
    this.renderer.setClearColor(0x0b0d12, 1);
    if ("localClippingEnabled" in this.renderer) {
      (
        this.renderer as PointCloudRenderer & {
          localClippingEnabled: boolean;
        }
      ).localClippingEnabled = true;
    }
    this.renderSurface.appendChild(this.renderer.domElement);
    this.renderer.domElement.style.position = "absolute";
    this.renderer.domElement.style.inset = "0";
    this.renderer.domElement.style.pointerEvents = "none";
    this.triViewPass = new PointCloudTriViewPass(
      this.rendererStatus.actualBackend,
      pixelRatio,
      this.createWebGpuLayer,
    );
    if (POINT_CLOUD_TEST_PROBES_ENABLED) {
      this.container.dataset.pointcloudRendererCount = "1";
      this.container.dataset.pointcloudSubmitCount = "0";
      this.container.dataset.pointcloudMainPassCount = "0";
      this.container.dataset.pointcloudTriPassCount = "0";
    }

    this.scene = new THREE.Scene();

    const aspect = w / h || 1;
    this.perspectiveCamera = new THREE.PerspectiveCamera(60, aspect, 0.1, 5000);
    this.perspectiveCamera.position.set(0, -20, 12);
    this.perspectiveCamera.up.set(0, 0, 1);

    const orthoFrustum = computeOrthoFrustum(this.orthoHalfHeight, aspect);
    this.orthoCamera = new THREE.OrthographicCamera(
      orthoFrustum.left,
      orthoFrustum.right,
      orthoFrustum.top,
      orthoFrustum.bottom,
      0.1,
      5000,
    );
    this.orthoCamera.position.set(0, 0, 25);
    this.orthoCamera.up.set(0, 1, 0);

    this.controls = new OrbitControls(this.perspectiveCamera, container);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.1;
    this.setOrbitMouseMode("orbit");
    this.controls.addEventListener("start", () => {
      this.setOrbitInteracting(true);
    });
    this.controls.addEventListener("end", () => {
      this.scheduleLodRestore();
    });
    this.controls.addEventListener("change", () => {
      this.onViewChange?.(this.getViewState());
      this.invalidateMain("orbit-controls");
      if (!this.orbitInteracting) this.scheduleOctreeLodRefinement();
    });

    this.grid = new THREE.GridHelper(100, 50, 0x2a2f3a, 0x1a1d24);
    this.grid.rotation.x = Math.PI / 2;
    this.scene.add(this.grid);
    this.qualityGroundGrid = new THREE.GridHelper(20, 20, 0xf59e0b, 0xf59e0b);
    this.qualityGroundGrid.rotation.x = Math.PI / 2;
    this.qualityGroundGrid.visible = false;
    this.scene.add(this.qualityGroundGrid);

    this.aoiOutline = new THREE.LineSegments(
      this.unitEdges,
      new THREE.LineBasicMaterial({
        color: 0x38bdf8,
        transparent: true,
        opacity: 0.85,
        depthTest: false,
      }),
    );
    this.aoiOutline.visible = false;
    this.aoiOutline.renderOrder = 35;
    this.scene.add(this.aoiOutline);

    this.scene.add(this.boxLayer);
    this.scene.add(this.labelLayer);
    this.scene.add(this.referenceLayer);
    this.scene.add(this.measurementLayer);
    this.scene.add(this.neighborLayer);
    this.initAxisGizmo();

    this.transform = new TransformControls(this.perspectiveCamera, container);
    this.transform.setSpace("local");
    this.transform.addEventListener("objectChange", () => {
      this.invalidateMain("transform-object");
      if (!this.transformDragging) return;
      this.transformChangedDuringDrag = true;
      this.emitTransform(false);
    });
    this.transform.addEventListener("dragging-changed", (event) => {
      const dragging = (event as unknown as { value: boolean }).value;
      this.transformDragging = dragging;
      this.controls.enabled = !dragging && !this.paused;
      if (dragging) {
        this.transformChangedDuringDrag = false;
      } else {
        this.suppressClickAfterDrag = true;
        if (this.transformChangedDuringDrag) this.emitTransform(true);
      }
      this.invalidateMain("transform-dragging");
    });
    this.scene.add(this.transform.getHelper());

    this.renderScheduler = new PointCloudRenderScheduler(this.renderFrame);
    this.invalidateAll("scene-init");
  }

  private get camera(): THREE.PerspectiveCamera | THREE.OrthographicCamera {
    return this.projectionMode === "ortho" ? this.orthoCamera : this.perspectiveCamera;
  }

  private set camera(next: THREE.PerspectiveCamera | THREE.OrthographicCamera) {
    if (next instanceof THREE.OrthographicCamera) {
      this.orthoCamera = next;
      this.projectionMode = "ortho";
    } else {
      this.perspectiveCamera = next;
      this.projectionMode = "perspective";
    }
  }

  private syncCameraProjectionAspect(width: number, height: number): void {
    if (width <= 0 || height <= 0) return;
    const aspect = width / height;
    if (this.perspectiveCamera.aspect !== aspect) {
      this.perspectiveCamera.aspect = aspect;
      this.perspectiveCamera.updateProjectionMatrix();
    }
    const frustum = computeOrthoFrustum(this.orthoHalfHeight, aspect);
    if (
      this.orthoCamera.left !== frustum.left ||
      this.orthoCamera.right !== frustum.right ||
      this.orthoCamera.top !== frustum.top ||
      this.orthoCamera.bottom !== frustum.bottom
    ) {
      this.orthoCamera.left = frustum.left;
      this.orthoCamera.right = frustum.right;
      this.orthoCamera.top = frustum.top;
      this.orthoCamera.bottom = frustum.bottom;
      this.orthoCamera.updateProjectionMatrix();
    }
  }

  private setProjectionMode(next: "perspective" | "ortho"): void {
    if (this.projectionMode === next) return;
    const prev = this.camera;
    this.projectionMode = next;
    const targetCam = this.camera;
    targetCam.position.copy(prev.position);
    targetCam.up.copy(prev.up);
    targetCam.near = prev.near;
    targetCam.far = prev.far;
    const useAttenuation = next === "perspective";
    this.webGpuPointLayer?.setSizeAttenuation(useAttenuation);
    for (const neighbor of this.neighborPoints) {
      neighbor.webGpuLayer?.setSizeAttenuation(useAttenuation);
    }
    const { clientWidth: w, clientHeight: h } = this.container;
    this.syncCameraProjectionAspect(w || 1, h || 1);
    targetCam.updateProjectionMatrix();
    this.controls.object = targetCam;
    this.transform.camera = targetCam;
  }

  getRendererStatus(): PointCloudRendererStatus {
    return this.rendererStatus;
  }

  setPaused(paused: boolean): void {
    if (this.disposed || this.paused === paused) return;
    this.paused = paused;
    this.lastControlsUpdateMs = null;
    this.controls.enabled = !paused && !this.transformDragging;
    this.renderScheduler.setPaused(paused);
    if (!paused) {
      const dom = this.renderer.domElement;
      if (
        this.container.clientWidth !== dom.clientWidth ||
        this.container.clientHeight !== dom.clientHeight
      ) {
        this.resize();
      }
      this.invalidateAll("resume");
    }
  }

  setDecimateThreshold(value: number): void {
    if (!Number.isFinite(value) || value <= 0) {
      this.decimateThreshold = DEFAULT_DECIMATE_THRESHOLD;
      return;
    }
    this.decimateThreshold = Math.max(1, Math.round(value));
  }

  private markInvalidation(reason: string): void {
    if (!POINT_CLOUD_TEST_PROBES_ENABLED) return;
    this.container.dataset.pointcloudLastInvalidateReason = reason;
    this.container.dataset.pointcloudLastInvalidateAt = String(performance.now());
  }

  private invalidateMain(reason = "main-state"): void {
    if (this.disposed || !this.renderScheduler) return;
    this.markInvalidation(reason);
    this.renderScheduler.invalidate(POINT_CLOUD_RENDER_MAIN);
  }

  private invalidateTri(reason = "tri-state"): void {
    if (this.disposed || !this.renderScheduler) return;
    this.markInvalidation(reason);
    this.renderScheduler.invalidate(POINT_CLOUD_RENDER_TRI);
  }

  private invalidateAll(reason: string): void {
    if (this.disposed || !this.renderScheduler) return;
    this.markInvalidation(reason);
    this.renderScheduler.invalidate(POINT_CLOUD_RENDER_ALL);
  }

  private resolveMainScissors(
    mainRect: ClientRectSnapshot,
    canvasRect: ClientRectSnapshot,
  ): { scissors: RendererViewportRect[]; effectiveRegions: readonly ClientRectSnapshot[] } {
    const mainRegions = this.getVisibleRegions?.(this.container) ?? [mainRect];
    if (mainRegions.length === 0) return { scissors: [], effectiveRegions: [] };
    const triOccluding = this.triViewPass?.getOccludingRegions?.() ?? [];
    const hasTriOverlap = triOccluding.some(
      (region) => intersectClientRects(mainRect, region) !== null,
    );
    const effectiveRegions = hasTriOverlap ? mainRegions : [mainRect];
    const scissors = clientRectToRendererScissors(
      mainRect,
      canvasRect,
      this.rendererStatus.actualBackend,
      effectiveRegions,
    );
    return { scissors, effectiveRegions };
  }

  private computeLayoutRenderKey(): string {
    const canvasRect = this.renderer.domElement.getBoundingClientRect();
    const mainRect = this.container.getBoundingClientRect();
    const { scissors } = this.resolveMainScissors(mainRect, canvasRect);
    const scissorKey = scissors
      .map((item) => `${item.x},${item.y},${item.width},${item.height}`)
      .join(";");
    return [
      Math.round(canvasRect.left),
      Math.round(canvasRect.top),
      Math.round(canvasRect.width),
      Math.round(canvasRect.height),
      Math.round(mainRect.left),
      Math.round(mainRect.top),
      Math.round(mainRect.width),
      Math.round(mainRect.height),
      scissorKey,
    ].join("|");
  }

  private renderFrame = (dirtyMask: number): boolean => {
    if (this.disposed || this.paused) return false;
    const frameStartMs = typeof performance !== "undefined" ? performance.now() : 0;
    const elapsedMs =
      this.lastControlsUpdateMs !== null && frameStartMs > this.lastControlsUpdateMs
        ? frameStartMs - this.lastControlsUpdateMs
        : NOMINAL_FRAME_MS;
    if (this.controls.enableDamping) {
      this.controls.dampingFactor = resolveFrameDampingFactor(
        this.configuredCameraDamping,
        elapsedMs,
      );
    }
    const controlsChanged = this.controls.update();
    this.lastControlsUpdateMs = controlsChanged || this.orbitInteracting ? frameStartMs : null;
    const { renderMain, renderTri, mainDirty, triDirty } = resolvePointCloudRenderPlan(
      dirtyMask,
      controlsChanged,
    );
    const canvasRect = this.renderer.domElement.getBoundingClientRect();
    const mainRect = this.container.getBoundingClientRect();
    let mainPasses = 0;
    let triPasses = 0;
    const previousAutoClear = this.renderer.autoClear;
    this.renderer.autoClear = false;
    try {
      this.renderer.setScissorTest(false);
      this.renderer.setViewport(0, 0, canvasRect.width, canvasRect.height);
      this.renderer.clear(true, true, true);
      if (renderMain) {
        if (mainDirty) this.updateTransformSize();
        const { scissors, effectiveRegions } = this.resolveMainScissors(mainRect, canvasRect);
        if (scissors.length > 0) {
          this.syncCameraProjectionAspect(mainRect.width, mainRect.height);
          const pointSize =
            this.projectionMode === "ortho"
              ? computeOrthoPointSizePixels(
                  this.pointSize,
                  (this.orthoCamera.top - this.orthoCamera.bottom) /
                    Math.max(this.orthoCamera.zoom, 0.05),
                  mainRect.height,
                  this.perspectiveCamera.fov,
                  this.pixelRatio,
                )
              : (this.pointSize * mainRect.height) / canvasRect.height;
          this.webGpuPointLayer?.setPointSize(pointSize);
          const neighborPointSize =
            this.projectionMode === "ortho"
              ? Math.max(1 / this.pixelRatio, pointSize * 0.8)
              : pointSize * 0.8;
          for (const neighbor of this.neighborPoints) {
            neighbor.webGpuLayer.setPointSize(neighborPointSize);
          }
          const viewport = setClientCameraViewport(
            this.camera,
            mainRect,
            canvasRect,
            this.rendererStatus.actualBackend,
          );
          if (viewport) {
            this.renderer.setScissorTest(true);
            this.renderer.setViewport(viewport.x, viewport.y, viewport.width, viewport.height);
            for (const scissor of scissors) {
              this.renderer.setScissor(scissor.x, scissor.y, scissor.width, scissor.height);
              this.renderer.render(this.scene, this.camera);
              mainPasses += 1;
            }
            this.camera.clearViewOffset();
            this.renderAxisGizmo(mainRect, canvasRect, effectiveRegions);
          }
        }
      }
      if (renderTri) triPasses = this.triViewPass.render(this.renderer, canvasRect, triDirty);
    } finally {
      this.camera.clearViewOffset();
      this.renderer.setScissorTest(false);
      this.renderer.setViewport(0, 0, canvasRect.width, canvasRect.height);
      this.renderer.autoClear = previousAutoClear;
    }
    if (mainPasses > 0 && this.orbitInteracting) {
      const frameMs =
        typeof performance !== "undefined" ? Math.max(0.1, performance.now() - frameStartMs) : 0;
      if (this.pointBudgetController.recordFrameDuration(frameMs)) {
        this.applyPointBudgetDrawCount();
      }
    }
    if (POINT_CLOUD_TEST_PROBES_ENABLED && mainPasses + triPasses > 0) {
      this.renderSubmitCount += mainPasses + triPasses;
      this.mainPassCount += mainPasses;
      this.triPassCount += triPasses;
      this.container.dataset.pointcloudSubmitCount = String(this.renderSubmitCount);
      this.container.dataset.pointcloudMainPassCount = String(this.mainPassCount);
      this.container.dataset.pointcloudTriPassCount = String(this.triPassCount);
      this.container.dataset.pointcloudLastSubmitAt = String(performance.now());
      if (triPasses > 0) {
        this.container.dataset.pointcloudTriActiveRenderAt = String(performance.now());
      }
    }
    return controlsChanged;
  };

  private initAxisGizmo() {
    this.axisScene.add(this.axisGroup);
    const axes: Array<{
      label: "X" | "Y" | "Z";
      dir: THREE.Vector3;
      color: number;
    }> = [
      { label: "X", dir: new THREE.Vector3(1, 0, 0), color: 0xff5c68 },
      { label: "Y", dir: new THREE.Vector3(0, 1, 0), color: 0x39e98a },
      { label: "Z", dir: new THREE.Vector3(0, 0, 1), color: 0x44a6ff },
    ];
    const negGeom = new THREE.SphereGeometry(0.13, 12, 12);
    for (const axis of axes) {
      const arrow = new THREE.ArrowHelper(
        axis.dir,
        new THREE.Vector3(0, 0, 0),
        1.18,
        axis.color,
        0.22,
        0.1,
      );
      this.axisGroup.add(arrow);
      const label = this.createAxisLabel(axis.label, axis.color);
      label.position.copy(axis.dir).multiplyScalar(1.48);
      this.axisGroup.add(label);
      const negCap = new THREE.Mesh(
        negGeom,
        new THREE.MeshBasicMaterial({
          color: axis.color,
          transparent: true,
          opacity: 0.42,
          depthTest: false,
        }),
      );
      negCap.position.copy(axis.dir).multiplyScalar(-1.05);
      this.axisGroup.add(negCap);
    }
    const ringPoints = Array.from({ length: 49 }, (_, i) => {
      const t = ((i % 48) / 48) * Math.PI * 2;
      return new THREE.Vector3(Math.cos(t) * 1.42, Math.sin(t) * 1.42, 0);
    });
    const ring = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(ringPoints),
      new THREE.LineBasicMaterial({
        color: 0x44a6ff,
        transparent: true,
        opacity: 0.22,
        depthTest: false,
      }),
    );
    this.axisGroup.add(ring);
  }

  private createAxisLabel(label: string, color: number) {
    const canvas = document.createElement("canvas");
    canvas.width = 128;
    canvas.height = 128;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.font = "700 72px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.shadowColor = "rgba(0, 0, 0, 0.75)";
      ctx.shadowBlur = 12;
      ctx.fillStyle = `#${new THREE.Color(color).getHexString()}`;
      ctx.fillText(label, canvas.width / 2, canvas.height / 2);
    }
    const texture = new THREE.CanvasTexture(canvas);
    texture.needsUpdate = true;
    const material = new THREE.SpriteMaterial({
      map: texture,
      transparent: true,
      depthTest: false,
      depthWrite: false,
    });
    const sprite = new THREE.Sprite(material);
    sprite.scale.set(0.82, 0.82, 0.82);
    return sprite;
  }

  private renderAxisGizmo(
    mainRect: ClientRectSnapshot,
    canvasRect: ClientRectSnapshot,
    mainRegions: readonly ClientRectSnapshot[],
  ) {
    if (!this.axisGizmoVisible) return;
    const { width: w, height: h } = mainRect;
    if (!w || !h) return;
    const rect = computeAxisGizmoRect(mainRect);
    const offset = new THREE.Vector3().copy(this.camera.position).sub(this.controls.target);
    if (offset.lengthSq() < 1e-6) offset.set(2, -3, 2);
    this.axisCamera.position.copy(offset.normalize().multiplyScalar(AXIS_GIZMO_CAMERA_DISTANCE));
    this.axisCamera.up.copy(this.camera.up);
    this.axisCamera.lookAt(0, 0, 0);
    this.axisCamera.updateProjectionMatrix();

    const r = this.renderer;
    const scissors = clientRectToRendererScissors(
      rect,
      canvasRect,
      this.rendererStatus.actualBackend,
      mainRegions,
    );
    if (scissors.length === 0) return;
    const viewport = setClientCameraViewport(
      this.axisCamera,
      rect,
      canvasRect,
      this.rendererStatus.actualBackend,
    );
    if (!viewport) return;
    const prevAutoClear = r.autoClear;
    r.autoClear = false;
    r.clearDepth();
    try {
      r.setScissorTest(true);
      r.setViewport(viewport.x, viewport.y, viewport.width, viewport.height);
      for (const scissor of scissors) {
        r.setScissor(scissor.x, scissor.y, scissor.width, scissor.height);
        r.render(this.axisScene, this.axisCamera);
      }
    } finally {
      r.setScissorTest(false);
      this.axisCamera.clearViewOffset();
      r.autoClear = prevAutoClear;
    }
  }

  private updateTransformSize() {
    const obj = this.transform.object;
    if (!obj) return;
    const maxDim = Math.max(
      Math.abs(obj.scale.x),
      Math.abs(obj.scale.y),
      Math.abs(obj.scale.z),
      0.5,
    );
    const dist =
      this.projectionMode === "ortho"
        ? (this.orthoCamera.top - this.orthoCamera.bottom) /
          Math.max(this.orthoCamera.zoom, 0.05) /
          (2 * Math.tan((this.perspectiveCamera.fov * Math.PI) / 360))
        : this.perspectiveCamera.position.distanceTo(obj.position);
    const size = THREE.MathUtils.clamp(
      (maxDim / Math.max(dist, 0.001)) * 4.8,
      TRANSFORM_SIZE_MIN,
      TRANSFORM_SIZE_MAX,
    );
    this.transform.setSize(size);
  }

  getDrawSlotMapping(): PointDrawSlotMapping {
    return (
      this.webGpuPointLayer?.getDrawSlotMapping() ??
      createIdentityDrawSlotMapping(this.renderedPointCount)
    );
  }

  getPointVersion(): PointCloudPointVersion | null {
    if (!this.activePointIdentity || this.renderedPointCount <= 0) return null;
    return {
      ...this.activePointIdentity,
      drawSlotMapping: this.getDrawSlotMapping(),
    };
  }

  private getPointVersionToken(): PointCloudVersionToken | null {
    const version = this.getPointVersion();
    return version ? toPointCloudVersionToken(version) : null;
  }

  getReadbackCounters(): PointCloudReadbackCounters {
    return {
      normalRefinementReadbackCount: this.normalRefinementReadbackCount,
      toolExplicitReadbackCount: this.toolExplicitReadbackCount,
      diagnosticReadbackCount: this.diagnosticReadbackCount,
      recoveryCpuRebuildCount: this.recoveryCpuRebuildCount,
      directGpuUnpackCount: this.directGpuUnpackCount,
      cpuMaterializationCount: this.cpuMaterializationCount,
    };
  }

  isCpuPointDataMaterialized(): boolean {
    if (this.renderedPointCount <= 0) return false;
    if (
      this.cpuMaterializedVersion != null &&
      this.cpuMaterializedVersion.sceneGeneration === this.sceneGeneration &&
      this.cpuMaterializedVersion.pointVersion === this.pointVersion
    ) {
      return true;
    }
    return (
      this.recoveryDescriptor?.kind !== "octree" &&
      Boolean(this.pointGeometry?.getAttribute("position"))
    );
  }

  private ensureCpuPointDataMaterialized(): boolean {
    if (this.disposed || this.isPointWriteBlocked() || this.renderedPointCount <= 0) {
      return false;
    }
    const geom = this.pointGeometry;
    if (!geom) return false;
    if (
      this.cpuMaterializedVersion != null &&
      this.cpuMaterializedVersion.sceneGeneration === this.sceneGeneration &&
      this.cpuMaterializedVersion.pointVersion === this.pointVersion
    ) {
      return Boolean(geom.getAttribute("position"));
    }
    const descriptor = this.recoveryDescriptor;
    if (!descriptor || descriptor.kind !== "octree") {
      return Boolean(geom.getAttribute("position"));
    }

    const capPoints = this.renderedPointCount;
    const positions = new Float32Array(capPoints * 3);
    const heightColors = new Float32Array(capPoints * 3);
    const hasIntensity = descriptor.manifest.attributes.includes("intensity");
    const hasRgb = descriptor.manifest.attributes.includes("rgb");
    const intensities = hasIntensity ? new Float32Array(capPoints) : null;
    const nativeRgb = hasRgb ? new Float32Array(capPoints * 3) : null;
    const zRange = {
      zMin: descriptor.manifest.bounds.min[2],
      zMax: descriptor.manifest.bounds.max[2],
    };
    let cursor = 0;
    for (const node of descriptor.activeNodes) {
      if (cursor >= capPoints) break;
      const packedBytes = descriptor.packedNodes.get(node.id);
      if (!packedBytes) return false;
      const decoded = decodePackedOctreeNodeV1(
        packedBytes,
        node,
        descriptor.manifest.attributes,
        zRange,
      );
      const take = Math.min(decoded.pointCount, capPoints - cursor);
      if (take <= 0) continue;
      positions.set(decoded.positions.subarray(0, take * 3), cursor * 3);
      heightColors.set(decoded.heightColors.subarray(0, take * 3), cursor * 3);
      if (intensities && decoded.intensities) {
        intensities.set(decoded.intensities.subarray(0, take), cursor);
      }
      if (nativeRgb && decoded.nativeRgb) {
        nativeRgb.set(decoded.nativeRgb.subarray(0, take * 3), cursor * 3);
      }
      cursor += take;
    }
    if (cursor === 0) return false;

    const finalPositions = cursor === capPoints ? positions : positions.subarray(0, cursor * 3);
    const finalHeightColors =
      cursor === capPoints ? heightColors : heightColors.subarray(0, cursor * 3);
    const finalIntensities =
      intensities && cursor < capPoints ? intensities.subarray(0, cursor) : intensities;
    const finalNativeRgb =
      nativeRgb && cursor < capPoints ? nativeRgb.subarray(0, cursor * 3) : nativeRgb;
    const activeColors =
      descriptor.preferNativeRgb && finalNativeRgb ? finalNativeRgb : finalHeightColors;

    const existingPos = geom.getAttribute("position") as THREE.BufferAttribute | undefined;
    let replacedAttribute = false;
    if (existingPos && existingPos.array instanceof Float32Array && existingPos.count >= cursor) {
      existingPos.array.set(finalPositions);
    } else {
      const posAttr = new THREE.BufferAttribute(finalPositions, 3);
      posAttr.setUsage(THREE.DynamicDrawUsage);
      geom.setAttribute("position", posAttr);
      replacedAttribute = true;
    }
    const existingCol = geom.getAttribute("color") as THREE.BufferAttribute | undefined;
    if (existingCol && existingCol.array instanceof Float32Array && existingCol.count >= cursor) {
      existingCol.array.set(activeColors);
    } else {
      const colAttr = new THREE.BufferAttribute(activeColors.slice(), 3);
      colAttr.setUsage(THREE.DynamicDrawUsage);
      geom.setAttribute("color", colAttr);
      replacedAttribute = true;
    }
    geom.setDrawRange(0, cursor);
    geom.boundingSphere = null;
    if (replacedAttribute) {
      this.triViewGeometryStale = true;
      if (this.triViewActive && this.triViewPass.setGeometry(geom)) {
        this.invalidateTri();
      }
    }

    this.heightColors = finalHeightColors;
    this.intensities = finalIntensities;
    this.nativeRgb = finalNativeRgb;
    this.baseColors = activeColors;
    this.cpuMaterializedVersion = {
      sceneGeneration: this.sceneGeneration,
      pointVersion: this.pointVersion,
    };
    this.cpuMaterializationCount += 1;
    return true;
  }

  getRecoveryState(): PointCloudRecoveryState | null {
    return this.recoveryState;
  }

  getRecoveryDescriptor(): PointCloudRecoveryDescriptor | null {
    return this.recoveryDescriptor;
  }

  subscribeRecoveryState(listener: (state: PointCloudRecoveryState | null) => void): () => void {
    this.recoveryListeners.add(listener);
    return () => {
      this.recoveryListeners.delete(listener);
    };
  }

  isPointWriteBlocked(): boolean {
    return this.recoveryState != null && this.recoveryState.kind !== "ready";
  }

  evictRecoveryCache(): void {
    if (!this.recoveryDescriptor) return;
    if (this.recoveryDescriptor.kind === "pcd") {
      this.recoveryDescriptor = {
        ...this.recoveryDescriptor,
        decodedFrame: null,
      };
      return;
    }
    this.recoveryDescriptor = {
      ...this.recoveryDescriptor,
      packedNodes: new Map(),
    };
  }

  private setRecoveryState(next: PointCloudRecoveryState | null): void {
    if (
      this.recoveryState?.kind === "recovering" &&
      next?.kind === "recovering" &&
      this.recoveryState.reason === next.reason
    ) {
      this.recoveryState = next;
      return;
    }
    this.recoveryState = next;
    for (const listener of [...this.recoveryListeners]) {
      listener(next);
    }
  }

  private abortActiveComputeOps(): void {
    for (const controller of [...this.activeComputeControllers]) {
      controller.abort();
    }
    this.activeComputeControllers.clear();
  }

  private cancelActiveRecovery(): void {
    this.activeRecoveryRunId += 1;
    this.activeRecoveryController?.abort();
    this.activeRecoveryController = null;
  }

  invalidateGpuHandlesForDeviceLoss(reason = "webgpu-device-lost"): void {
    this.deviceLost = true;
    this.abortActiveComputeOps();
    if (this.octreeSession) {
      this.octreeSession.refinement?.abort();
      this.octreeSession.refinement = null;
      if (this.octreeSession.refineTimer !== null) {
        window.clearTimeout(this.octreeSession.refineTimer);
        this.octreeSession.refineTimer = null;
      }
    }
    this.unsubscribeCompute?.();
    this.unsubscribeCompute = undefined;
    this.gpuCuboidCompute?.invalidate();
    this.gpuCuboidCompute = null;
    this.gpuOctreePipeline?.invalidate();
    this.gpuOctreePipeline = null;
    this.computeSession = null;

    this.unsubscribeSharedPositions?.();
    this.unsubscribeSharedPositions = undefined;
    this.sharedPointPositions?.invalidate();
    this.sharedPointPositions = null;
    this.notifySharedPointPositionsListeners();

    if (this.recoveryState?.kind === "ready") {
      this.setRecoveryState({
        kind: "recovering",
        reason,
        previousView: this.getViewState(),
      });
    }
    this.notifyPointCloudCommitListeners();
    this.syncPointCloudRuntimeBudget();
  }

  markSourceUnavailable(reason: string): void {
    this.clearPointCloudForUnavailable(reason);
  }

  private clearPointCloudForUnavailable(reason: string): void {
    this.activeLoadSeq += 1;
    this.cancelActiveRecovery();
    this.abortActiveComputeOps();
    this.cancelOctreeLodSession();
    this.disposeCompute();
    this.qualityGroundGrid.visible = false;
    this.setCameraTextureColorization(null);
    this.removePoints();
    this.disposeSharedPointPositions();
    this.recoveryDescriptor = null;
    this.activePointIdentity = null;
    this.activePointMaskIndices = null;
    this.spatialGrid = null;
    this.triViewPass.setGeometry(null);
    this.triViewOverviewBox = null;
    this.triViewPass.setOverviewBox(null);
    this.heightColors = null;
    this.intensities = null;
    this.nativeRgb = null;
    this.baseColors = null;
    this.cpuMaterializedVersion = null;
    this.triViewGeometryStale = false;
    this.groundZ = 0;
    this.sceneGeneration += 1;
    this.pointVersion += 1;
    this.pointPositionsGeneration += 1;
    this.setRecoveryState({ kind: "source-unavailable", reason });
    this.notifyPointCloudCommitListeners();
    this.syncPointCloudRuntimeBudget();
    this.invalidateMain("source-unavailable");
    this.invalidateTri("source-unavailable");
  }

  async recoverFromDeviceLoss(
    reason = "webgpu-device-lost",
    options?: { signal?: AbortSignal },
  ): Promise<PointCloudRecoveryState> {
    const previousView =
      this.recoveryState?.kind === "recovering" && this.recoveryState.previousView
        ? this.recoveryState.previousView
        : this.getViewState();
    const descriptor = this.recoveryDescriptor;
    this.invalidateGpuHandlesForDeviceLoss(reason);
    if (!descriptor) {
      this.clearPointCloudForUnavailable(reason);
      return this.recoveryState!;
    }
    const { state } = await this.restoreFromRecoveryDescriptor(descriptor, {
      reason,
      previousView,
      visible: this.points?.visible ?? true,
      signal: options?.signal,
      inPlace: true,
    });
    return state;
  }

  async restoreFromRecoveryDescriptor(
    descriptor: PointCloudRecoveryDescriptor,
    options?: {
      reason?: string;
      previousView?: PointCloudViewState | null;
      shouldCommit?: () => boolean;
      visible?: boolean;
      signal?: AbortSignal;
      inPlace?: boolean;
    },
  ): Promise<{ state: PointCloudRecoveryState; stats: PointCloudStats | null }> {
    const reason = options?.reason ?? "webgpu-device-lost";
    const previousView =
      options?.previousView !== undefined
        ? options.previousView
        : this.recoveryState?.kind === "recovering"
          ? this.recoveryState.previousView
          : this.getViewState();
    const savedHighlight = this.activePointMaskIndices ? [...this.activePointMaskIndices] : null;
    const savedTriViewBox = this.triViewBox;
    const wasVisible = options?.visible ?? this.points?.visible ?? true;

    this.cancelActiveRecovery();
    const runId = ++this.activeRecoveryRunId;
    const controller = new AbortController();
    this.activeRecoveryController = controller;
    const externalSignal = options?.signal;
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort(externalSignal.reason);
      } else {
        externalSignal.addEventListener("abort", () => controller.abort(externalSignal.reason), {
          once: true,
          signal: controller.signal,
        });
      }
    }

    this.setRecoveryState({
      kind: "recovering",
      reason,
      previousView,
    });

    const isRecoveryCurrent = () =>
      !this.disposed &&
      !controller.signal.aborted &&
      runId === this.activeRecoveryRunId &&
      (options?.shouldCommit?.() ?? true);

    try {
      if (descriptor.ownerKey !== originalOwnerKey()) {
        throw new Error("Point cloud source authorization was revoked");
      }

      if (descriptor.kind === "pcd") {
        let frame = descriptor.decodedFrame;
        if (!frame) {
          if (!descriptor.url) {
            throw new Error("Point cloud source URL is unavailable for recovery");
          }
          frame = await loadTimedDecodedPointCloudFrame(
            descriptor.url,
            descriptor.axisConvention,
            descriptor.decimateThreshold,
          );
          if (!isRecoveryCurrent()) {
            return {
              state: this.recoveryState ?? {
                kind: "source-unavailable",
                reason: "Recovery superseded",
              },
              stats: null,
            };
          }
          if (descriptor.ownerKey !== originalOwnerKey()) {
            throw new Error("Point cloud source authorization was revoked");
          }
        }
        const stats = this.commitDecodedFrameInternal(
          frame,
          {
            visible: wasVisible,
            preserveView: true,
            sourceUrl: descriptor.url ?? undefined,
            axisConvention: descriptor.axisConvention,
            sourceIdentity: descriptor.sourceIdentity,
            shouldCommit: isRecoveryCurrent,
          },
          {
            forceCpuOnly: true,
            preserveSceneGeneration: Boolean(options?.inPlace),
            ownerKey: descriptor.ownerKey,
          },
        );
        if (!isRecoveryCurrent()) {
          return {
            state: this.recoveryState ?? {
              kind: "source-unavailable",
              reason: "Recovery superseded",
            },
            stats: null,
          };
        }
        this.recoveryCpuRebuildCount += 1;
        if (previousView) this.applyViewState(previousView);
        if (savedTriViewBox) {
          this.triViewBox = savedTriViewBox;
          this.triViewPass.setBox(savedTriViewBox);
          this.syncTriViewGeometry();
        }
        if (savedHighlight && savedHighlight.length > 0) {
          this.highlightPointMask(savedHighlight);
        }
        return { state: this.recoveryState!, stats };
      }

      const mergedPacked = new Map<string, Uint8Array>(descriptor.packedNodes);
      const missingNodes = descriptor.activeNodes.filter((node) => !mergedPacked.has(node.id));
      if (missingNodes.length > 0) {
        const fetched = await loadOctreeLodNodes(descriptor.manifest, missingNodes, {
          chunkUrl: descriptor.chunkUrl,
          fetchImpl: descriptor.fetchImpl,
          signal: controller.signal,
        });
        if (!isRecoveryCurrent()) {
          return {
            state: this.recoveryState ?? {
              kind: "source-unavailable",
              reason: "Recovery superseded",
            },
            stats: null,
          };
        }
        if (descriptor.ownerKey !== originalOwnerKey()) {
          throw new Error("Point cloud source authorization was revoked");
        }
        for (const slice of fetched) {
          mergedPacked.set(slice.node.id, slice.packedBytes);
        }
      }

      const orderedSlices: Array<{ node: AapPointCloudLodNodeV1; packedBytes: Uint8Array }> = [];
      for (const node of descriptor.activeNodes) {
        const packedBytes = mergedPacked.get(node.id);
        if (!packedBytes) {
          throw new Error(`Missing octree node ${node.id} during CPU recovery`);
        }
        orderedSlices.push({ node, packedBytes });
      }

      const unpacked = unpackSelectedOctreeNodesCpu({
        manifest: descriptor.manifest,
        nodes: orderedSlices,
        maxPoints: descriptor.pointBudget,
        frustumCullPoints: false,
        preferNativeRgb: descriptor.preferNativeRgb,
        signal: controller.signal,
      });
      if (!isRecoveryCurrent()) {
        return {
          state: this.recoveryState ?? {
            kind: "source-unavailable",
            reason: "Recovery superseded",
          },
          stats: null,
        };
      }
      if (unpacked.pointCount === 0) {
        throw new Error("Recovered octree contains no usable points");
      }

      this.cancelOctreeLodSession();
      const octreeController = new AbortController();
      this.octreeLoad = octreeController;
      const activeNodeIds = descriptor.activeNodes.map((node) => node.id);
      this.octreeSession = {
        manifest: descriptor.manifest,
        manifestUrl: descriptor.manifestUrl,
        options: {
          sourceUrl: descriptor.sourceUrl ?? undefined,
          axisConvention: descriptor.axisConvention,
          chunkUrl: descriptor.chunkUrl,
          fetchImpl: descriptor.fetchImpl,
          frustumCullPoints: descriptor.frustumCullPoints,
          visible: wasVisible,
          preserveView: true,
        },
        signal: octreeController.signal,
        activeNodeSignature: `${descriptor.pointBudget}:${activeNodeIds.join(",")}`,
        activeNodeIds,
        activeNodes: [...descriptor.activeNodes],
        activeNodeCount: descriptor.activeNodes.length,
        unpackBackend: "cpu",
        refineTimer: null,
        refinement: null,
      };

      this.commitUnpackedOctreePoints(
        descriptor.manifest,
        unpacked.positions,
        unpacked.colors,
        descriptor.activeNodes,
        mergedPacked,
        wasVisible,
        false,
        undefined,
        {
          forceCpuOnly: true,
          incrementSceneGeneration: !options?.inPlace,
          ownerKey: descriptor.ownerKey,
          pointBudget: descriptor.pointBudget,
        },
      );
      this.recoveryCpuRebuildCount += 1;
      if (previousView) this.applyViewState(previousView);
      if (savedTriViewBox) {
        this.triViewBox = savedTriViewBox;
        this.triViewPass.setBox(savedTriViewBox);
        this.syncTriViewGeometry();
      }
      const stats = this.octreeStats(
        descriptor.manifest,
        descriptor.activeNodes.length,
        "cpu",
        Math.max(0, descriptor.manifest.nodes.length - descriptor.activeNodes.length),
      );
      return { state: this.recoveryState!, stats };
    } catch (error) {
      if (!isRecoveryCurrent()) {
        return {
          state: this.recoveryState ?? { kind: "source-unavailable", reason: "Recovery aborted" },
          stats: null,
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      this.clearPointCloudForUnavailable(message);
      return { state: this.recoveryState!, stats: null };
    } finally {
      if (this.activeRecoveryController === controller) {
        this.activeRecoveryController = null;
      }
    }
  }

  async loadPcd(
    url: string,
    convention: LidarAxisConvention = "iso_8855",
    options: PointCloudLoadOptions = {},
  ): Promise<PointCloudStats> {
    this.cancelActiveRecovery();
    this.cancelOctreeLodSession();
    const loadSeq = ++this.activeLoadSeq;
    const frame =
      options.pointCloudFormat !== undefined || options.binLayout !== undefined
        ? await loadTimedDecodedPointCloudFrame(url, convention, this.decimateThreshold, {
            format: options.pointCloudFormat,
            binLayout: options.binLayout,
          })
        : await loadTimedDecodedPointCloudFrame(url, convention, this.decimateThreshold);
    return this.commitDecodedFrameInternal(
      frame,
      {
        ...options,
        sourceUrl: options.sourceUrl ?? url,
        axisConvention: options.axisConvention ?? convention,
        sourceIdentity: options.sourceIdentity ?? url,
        shouldCommit: () =>
          !this.disposed &&
          loadSeq === this.activeLoadSeq &&
          (!options.shouldCommit || options.shouldCommit()),
      },
      { forceCpuOnly: false, preserveSceneGeneration: false },
    );
  }

  commitDecodedFrame(
    frame: DecodedPointCloudFrame,
    options: PointCloudLoadOptions = {},
  ): PointCloudStats {
    this.cancelActiveRecovery();
    this.cancelOctreeLodSession();
    this.activeLoadSeq += 1;
    return this.commitDecodedFrameInternal(frame, options, {
      forceCpuOnly: false,
      preserveSceneGeneration: false,
    });
  }

  private commitDecodedFrameInternal(
    frame: DecodedPointCloudFrame,
    options: PointCloudLoadOptions,
    internal: {
      forceCpuOnly: boolean;
      preserveSceneGeneration: boolean;
      ownerKey?: string;
    },
  ): PointCloudStats {
    this.cancelOctreeLodSession();
    const positions = frame.positions;
    const total = frame.totalPoints;
    const rendered = frame.renderedPoints;
    const stride = frame.decimateStride;
    const decimated = stride > 1;

    const overviewBox =
      frame.overviewBox !== undefined
        ? frame.overviewBox
        : computeTriViewOverviewBox(positions, rendered);
    const stats: PointCloudStats = {
      totalPoints: total,
      renderedPoints: rendered,
      decimated,
      decimateStride: stride,
      hasIntensity: frame.intensities !== null,
      hasNativeRgb: frame.nativeRgb !== null,
      groundZ: frame.groundZ,
      zMin: frame.zMin,
      zMax: frame.zMax,
      overviewBox,
    };
    if (this.disposed || (options.shouldCommit && !options.shouldCommit())) return stats;

    this.abortActiveComputeOps();
    const nextSceneGeneration = internal.preserveSceneGeneration
      ? Math.max(1, this.sceneGeneration)
      : this.sceneGeneration + 1;
    const nextPointVersion = this.pointVersion + 1;
    const sourceIdentity =
      options.sourceIdentity ?? options.sourceUrl ?? `pcd:${nextSceneGeneration}`;

    const initialColors =
      computePointCloudModeColors(this.activeBaseColorMode, frame) ?? frame.heightColors;

    const capacity = webGpuPointCapacity(rendered);
    const sharedPositions = internal.forceCpuOnly ? null : this.ensureSharedPointPositions();
    const sharedReady = Boolean(
      sharedPositions &&
      sharedPositions.uploadFromXyz(positions, {
        sourceKind: "pcd",
        sourceKey: `pcd:${this.pointPositionsGeneration + 1}`,
        sourceIdentity,
        sceneGeneration: nextSceneGeneration,
        pointVersion: nextPointVersion,
        activeNodeIds: [],
        pointIndexStride: stride,
        pointCount: rendered,
        minCapacityPoints: capacity,
      }),
    );
    if (sharedReady) {
      this.notifySharedPointPositionsListeners();
    }

    let webGpuLayer: WebGpuPointCloudLayer | null = null;
    let pointRaycastObject: THREE.Points<THREE.BufferGeometry, THREE.PointsMaterial> | null = null;
    let pointObject: THREE.Object3D;
    let geom: THREE.BufferGeometry;
    let reusedWebGpuLayer = false;
    if (
      !internal.forceCpuOnly &&
      !this.deviceLost &&
      this.webGpuPointLayer &&
      this.pointGeometry &&
      this.points &&
      this.pointRaycastObject &&
      Boolean(this.webGpuPointLayer.getSharedPositionBuffer()) === sharedReady &&
      this.webGpuPointLayer.updatePointData(positions, initialColors)
    ) {
      geom = this.pointGeometry;
      webGpuLayer = this.webGpuPointLayer;
      pointObject = this.points;
      pointRaycastObject = this.pointRaycastObject;
      reusedWebGpuLayer = true;
    } else {
      const positionBuffer = new Float32Array(capacity * 3);
      const colorBuffer = new Float32Array(capacity * 3);
      positionBuffer.set(positions);
      colorBuffer.set(initialColors);
      geom = new THREE.BufferGeometry();
      const positionAttribute = new THREE.BufferAttribute(positionBuffer, 3);
      const colorAttribute = new THREE.BufferAttribute(colorBuffer, 3);
      positionAttribute.setUsage(THREE.DynamicDrawUsage);
      colorAttribute.setUsage(THREE.DynamicDrawUsage);
      geom.setAttribute("position", positionAttribute);
      geom.setAttribute("color", colorAttribute);
      geom.setDrawRange(0, rendered);
      webGpuLayer = this.createWebGpuLayer(geom, {
        pointSize: this.pointSize,
        sizeAttenuation: this.projectionMode === "perspective",
        selection: true,
        clipping: true,
        spreadPointBudget: capacity > POINT_BUDGET_MIN_POINTS,
        sharedPositions:
          sharedReady && sharedPositions ? { renderer: this.renderer, sharedPositions } : null,
      });
      pointObject = webGpuLayer.object;
      pointRaycastObject = new THREE.Points(
        geom,
        new THREE.PointsMaterial({ size: this.pointSize, vertexColors: false }),
      );
    }

    if (!reusedWebGpuLayer) this.removePoints();
    this.pointCloudKind = "pcd";
    this.pointIndexStride = stride;
    this.sourcePointCount = total;
    this.renderedPointCount = rendered;
    this.heightColors = frame.heightColors;
    this.intensities = frame.intensities;
    this.nativeRgb = frame.nativeRgb;
    this.baseColors = initialColors;
    this.usingCustomColors = false;
    this.hasPointMaskHighlight = false;
    this.activePointMaskIndices = null;
    this.spatialGrid = null;
    this.pointBudgetController.setTotalPoints(rendered);
    this.pointGeometry = geom;
    this.webGpuPointLayer = webGpuLayer;
    this.pointRaycastObject = pointRaycastObject;
    this.points = pointObject;
    this.sceneGeneration = nextSceneGeneration;
    this.pointVersion = nextPointVersion;
    this.pointPositionsGeneration += 1;
    this.cpuMaterializedVersion = {
      sceneGeneration: nextSceneGeneration,
      pointVersion: nextPointVersion,
    };
    this.triViewGeometryStale = false;
    this.activePointIdentity = {
      sourceKind: "pcd",
      sourceIdentity,
      sceneGeneration: nextSceneGeneration,
      activeNodeIds: [],
      pointVersion: nextPointVersion,
      pointIndexStride: stride,
      sourcePointCount: total,
      renderedPointCount: rendered,
    };
    this.recoveryDescriptor = {
      kind: "pcd",
      sourceIdentity,
      url: options.sourceUrl ?? null,
      axisConvention: options.axisConvention ?? "iso_8855",
      decimateThreshold: this.decimateThreshold,
      ownerKey: internal.ownerKey ?? originalOwnerKey(),
      decodedFrame: frame,
    };
    if (this.gpuCuboidCompute) {
      this.gpuCuboidCompute.bindSharedPositionBuffer(
        sharedReady && sharedPositions ? sharedPositions : null,
      );
    }
    this.applyPointBudgetDrawCount();
    this.setRecoveryState({
      kind: "ready",
      version: this.getPointVersion()!,
    });
    this.notifyPointCloudCommitListeners();
    this.points.visible = options.visible ?? true;
    this.triViewPass.setVisible(options.visible ?? true);
    this.viewCenter.fromArray(frame.viewCenter);
    this.viewRadius = frame.viewRadius;
    this.groundZ = frame.groundZ;
    this.triViewOverviewBox = overviewBox;
    this.triViewPass.setOverviewBox(overviewBox);
    if (!reusedWebGpuLayer) this.scene.add(this.points);
    this.syncPointCloudRuntimeBudget();
    this.applyMainClippingPlanes();
    this.syncTriViewGeometry();
    this.prewarmTriView();
    this.invalidateTri();
    if (options.preserveView) {
      this.invalidateMain("pcd-frame");
    } else {
      this.frameView();
    }
    return stats;
  }

  private ensureSharedPointPositions(): SharedPointPositionBuffer | null {
    if (this.disposed || this.deviceLost || this.rendererStatus.actualBackend !== "webgpu") {
      return null;
    }
    const backend = getThreeWebGpuBackend(this.renderer);
    if (!backend) return null;
    const runtime = getWorkbenchGpuRuntime();
    const session = this.computeSession ?? runtime.getActiveSession();
    if (!session || !runtime.isCurrentSession(session) || isSoftwareAdapter(session.adapterInfo)) {
      return null;
    }
    if (backend.device && backend.device !== session.device) {
      return null;
    }
    if (
      this.sharedPointPositions &&
      !this.sharedPointPositions.isDisposed() &&
      !this.sharedPointPositions.isInvalidated() &&
      this.sharedPointPositions.session === session
    ) {
      return this.sharedPointPositions;
    }
    this.disposeSharedPointPositions();
    const shared = new SharedPointPositionBuffer(runtime, session, {
      label: "pointcloud-shared-positions-vec4",
    });
    this.sharedPointPositions = shared;
    const unsubState = runtime.subscribe(() => {
      if (runtime.isCurrentSession(session)) return;
      const circuit = runtime.getCircuitState();
      if (circuit.kind !== "open") {
        this.invalidateGpuHandlesForDeviceLoss(circuit.reason ?? "webgpu-device-lost");
        return;
      }
      this.disposeSharedPointPositions();
      this.syncPointCloudRuntimeBudget();
    });
    const unsubRetire = runtime.registerDomainRetirementHandler?.("3d-multimodal", () => {
      this.disposeSharedPointPositions();
      this.syncPointCloudRuntimeBudget();
    });
    this.unsubscribeSharedPositions = () => {
      unsubState();
      unsubRetire?.();
    };
    return shared;
  }

  private notifySharedPointPositionsListeners(): void {
    for (const listener of this.sharedPointPositionListeners) {
      listener();
    }
  }

  private notifyPointCloudCommitListeners(): void {
    this.pointCloudCommitRevision += 1;
    const revision = this.pointCloudCommitRevision;
    for (const listener of this.pointCloudCommitListeners) {
      listener(revision);
    }
  }

  getPointCloudCommitRevision(): number {
    return this.pointCloudCommitRevision;
  }

  subscribePointCloudCommit(listener: (revision: number) => void): () => void {
    this.pointCloudCommitListeners.add(listener);
    return () => {
      this.pointCloudCommitListeners.delete(listener);
    };
  }

  private disposeSharedPointPositions(): void {
    this.unsubscribeSharedPositions?.();
    this.unsubscribeSharedPositions = undefined;
    this.gpuCuboidCompute?.bindSharedPositionBuffer(null);
    const hadShared = this.sharedPointPositions !== null;
    this.sharedPointPositions?.dispose();
    this.sharedPointPositions = null;
    if (hadShared) {
      this.notifySharedPointPositionsListeners();
    }
  }

  getSharedPointPositionBuffer(): SharedPointPositionBuffer | null {
    if (
      !this.sharedPointPositions ||
      this.sharedPointPositions.isDisposed() ||
      this.sharedPointPositions.isInvalidated()
    ) {
      return null;
    }
    return this.sharedPointPositions;
  }

  subscribeSharedPointPositions(listener: () => void): () => void {
    this.sharedPointPositionListeners.add(listener);
    return () => {
      this.sharedPointPositionListeners.delete(listener);
    };
  }

  getSharedPointPositionSnapshot(): SharedPointPositionSnapshot | null {
    return this.sharedPointPositions?.getSnapshot() ?? null;
  }

  getSharedPositionGpuBuffers(): {
    readonly renderBuffer: GPUBuffer | null;
    readonly renderColorBuffer: GPUBuffer | null;
    readonly computeBuffer: GPUBuffer | null;
    readonly ownerBuffer: GPUBuffer | null;
    readonly ownerColorBuffer: GPUBuffer | null;
    readonly uploadCount: number;
    readonly computeCpuUploadCount: number;
  } {
    return {
      renderBuffer: this.webGpuPointLayer?.getSharedPositionBuffer() ?? null,
      renderColorBuffer: this.webGpuPointLayer?.getSharedColorBuffer() ?? null,
      computeBuffer: this.gpuCuboidCompute?.getActivePositionBuffer() ?? null,
      ownerBuffer: this.sharedPointPositions?.getBuffer() ?? null,
      ownerColorBuffer: this.sharedPointPositions?.getColorBuffer() ?? null,
      uploadCount: this.sharedPointPositions?.getUploadCount() ?? 0,
      computeCpuUploadCount: this.gpuCuboidCompute?.getCpuUploadCount() ?? 0,
    };
  }

  private isGpuComputePreferred(): boolean {
    return (
      !this.disposed &&
      !this.deviceLost &&
      (this.rendererStatus.actualBackend === "webgpu" || readUnifiedWebGpuExperiment())
    );
  }

  private async acquireComputeSession(): Promise<WorkbenchGpuReadySession | null> {
    if (this.disposed || this.deviceLost) return null;
    const runtime = getWorkbenchGpuRuntime();
    const acquired = this.isGpuComputePreferred()
      ? await runtime.acquireSession({ domain: "3d-multimodal" })
      : null;
    const session = acquired && !isSoftwareAdapter(acquired.adapterInfo) ? acquired : null;
    if (this.disposed || this.deviceLost) return null;
    if (this.computeSession !== session) {
      this.disposeCompute();
      this.computeSession = session;
      if (session) {
        const unsubState = runtime.subscribe(() => {
          if (runtime.isCurrentSession(session)) return;
          const circuit = runtime.getCircuitState();
          if (circuit.kind !== "open") {
            this.invalidateGpuHandlesForDeviceLoss(circuit.reason ?? "webgpu-device-lost");
            return;
          }
          this.disposeCompute();
          this.syncPointCloudRuntimeBudget();
        });
        const unsubRetire = runtime.registerDomainRetirementHandler?.("3d-multimodal", () => {
          this.disposeCompute();
          this.syncPointCloudRuntimeBudget();
        });
        this.unsubscribeCompute = () => {
          unsubState();
          unsubRetire?.();
        };
      }
      this.syncPointCloudRuntimeBudget();
    }
    return session;
  }

  private disposeCompute(): void {
    this.unsubscribeCompute?.();
    this.unsubscribeCompute = undefined;
    this.gpuCuboidCompute?.dispose();
    this.gpuCuboidCompute = null;
    this.gpuOctreePipeline?.dispose();
    this.gpuOctreePipeline = null;
    this.computeSession = null;
  }

  private syncPointCloudRuntimeBudget(): void {
    let totalBytes = 0;
    if (this.webGpuPointLayer) {
      totalBytes += this.webGpuPointLayer.getAllocatedBufferBytes();
    }
    for (const neighbor of this.neighborPoints) {
      totalBytes += neighbor.webGpuLayer.getAllocatedBufferBytes();
    }
    if (this.gpuCuboidCompute) {
      totalBytes += this.gpuCuboidCompute.getAllocatedBytes();
    }
    if (this.gpuOctreePipeline) {
      totalBytes += this.gpuOctreePipeline.getAllocatedBytes();
    }
    this.gpuBudget.sync({
      kind: "point-cloud",
      bytes: totalBytes,
      nodes: this.octreeSession?.activeNodeCount ?? 0,
      points: this.renderedPointCount,
    });
  }

  private cancelOctreeLodSession(): void {
    const session = this.octreeSession;
    const load = this.octreeLoad;
    this.octreeSession = null;
    this.octreeLoad = null;
    load?.abort();
    session?.refinement?.abort();
    if (session?.refineTimer != null) window.clearTimeout(session.refineTimer);
  }

  private scheduleOctreeLodRefinement(delayMs = 60): void {
    const session = this.octreeSession;
    if (!session || session.signal.aborted) return;
    session.refinement?.abort();
    if (session.refineTimer !== null) window.clearTimeout(session.refineTimer);
    session.refineTimer = window.setTimeout(() => {
      session.refineTimer = null;
      void this.refineOctreeLodForCurrentView().catch(() => {
        if (this.octreeSession === session && !session.signal.aborted) {
          this.cancelOctreeLodSession();
          session.options.onUnavailable?.();
        }
      });
    }, delayMs);
  }

  private getOctreeStreamPointBudget(): number {
    const snap = this.pointBudgetController.getSnapshot();
    return snap.mode === "manual"
      ? snap.manualBudget
      : Math.max(snap.manualBudget, this.decimateThreshold);
  }

  private commitUnpackedOctreePoints(
    manifest: AapPointCloudLodManifestV1,
    positions: Float32Array,
    colors: Float32Array,
    activeNodes: readonly AapPointCloudLodNodeV1[],
    packedNodes: ReadonlyMap<string, Uint8Array>,
    visible: boolean,
    frameCamera: boolean,
    positionsVec4?: Float32Array,
    options?: {
      forceCpuOnly?: boolean;
      incrementSceneGeneration?: boolean;
      ownerKey?: string;
      pointBudget?: number;
    },
  ): void {
    const forceCpuOnly = Boolean(options?.forceCpuOnly);
    const rendered = Math.floor(positions.length / 3);
    const total = Math.max(rendered, manifest.total_points);
    const capacity = webGpuPointCapacity(rendered);
    const activeNodeIds = activeNodes.map((node) => node.id);
    const nextSceneGeneration = options?.incrementSceneGeneration
      ? this.sceneGeneration + 1
      : Math.max(1, this.sceneGeneration);
    const nextPointVersion = this.pointVersion + 1;
    const sharedPositions = forceCpuOnly ? null : this.ensureSharedPointPositions();
    const sharedSourceKey = `octree:${this.pointPositionsGeneration + 1}`;
    const sharedReady = Boolean(
      sharedPositions &&
      (positionsVec4 && positionsVec4.length >= rendered * 4
        ? sharedPositions.uploadFromVec4(positionsVec4, {
            sourceKind: "octree",
            sourceKey: sharedSourceKey,
            sourceIdentity: manifest.source_fingerprint,
            sceneGeneration: nextSceneGeneration,
            pointVersion: nextPointVersion,
            activeNodeIds,
            pointIndexStride: 1,
            pointCount: rendered,
            minCapacityPoints: capacity,
          })
        : sharedPositions.uploadFromXyz(positions, {
            sourceKind: "octree",
            sourceKey: sharedSourceKey,
            sourceIdentity: manifest.source_fingerprint,
            sceneGeneration: nextSceneGeneration,
            pointVersion: nextPointVersion,
            activeNodeIds,
            pointIndexStride: 1,
            pointCount: rendered,
            minCapacityPoints: capacity,
          })),
    );
    if (sharedReady) {
      this.notifySharedPointPositionsListeners();
    }
    let webGpuLayer: WebGpuPointCloudLayer | null = null;
    let pointRaycastObject: THREE.Points<THREE.BufferGeometry, THREE.PointsMaterial> | null = null;
    let pointObject: THREE.Object3D;
    let geom: THREE.BufferGeometry;
    let reusedWebGpuLayer = false;

    if (
      !forceCpuOnly &&
      !this.deviceLost &&
      this.webGpuPointLayer &&
      this.pointGeometry &&
      this.points &&
      this.pointRaycastObject &&
      Boolean(this.webGpuPointLayer.getSharedPositionBuffer()) === sharedReady &&
      this.webGpuPointLayer.updatePointData(positions, colors)
    ) {
      geom = this.pointGeometry;
      webGpuLayer = this.webGpuPointLayer;
      pointObject = this.points;
      pointRaycastObject = this.pointRaycastObject;
      reusedWebGpuLayer = true;
    } else {
      const positionBuffer = new Float32Array(capacity * 3);
      const colorBuffer = new Float32Array(capacity * 3);
      positionBuffer.set(positions);
      colorBuffer.set(colors);
      geom = new THREE.BufferGeometry();
      const positionAttribute = new THREE.BufferAttribute(positionBuffer, 3);
      const colorAttribute = new THREE.BufferAttribute(colorBuffer, 3);
      positionAttribute.setUsage(THREE.DynamicDrawUsage);
      colorAttribute.setUsage(THREE.DynamicDrawUsage);
      geom.setAttribute("position", positionAttribute);
      geom.setAttribute("color", colorAttribute);
      geom.setDrawRange(0, rendered);
      webGpuLayer = this.createWebGpuLayer(geom, {
        pointSize: this.pointSize,
        sizeAttenuation: this.projectionMode === "perspective",
        selection: true,
        clipping: true,
        spreadPointBudget: capacity > POINT_BUDGET_MIN_POINTS,
        sharedPositions:
          sharedReady && sharedPositions ? { renderer: this.renderer, sharedPositions } : null,
      });
      pointObject = webGpuLayer.object;
      pointRaycastObject = new THREE.Points(
        geom,
        new THREE.PointsMaterial({ size: this.pointSize, vertexColors: false }),
      );
    }

    if (!reusedWebGpuLayer) this.removePoints();

    this.abortActiveComputeOps();
    this.pointCloudKind = "octree";
    this.pointIndexStride = 1;
    this.sourcePointCount = total;
    this.renderedPointCount = rendered;
    this.heightColors = colors;
    this.intensities = null;
    this.nativeRgb = null;
    this.baseColors = colors;
    this.usingCustomColors = false;
    this.hasPointMaskHighlight = false;
    this.activePointMaskIndices = null;
    this.spatialGrid = null;
    this.pointBudgetController.setTotalPoints(rendered);
    this.pointGeometry = geom;
    this.webGpuPointLayer = webGpuLayer;
    this.pointRaycastObject = pointRaycastObject;
    this.points = pointObject;
    this.sceneGeneration = nextSceneGeneration;
    this.pointVersion = nextPointVersion;
    this.pointPositionsGeneration += 1;
    this.cpuMaterializedVersion = {
      sceneGeneration: nextSceneGeneration,
      pointVersion: nextPointVersion,
    };
    this.triViewGeometryStale = false;
    this.activePointIdentity = {
      sourceKind: "octree",
      sourceIdentity: manifest.source_fingerprint,
      sceneGeneration: nextSceneGeneration,
      activeNodeIds,
      pointVersion: nextPointVersion,
      pointIndexStride: 1,
      sourcePointCount: total,
      renderedPointCount: rendered,
    };
    const octreeOptions = this.octreeSession?.options;
    this.recoveryDescriptor = {
      kind: "octree",
      sourceIdentity: manifest.source_fingerprint,
      sourceUrl: octreeOptions?.sourceUrl ?? null,
      manifestUrl: this.octreeSession?.manifestUrl ?? null,
      axisConvention: octreeOptions?.axisConvention ?? manifest.axis_convention,
      manifest,
      activeNodes: [...activeNodes],
      packedNodes: new Map(packedNodes),
      chunkUrl: octreeOptions?.chunkUrl,
      fetchImpl: octreeOptions?.fetchImpl,
      frustumCullPoints: Boolean(octreeOptions?.frustumCullPoints),
      preferNativeRgb:
        this.activeBaseColorMode === "native_rgb" && manifest.attributes.includes("rgb"),
      pointBudget: options?.pointBudget ?? this.getOctreeStreamPointBudget(),
      ownerKey: options?.ownerKey ?? originalOwnerKey(),
    };
    if (this.gpuCuboidCompute) {
      this.gpuCuboidCompute.bindSharedPositionBuffer(
        sharedReady && sharedPositions ? sharedPositions : null,
      );
    }
    if (this.octreeSession) {
      this.octreeSession.activeNodeIds = activeNodeIds;
      this.octreeSession.activeNodes = [...activeNodes];
      this.octreeSession.activeNodeCount = activeNodes.length;
    }
    this.applyPointBudgetDrawCount();
    this.setRecoveryState({
      kind: "ready",
      version: this.getPointVersion()!,
    });
    this.notifyPointCloudCommitListeners();
    this.points.visible = visible;
    this.triViewPass.setVisible(visible);

    const [minX, minY, minZ] = manifest.bounds.min;
    const [maxX, maxY, maxZ] = manifest.bounds.max;
    this.viewCenter.set((minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5);
    this.viewRadius = Math.max(4, Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) * 0.35);
    this.groundZ = minZ;
    this.triViewOverviewBox =
      computeTriViewOverviewBox(positions, rendered) ??
      buildTriViewOverviewBoxFromBounds(manifest.bounds.min, manifest.bounds.max);
    this.triViewPass.setOverviewBox(this.triViewOverviewBox);

    if (!reusedWebGpuLayer) this.scene.add(this.points);
    this.syncPointCloudRuntimeBudget();
    this.applyMainClippingPlanes();
    this.syncTriViewGeometry();
    this.prewarmTriView();
    this.invalidateTri();
    if (frameCamera) {
      this.frameView();
    } else {
      this.invalidateMain("octree-lod-refine");
    }
  }

  private commitDirectGpuOctreePoints(
    manifest: AapPointCloudLodManifestV1,
    rendered: number,
    sharedPositions: SharedPointPositionBuffer,
    activeNodes: readonly AapPointCloudLodNodeV1[],
    packedNodes: ReadonlyMap<string, Uint8Array>,
    visible: boolean,
    frameCamera: boolean,
    options?: {
      incrementSceneGeneration?: boolean;
      ownerKey?: string;
      pointBudget?: number;
    },
  ): void {
    const total = Math.max(rendered, manifest.total_points);
    const activeNodeIds = activeNodes.map((node) => node.id);
    const nextSceneGeneration = options?.incrementSceneGeneration
      ? this.sceneGeneration + 1
      : Math.max(1, this.sceneGeneration);
    const nextPointVersion = this.pointVersion + 1;
    const sharedSourceKey = `octree:${this.pointPositionsGeneration + 1}`;
    const snap = sharedPositions.commitDirectGpuWrite({
      sourceKind: "octree",
      sourceKey: sharedSourceKey,
      sourceIdentity: manifest.source_fingerprint,
      sceneGeneration: nextSceneGeneration,
      pointVersion: nextPointVersion,
      activeNodeIds,
      pointIndexStride: 1,
      pointCount: rendered,
      hasDirectColors: true,
    });
    if (!snap || !snap.colorBuffer) {
      throw new DOMException("Octree shared GPU buffer commit failed", "AbortError");
    }
    this.notifySharedPointPositionsListeners();

    let webGpuLayer: WebGpuPointCloudLayer | null = null;
    let pointRaycastObject: THREE.Points<THREE.BufferGeometry, THREE.PointsMaterial> | null = null;
    let pointObject: THREE.Object3D;
    let geom: THREE.BufferGeometry;
    let reusedWebGpuLayer = false;

    if (
      !this.deviceLost &&
      this.webGpuPointLayer &&
      this.pointGeometry &&
      this.points &&
      this.pointRaycastObject &&
      this.webGpuPointLayer.getSharedPositionBuffer() === snap.buffer &&
      this.webGpuPointLayer.getSharedColorBuffer() === snap.colorBuffer &&
      this.webGpuPointLayer.updateGpuDirectPointCount(rendered)
    ) {
      geom = this.pointGeometry;
      webGpuLayer = this.webGpuPointLayer;
      pointObject = this.points;
      pointRaycastObject = this.pointRaycastObject;
      reusedWebGpuLayer = true;
    } else {
      geom = new THREE.BufferGeometry();
      geom.setDrawRange(0, rendered);
      webGpuLayer = this.createWebGpuLayer(geom, {
        pointSize: this.pointSize,
        sizeAttenuation: this.projectionMode === "perspective",
        selection: true,
        clipping: true,
        spreadPointBudget: snap.capacityPoints > POINT_BUDGET_MIN_POINTS,
        pointCapacity: snap.capacityPoints,
        initialPointCount: rendered,
        sharedPositions: { renderer: this.renderer, sharedPositions },
      });
      pointObject = webGpuLayer.object;
      pointRaycastObject = new THREE.Points(
        geom,
        new THREE.PointsMaterial({ size: this.pointSize, vertexColors: false }),
      );
    }

    if (!reusedWebGpuLayer) this.removePoints();

    this.abortActiveComputeOps();
    this.pointCloudKind = "octree";
    this.pointIndexStride = 1;
    this.sourcePointCount = total;
    this.renderedPointCount = rendered;
    this.heightColors = null;
    this.intensities = null;
    this.nativeRgb = null;
    this.baseColors = null;
    this.usingCustomColors = false;
    this.hasPointMaskHighlight = false;
    this.activePointMaskIndices = null;
    this.spatialGrid = null;
    this.cpuMaterializedVersion = null;
    this.pointBudgetController.setTotalPoints(rendered);
    this.pointGeometry = geom;
    this.webGpuPointLayer = webGpuLayer;
    this.pointRaycastObject = pointRaycastObject;
    this.points = pointObject;
    this.sceneGeneration = nextSceneGeneration;
    this.pointVersion = nextPointVersion;
    this.pointPositionsGeneration += 1;
    this.activePointIdentity = {
      sourceKind: "octree",
      sourceIdentity: manifest.source_fingerprint,
      sceneGeneration: nextSceneGeneration,
      activeNodeIds,
      pointVersion: nextPointVersion,
      pointIndexStride: 1,
      sourcePointCount: total,
      renderedPointCount: rendered,
    };
    const octreeOptions = this.octreeSession?.options;
    this.recoveryDescriptor = {
      kind: "octree",
      sourceIdentity: manifest.source_fingerprint,
      sourceUrl: octreeOptions?.sourceUrl ?? null,
      manifestUrl: this.octreeSession?.manifestUrl ?? null,
      axisConvention: octreeOptions?.axisConvention ?? manifest.axis_convention,
      manifest,
      activeNodes: [...activeNodes],
      packedNodes: new Map(packedNodes),
      chunkUrl: octreeOptions?.chunkUrl,
      fetchImpl: octreeOptions?.fetchImpl,
      frustumCullPoints: Boolean(octreeOptions?.frustumCullPoints),
      preferNativeRgb:
        this.activeBaseColorMode === "native_rgb" && manifest.attributes.includes("rgb"),
      pointBudget: options?.pointBudget ?? this.getOctreeStreamPointBudget(),
      ownerKey: options?.ownerKey ?? originalOwnerKey(),
    };
    if (this.gpuCuboidCompute) {
      this.gpuCuboidCompute.bindSharedPositionBuffer(sharedPositions);
    }
    if (this.octreeSession) {
      this.octreeSession.activeNodeIds = activeNodeIds;
      this.octreeSession.activeNodes = [...activeNodes];
      this.octreeSession.activeNodeCount = activeNodes.length;
    }
    this.applyPointBudgetDrawCount();
    this.setRecoveryState({
      kind: "ready",
      version: this.getPointVersion()!,
    });
    this.notifyPointCloudCommitListeners();
    this.points.visible = visible;
    this.triViewPass.setVisible(visible);

    const [minX, minY, minZ] = manifest.bounds.min;
    const [maxX, maxY, maxZ] = manifest.bounds.max;
    this.viewCenter.set((minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5);
    this.viewRadius = Math.max(4, Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) * 0.35);
    this.groundZ = minZ;
    this.triViewOverviewBox = buildTriViewOverviewBoxFromBounds(
      manifest.bounds.min,
      manifest.bounds.max,
    );
    this.triViewPass.setOverviewBox(this.triViewOverviewBox);

    if (!reusedWebGpuLayer) this.scene.add(this.points);
    this.syncPointCloudRuntimeBudget();
    this.applyMainClippingPlanes();
    this.syncTriViewGeometry();
    if (!this.triViewGeometryStale) {
      this.prewarmTriView();
    }
    this.invalidateTri();
    if (frameCamera) {
      this.frameView();
    } else {
      this.invalidateMain("octree-lod-refine");
    }
  }

  private async unpackOctreeNodes(
    manifest: AapPointCloudLodManifestV1,
    nodes: AapPointCloudLodManifestV1["nodes"],
    options: OctreeLodLoadOptions,
    signal: AbortSignal,
    maxPoints: number,
    viewProjMatrix?: Float32Array,
    isCurrent?: () => boolean,
  ) {
    const slices = await loadOctreeLodNodes(manifest, nodes, {
      chunkUrl: options.chunkUrl,
      signal,
      fetchImpl: options.fetchImpl,
    });
    signal.throwIfAborted();
    const session = await this.acquireComputeSession();
    signal.throwIfAborted();
    if (isCurrent && !isCurrent()) {
      throw new DOMException("Octree LOD unpack superseded", "AbortError");
    }
    const frustumCullPoints = Boolean(viewProjMatrix && options.frustumCullPoints);
    const preferNativeRgb =
      this.activeBaseColorMode === "native_rgb" && manifest.attributes.includes("rgb");

    if (session && !this.deviceLost && !frustumCullPoints) {
      const sharedPositions = this.ensureSharedPointPositions();
      const totalCandidatePoints = slices.reduce((acc, entry) => acc + entry.node.point_count, 0);
      const capPoints = Math.min(maxPoints, Math.max(0, totalCandidatePoints));
      if (sharedPositions && capPoints > 0) {
        const capacity = webGpuPointCapacity(capPoints);
        const target = sharedPositions.prepareDirectGpuWrite(capPoints, {
          minCapacityPoints: capacity,
          withColorBuffer: true,
        });
        if (target && target.colorBuffer) {
          try {
            this.gpuOctreePipeline ??= new GpuOctreeCullUnpackPipeline(
              getWorkbenchGpuRuntime(),
              session,
            );
            const direct = this.gpuOctreePipeline.unpackBatchDirectToGpu({
              manifest,
              nodes: slices,
              maxPoints: capPoints,
              targetPositionBuffer: target.positionBuffer,
              targetColorBuffer: target.colorBuffer,
              targetCapacityPoints: target.capacityPoints,
              preferNativeRgb,
              signal,
            });
            if (direct) {
              this.directGpuUnpackCount += 1;
              return {
                mode: "gpu-direct" as const,
                backend: "webgpu" as const,
                pointCount: direct.pointCount,
                sharedPositions,
                slices,
              };
            }
          } catch (error) {
            signal.throwIfAborted();
            if (this.deviceLost) {
              throw new DOMException("Octree compute device invalidated", "AbortError");
            }
            if (!(await this.recoverComputeReadback(session, error))) throw error;
          }
        }
      }
    }

    const request = {
      manifest,
      nodes: slices,
      maxPoints,
      frustumCullPoints,
      viewProjMatrix,
      preferNativeRgb,
      signal,
    };
    return {
      mode: "cpu" as const,
      unpacked: unpackSelectedOctreeNodesCpu(request),
      slices,
    };
  }

  private octreeStats(
    manifest: AapPointCloudLodManifestV1,
    activeNodeCount: number,
    unpackBackend: OctreeLodStreamStats["unpackBackend"],
    culledNodeCount: number,
    triViewLeafCount = 0,
    rootFirstFrameMs = 0,
  ): OctreeLodStreamStats {
    return {
      totalPoints: manifest.total_points,
      renderedPoints: this.renderedPointCount,
      decimated: this.renderedPointCount < manifest.total_points,
      decimateStride: 1,
      hasIntensity: manifest.attributes.includes("intensity"),
      hasNativeRgb: manifest.attributes.includes("rgb"),
      groundZ: manifest.bounds.min[2],
      zMin: manifest.bounds.min[2],
      zMax: manifest.bounds.max[2],
      overviewBox: this.triViewOverviewBox,
      rootFirstFrameMs,
      activeNodeCount,
      culledNodeCount,
      triViewLeafCount,
      unpackBackend,
    };
  }

  async loadOctreeLodManifest(
    manifestOrUrl: string | AapPointCloudLodManifestV1,
    options: OctreeLodLoadOptions = {},
  ): Promise<OctreeLodStreamStats> {
    const tStart = performance.now();
    this.cancelActiveRecovery();
    this.cancelOctreeLodSession();
    const loadSeq = ++this.activeLoadSeq;
    const controller = new AbortController();
    const { signal } = controller;
    this.octreeLoad = controller;
    const parent = options.signal;
    if (parent) {
      signal.addEventListener(
        "abort",
        () => {
          if (this.octreeLoad === controller) this.cancelOctreeLodSession();
        },
        { once: true },
      );
      if (parent.aborted) {
        controller.abort(parent.reason);
      } else {
        parent.addEventListener("abort", () => controller.abort(parent.reason), {
          once: true,
          signal,
        });
      }
    }
    try {
      const manifest = await loadPointCloudLodManifestV1(manifestOrUrl, signal, options.fetchImpl);
      if (options.axisConvention && manifest.axis_convention !== options.axisConvention) {
        throw new Error("Octree LOD axis convention does not match the point cloud");
      }
      const roots = manifest.nodes.filter((node) => node.depth === 0 && node.point_count > 0);
      if (roots.length === 0) throw new Error("Octree LOD is missing a nonempty root");
      const budget = this.getOctreeStreamPointBudget();
      const isLoadCurrent = () =>
        !this.disposed &&
        loadSeq === this.activeLoadSeq &&
        (!options.shouldCommit || options.shouldCommit());
      const result = await this.unpackOctreeNodes(
        manifest,
        roots,
        options,
        signal,
        budget,
        undefined,
        isLoadCurrent,
      );
      signal.throwIfAborted();
      if (!isLoadCurrent()) {
        throw new DOMException("Octree LOD load superseded", "AbortError");
      }
      const pointCount =
        result.mode === "gpu-direct" ? result.pointCount : result.unpacked.pointCount;
      const unpackBackend = result.mode === "gpu-direct" ? result.backend : result.unpacked.backend;
      if (pointCount === 0) throw new Error("Octree LOD root has no usable points");
      const rootNodeIds = roots.map((n) => n.id);
      const packedMap = new Map<string, Uint8Array>();
      for (const slice of result.slices) {
        packedMap.set(slice.node.id, slice.packedBytes);
      }
      this.octreeSession = {
        manifest,
        manifestUrl: typeof manifestOrUrl === "string" ? manifestOrUrl : null,
        options,
        signal,
        activeNodeSignature: `${budget}:${rootNodeIds.join(",")}`,
        activeNodeIds: rootNodeIds,
        activeNodes: [...roots],
        activeNodeCount: roots.length,
        unpackBackend,
        refineTimer: null,
        refinement: null,
      };
      if (result.mode === "gpu-direct") {
        this.commitDirectGpuOctreePoints(
          manifest,
          result.pointCount,
          result.sharedPositions,
          roots,
          packedMap,
          options.visible ?? true,
          !options.preserveView,
          {
            incrementSceneGeneration: true,
            pointBudget: budget,
          },
        );
      } else {
        this.commitUnpackedOctreePoints(
          manifest,
          result.unpacked.positions,
          result.unpacked.colors,
          roots,
          packedMap,
          options.visible ?? true,
          !options.preserveView,
          result.unpacked.positionsVec4,
          {
            forceCpuOnly: this.deviceLost,
            incrementSceneGeneration: true,
            pointBudget: budget,
          },
        );
      }
      const rootFirstFrameMs = performance.now() - tStart;
      if (options.awaitInitialRefinement) {
        const refined = await this.refineOctreeLodForCurrentView();
        signal.throwIfAborted();
        if (refined) return { ...refined, rootFirstFrameMs };
      } else if (manifest.nodes.length > roots.length) {
        this.scheduleOctreeLodRefinement(16);
      }
      return this.octreeStats(
        manifest,
        roots.length,
        unpackBackend,
        manifest.nodes.length - roots.length,
        0,
        rootFirstFrameMs,
      );
    } catch (error) {
      if (this.octreeLoad === controller) this.cancelOctreeLodSession();
      throw error;
    }
  }

  async refineOctreeLodForCurrentView(): Promise<OctreeLodStreamStats | null> {
    const session = this.octreeSession;
    if (!session || session.signal.aborted || this.disposed || this.isPointWriteBlocked()) {
      return null;
    }
    const initiatingVersion = this.getPointVersionToken();
    if (!initiatingVersion || initiatingVersion.sourceKind !== "octree") return null;
    if (session.refineTimer !== null) {
      window.clearTimeout(session.refineTimer);
      session.refineTimer = null;
    }
    session.refinement?.abort();
    session.refinement = null;
    const { manifest, options } = session;
    this.camera.updateMatrixWorld(true);
    const vpMat = new THREE.Matrix4().multiplyMatrices(
      this.camera.projectionMatrix,
      this.camera.matrixWorldInverse,
    );
    const vpElements = new Float32Array(vpMat.elements);
    const camPos: [number, number, number] = [
      this.camera.position.x,
      this.camera.position.y,
      this.camera.position.z,
    ];
    const viewportH = Math.max(240, this.container.clientHeight || this.surfaceHeight || 800);
    const projScaleY = this.camera.projectionMatrix.elements[5] || 1.732;
    const budget = this.getOctreeStreamPointBudget();

    const selection = selectOctreeLodNodes({
      manifest,
      viewProjMatrix: vpElements,
      cameraPosition: camPos,
      viewportHeightPx: viewportH,
      projScaleY,
      pointBudget: budget,
      triViewBox: this.triViewBox
        ? {
            center: this.triViewBox.center,
            size: this.triViewBox.size,
            margin: this.triViewVicinityMargin,
          }
        : null,
    });

    const nextSig = `${budget}:${selection.selectedNodes.map((n) => n.id).join(",")}`;
    const stats = (backend: OctreeLodStreamStats["unpackBackend"]) =>
      this.octreeStats(
        manifest,
        selection.selectedNodes.length,
        backend,
        selection.culledCount,
        selection.triViewLeafIds.size,
      );
    if (nextSig === session.activeNodeSignature && !options.frustumCullPoints) {
      return stats(session.unpackBackend);
    }

    const controller = new AbortController();
    session.refinement = controller;
    const { signal } = controller;
    const current = () =>
      !this.disposed &&
      !signal.aborted &&
      !this.isPointWriteBlocked() &&
      this.octreeSession === session &&
      isPointCloudVersionCurrent(this.getPointVersion(), initiatingVersion) &&
      (options.shouldCommit?.() ?? true);
    try {
      const result = await this.unpackOctreeNodes(
        manifest,
        selection.selectedNodes,
        options,
        signal,
        budget,
        vpElements,
        current,
      );
      if (!current()) return null;

      const activeNodeIds = new Set(selection.selectedNodes.map((node) => node.id));
      const packedMap = new Map<string, Uint8Array>();
      if (this.recoveryDescriptor?.kind === "octree") {
        for (const [id, bytes] of this.recoveryDescriptor.packedNodes) {
          if (activeNodeIds.has(id)) {
            packedMap.set(id, bytes);
          }
        }
      }
      for (const slice of result.slices) {
        if (activeNodeIds.has(slice.node.id)) {
          packedMap.set(slice.node.id, slice.packedBytes);
        }
      }

      const unpackBackend = result.mode === "gpu-direct" ? result.backend : result.unpacked.backend;
      session.activeNodeSignature = nextSig;
      session.unpackBackend = unpackBackend;
      if (result.mode === "gpu-direct") {
        this.commitDirectGpuOctreePoints(
          manifest,
          result.pointCount,
          result.sharedPositions,
          selection.selectedNodes,
          packedMap,
          this.points?.visible ?? options.visible ?? true,
          false,
          {
            incrementSceneGeneration: false,
            pointBudget: budget,
          },
        );
      } else {
        this.commitUnpackedOctreePoints(
          manifest,
          result.unpacked.positions,
          result.unpacked.colors,
          selection.selectedNodes,
          packedMap,
          this.points?.visible ?? options.visible ?? true,
          false,
          result.unpacked.positionsVec4,
          {
            forceCpuOnly: this.deviceLost,
            incrementSceneGeneration: false,
            pointBudget: budget,
          },
        );
      }
      const refined = stats(unpackBackend);
      options.onRefined?.(refined);
      return refined;
    } catch (error) {
      if (!current()) return null;
      throw error;
    } finally {
      if (session.refinement === controller) session.refinement = null;
    }
  }

  async fitCuboidLimitsAsync(
    psr: Psr,
    mode: CuboidFitMode,
    options?: CuboidFitComputeOptions,
  ): Promise<CuboidFitComputeResult | null> {
    if (this.disposed || this.isPointWriteBlocked() || this.renderedPointCount <= 0) return null;
    const initiatingVersion = this.getPointVersionToken();
    const generation = this.pointPositionsGeneration;
    const effectiveMinZ =
      options?.minWorldZ !== undefined
        ? options.minWorldZ
        : this.elevationFilter.hideGround
          ? this.groundZ + this.elevationFilter.groundOffset
          : null;
    const resolvedOptions: CuboidFitComputeOptions = {
      padding: options?.padding ?? 0.05,
      minWorldZ: effectiveMinZ,
    };
    const opController = new AbortController();
    this.activeComputeControllers.add(opController);
    const isCurrent = () =>
      !this.disposed &&
      !opController.signal.aborted &&
      !this.isPointWriteBlocked() &&
      this.pointPositionsGeneration === generation &&
      (initiatingVersion === null ||
        isPointCloudVersionCurrent(this.getPointVersion(), initiatingVersion));
    try {
      const session = await this.acquireComputeSession();
      if (!isCurrent()) return null;
      if (session && !this.deviceLost) {
        try {
          this.gpuCuboidCompute ??= new GpuCuboidFitCompute(getWorkbenchGpuRuntime(), session);
          const shared =
            this.sharedPointPositions &&
            !this.sharedPointPositions.isDisposed() &&
            !this.sharedPointPositions.isInvalidated() &&
            this.sharedPointPositions.session === session &&
            this.sharedPointPositions.getSnapshot()
              ? this.sharedPointPositions
              : null;
          const sharedBound = this.gpuCuboidCompute.bindSharedPositionBuffer(shared);
          const fitInputPositions = sharedBound ? EMPTY_FLOAT32_ARRAY : this.getPointPositions();
          if (fitInputPositions !== null) {
            const result = await this.gpuCuboidCompute.fitCuboidLimits(
              fitInputPositions,
              psr,
              mode,
              resolvedOptions,
              `gen:${generation}`,
              opController.signal,
            );
            if (!isCurrent()) return null;
            if (result.backend === "webgpu") {
              this.toolExplicitReadbackCount += 1;
            }
            this.syncPointCloudRuntimeBudget();
            return result;
          }
        } catch (error) {
          if (!isCurrent()) return null;
          if (!(await this.recoverComputeReadback(session, error))) throw error;
          if (!isCurrent()) return null;
        }
      }
      if (!isCurrent()) return null;
      const positions = this.getPointPositions();
      if (!positions) return null;
      return fitCuboidLimitsCpuFallback(positions, psr, mode, resolvedOptions);
    } finally {
      this.activeComputeControllers.delete(opController);
    }
  }

  private async recoverComputeReadback(session: WorkbenchGpuReadySession, error: unknown) {
    if (this.deviceLost) return false;
    const activeSession = await this.acquireComputeSession();
    if (activeSession !== session) return true;
    if (error instanceof DOMException && ["AbortError", "OperationError"].includes(error.name)) {
      this.disposeCompute();
      this.syncPointCloudRuntimeBudget();
      return true;
    }
    return false;
  }

  getPointMaskSourceGeneration(): number | null {
    if (this.disposed || this.isPointWriteBlocked()) return null;
    return this.pointCloudKind === "pcd" && this.renderedPointCount > 0
      ? this.pointPositionsGeneration
      : null;
  }

  async selectPointMaskInScreenDiscAsync(
    clientX: number,
    clientY: number,
    radiusPx: number,
    depthGate?: PointMaskDepthGate | null,
    signal?: AbortSignal,
  ): Promise<PointMaskSelection | null> {
    if (this.disposed || this.isPointWriteBlocked() || signal?.aborted) return null;
    const generation = this.getPointMaskSourceGeneration();
    if (generation === null) return null;
    const initiatingVersion = this.getPointVersionToken();
    if (initiatingVersion && initiatingVersion.sourceKind !== "pcd") return null;
    const positions = this.getPointPositions();
    const rect = this.container.getBoundingClientRect();
    if (!positions || !rect.width || !rect.height) return null;

    const safeRadius = Math.max(4, radiusPx);
    this.camera.updateMatrixWorld();
    const vp = new THREE.Matrix4().multiplyMatrices(
      this.camera.projectionMatrix,
      this.camera.matrixWorldInverse,
    );
    const query: Brush3dComputeQuery = {
      discCenterNdc: [
        ((clientX - rect.left) / rect.width) * 2 - 1,
        1 - ((clientY - rect.top) / rect.height) * 2,
      ],
      discRadiusNdc: [(safeRadius / rect.width) * 2, (safeRadius / rect.height) * 2],
      viewProjMatrix: new Float32Array(vp.elements),
      cameraPosition: [this.camera.position.x, this.camera.position.y, this.camera.position.z],
      pointIndexStride: this.pointIndexStride,
      filter: {
        hideGround: this.elevationFilter.hideGround,
        groundFloorZ: this.groundZ + this.elevationFilter.groundOffset,
        zSliceEnabled: this.elevationFilter.zSliceEnabled,
        zMin: this.elevationFilter.zMin,
        zMax: this.elevationFilter.zMax,
        aoiBox: this.aoiBox,
        depthGate: depthGate ?? null,
      },
    };

    const opController = new AbortController();
    this.activeComputeControllers.add(opController);
    if (signal) {
      if (signal.aborted) {
        opController.abort(signal.reason);
      } else {
        signal.addEventListener("abort", () => opController.abort(signal.reason), {
          once: true,
          signal: opController.signal,
        });
      }
    }

    const isCurrent = () =>
      !this.disposed &&
      !opController.signal.aborted &&
      !signal?.aborted &&
      !this.isPointWriteBlocked() &&
      this.getPointMaskSourceGeneration() === generation &&
      (initiatingVersion === null ||
        isPointCloudVersionCurrent(this.getPointVersion(), initiatingVersion));
    try {
      const session = await this.acquireComputeSession();
      if (!isCurrent()) return null;
      let pointIndices: number[] | undefined;
      if (session && !this.deviceLost) {
        try {
          this.gpuCuboidCompute ??= new GpuCuboidFitCompute(getWorkbenchGpuRuntime(), session);
          const shared =
            this.sharedPointPositions &&
            !this.sharedPointPositions.isDisposed() &&
            !this.sharedPointPositions.isInvalidated() &&
            this.sharedPointPositions.session === session &&
            this.sharedPointPositions.getSnapshot()
              ? this.sharedPointPositions
              : null;
          this.gpuCuboidCompute.bindSharedPositionBuffer(shared);
          const result = await this.gpuCuboidCompute.selectPointMaskInScreenDisc(
            positions,
            query,
            `gen:${generation}`,
            opController.signal,
          );
          if (!isCurrent()) return null;
          if (result.backend === "webgpu") {
            this.toolExplicitReadbackCount += 1;
          }
          pointIndices = result.pointIndices;
          this.syncPointCloudRuntimeBudget();
        } catch (error) {
          if (!isCurrent()) return null;
          if (!(await this.recoverComputeReadback(session, error))) throw error;
          if (!isCurrent()) return null;
        }
      }
      if (!isCurrent()) return null;
      pointIndices ??= selectPointMaskInScreenDiscCpu(positions, query).pointIndices;
      if (pointIndices.length === 0) return null;
      return {
        pointIndices,
        decimateStride: query.pointIndexStride,
        sourcePointCount: this.sourcePointCount,
      };
    } finally {
      this.activeComputeControllers.delete(opController);
    }
  }

  private frameView() {
    const c = this.viewCenter;
    const r = this.viewRadius;
    const f = this.forward;
    this.setProjectionMode("perspective");
    this.controls.target.copy(c);
    this.perspectiveCamera.up.set(0, 0, 1);
    this.perspectiveCamera.position.set(c.x - f.x * r * 2.2, c.y - f.y * r * 2.2, c.z + r * 1.2);
    this.perspectiveCamera.near = Math.max(r / 100, 0.1);
    this.perspectiveCamera.far = r * 50;
    this.perspectiveCamera.updateProjectionMatrix();
    this.setOrbitMouseMode("orbit");
    this.controls.update();
    this.invalidateMain("frame-view");
  }

  setViewForward(x: number, y: number) {
    if (Math.hypot(x, y) < 1e-3) return;
    this.forward.set(x, y, 0).normalize();
  }

  resetView() {
    this.frameView();
  }

  bevView() {
    const c = this.lockedOrbitTarget
      ? new THREE.Vector3(...this.lockedOrbitTarget)
      : this.viewCenter.clone();
    const r = this.viewRadius;
    const { clientWidth: w, clientHeight: h } = this.container;
    this.orthoHalfHeight = Math.max(r * 1.15, 2);
    this.orthoCamera.zoom = 1;
    this.setProjectionMode("ortho");
    this.controls.target.copy(c);
    this.orthoCamera.up.copy(this.forward);
    this.orthoCamera.position.set(c.x, c.y, c.z + r * 2.5);
    this.orthoCamera.near = 0.1;
    this.orthoCamera.far = Math.max(r * 50, 200);
    this.syncCameraProjectionAspect(w || 1, h || 1);
    this.setOrbitMouseMode("bev");
    this.controls.update();
    this.invalidateMain("bev-view");
  }

  toggleBevView() {
    if (this.orbitMode === "bev" && this.projectionMode === "ortho") {
      const target = this.controls.target.clone();
      const dist = perspectiveDistanceFromOrtho(
        this.orthoHalfHeight,
        this.orthoCamera.zoom,
        this.perspectiveCamera.fov,
      );
      const f = this.forward;
      this.setProjectionMode("perspective");
      this.controls.target.copy(target);
      this.perspectiveCamera.up.set(0, 0, 1);
      this.perspectiveCamera.position.set(
        target.x - f.x * dist * 0.82,
        target.y - f.y * dist * 0.82,
        target.z + dist * 0.58,
      );
      this.perspectiveCamera.near = Math.max(this.viewRadius / 100, 0.1);
      this.perspectiveCamera.far = Math.max(this.viewRadius * 50, dist * 10);
      this.perspectiveCamera.updateProjectionMatrix();
      this.setOrbitMouseMode("orbit");
      this.controls.update();
      this.invalidateMain("perspective-view");
      return;
    }
    this.bevView();
  }

  setStandardView(view: StandardAxisView) {
    const spec = getAxisViewSpec(view);
    const target = this.lockedOrbitTarget
      ? new THREE.Vector3(...this.lockedOrbitTarget)
      : this.controls.target.clone();
    const currentDist = Math.max(
      this.projectionMode === "ortho"
        ? perspectiveDistanceFromOrtho(
            this.orthoHalfHeight,
            this.orthoCamera.zoom,
            this.perspectiveCamera.fov,
          )
        : this.perspectiveCamera.position.distanceTo(target),
      2,
    );
    if (view === "+z") {
      this.orthoHalfHeight = orthoHalfHeightFromPerspective(
        currentDist,
        this.perspectiveCamera.fov,
      );
      this.orthoCamera.zoom = 1;
      this.setProjectionMode("ortho");
      this.controls.target.copy(target);
      this.orthoCamera.up.copy(this.forward);
      this.orthoCamera.position.set(
        target.x,
        target.y,
        target.z + Math.max(this.viewRadius * 2.5, currentDist),
      );
      this.orthoCamera.near = 0.1;
      this.orthoCamera.far = Math.max(this.viewRadius * 50, currentDist * 10);
      this.syncCameraProjectionAspect(
        this.container.clientWidth || 1,
        this.container.clientHeight || 1,
      );
      this.setOrbitMouseMode("bev");
      this.controls.update();
      this.invalidateMain("axis-view");
      return;
    }
    this.setProjectionMode("perspective");
    this.controls.target.copy(target);
    this.perspectiveCamera.up.set(spec.up[0], spec.up[1], spec.up[2]);
    this.perspectiveCamera.position.set(
      target.x + spec.direction[0] * currentDist,
      target.y + spec.direction[1] * currentDist,
      target.z + spec.direction[2] * currentDist,
    );
    this.perspectiveCamera.near = Math.max(this.viewRadius / 100, 0.1);
    this.perspectiveCamera.far = Math.max(this.viewRadius * 50, currentDist * 10);
    this.perspectiveCamera.updateProjectionMatrix();
    this.setOrbitMouseMode("orbit");
    this.controls.update();
    this.invalidateMain("axis-view");
  }

  hitTestAxisGizmo(clientX: number, clientY: number): StandardAxisView | null {
    if (!this.axisGizmoVisible) return null;
    const mainRect = this.container.getBoundingClientRect();
    if (!mainRect.width || !mainRect.height) return null;
    const offset = new THREE.Vector3().copy(this.camera.position).sub(this.controls.target);
    if (offset.lengthSq() < 1e-6) offset.set(2, -3, 2);
    this.axisCamera.position.copy(offset.normalize().multiplyScalar(AXIS_GIZMO_CAMERA_DISTANCE));
    this.axisCamera.up.copy(this.camera.up);
    this.axisCamera.lookAt(0, 0, 0);
    this.axisCamera.updateProjectionMatrix();
    const gizmoRect = computeAxisGizmoRect(mainRect);
    const hitRadiusPx = Math.max(11, Math.round(gizmoRect.width * 0.18));
    return pickAxisGizmoView(clientX, clientY, gizmoRect, this.axisCamera, hitRadiusPx);
  }

  setLockedOrbitTarget(center: [number, number, number] | null) {
    if (!center) {
      this.lockedOrbitTarget = null;
      this.controls.enablePan = true;
      return;
    }
    const prevTarget = this.controls.target.clone();
    this.lockedOrbitTarget = [center[0], center[1], center[2]];
    const dx = center[0] - prevTarget.x;
    const dy = center[1] - prevTarget.y;
    const dz = center[2] - prevTarget.z;
    this.controls.target.set(center[0], center[1], center[2]);
    this.camera.position.x += dx;
    this.camera.position.y += dy;
    this.camera.position.z += dz;
    this.controls.enablePan = false;
    this.controls.update();
    this.invalidateMain("lock-orbit-target");
  }

  setOrbitPivot(center: [number, number, number]) {
    const prevTarget = this.controls.target.clone();
    const dx = center[0] - prevTarget.x;
    const dy = center[1] - prevTarget.y;
    const dz = center[2] - prevTarget.z;
    this.controls.target.set(center[0], center[1], center[2]);
    this.camera.position.x += dx;
    this.camera.position.y += dy;
    this.camera.position.z += dz;
    this.controls.update();
    this.invalidateMain("orbit-pivot");
  }

  translateCameraAndTarget(dx: number, dy: number, dz: number) {
    if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6 && Math.abs(dz) < 1e-6) return;
    this.controls.target.x += dx;
    this.controls.target.y += dy;
    this.controls.target.z += dz;
    this.camera.position.x += dx;
    this.camera.position.y += dy;
    this.camera.position.z += dz;
    if (this.lockedOrbitTarget) {
      this.lockedOrbitTarget = [
        this.controls.target.x,
        this.controls.target.y,
        this.controls.target.z,
      ];
    }
    this.controls.update();
    this.invalidateMain("camera-translate");
  }

  flyStep(keys: FlyKeyState, dtSeconds: number): boolean {
    const speed = THREE.MathUtils.clamp(this.viewRadius * 0.45, 5, 28);
    let forwardVec: [number, number, number];
    let rightVec: [number, number, number];
    const upVec: [number, number, number] = [0, 0, 1];
    if (this.projectionMode === "ortho") {
      const f = this.orthoCamera.up.clone().normalize();
      const r = new THREE.Vector3().crossVectors(f, new THREE.Vector3(0, 0, 1)).normalize();
      forwardVec = [f.x, f.y, 0];
      rightVec = [r.x, r.y, 0];
    } else {
      const look = new THREE.Vector3();
      this.perspectiveCamera.getWorldDirection(look);
      look.z = 0;
      if (look.lengthSq() < 1e-6) look.copy(this.forward);
      look.normalize();
      const right = new THREE.Vector3().crossVectors(look, new THREE.Vector3(0, 0, 1)).normalize();
      forwardVec = [look.x, look.y, 0];
      rightVec = [right.x, right.y, 0];
    }
    const [dx, dy, dz] = computeFlyDisplacement(
      keys,
      forwardVec,
      rightVec,
      upVec,
      dtSeconds,
      speed,
    );
    if (dx === 0 && dy === 0 && dz === 0) return false;
    this.translateCameraAndTarget(dx, dy, dz);
    return true;
  }

  getVisibleBoxIds(): Set<string> {
    const visible = new Set<string>();
    this.camera.updateMatrixWorld(true);
    const frustum = new THREE.Frustum().setFromProjectionMatrix(
      new THREE.Matrix4().multiplyMatrices(
        this.camera.projectionMatrix,
        this.camera.matrixWorldInverse,
      ),
    );
    const euler = new THREE.Euler();
    for (const [id, group] of this.boxGroups) {
      euler.setFromQuaternion(group.quaternion, "XYZ");
      if (
        isBoxInCameraFrustum(
          [group.position.x, group.position.y, group.position.z],
          [Math.abs(group.scale.x), Math.abs(group.scale.y), Math.abs(group.scale.z)],
          [euler.x, euler.y, euler.z],
          frustum,
        )
      ) {
        visible.add(id);
      }
    }
    return visible;
  }

  private setOrbitMouseMode(mode: "orbit" | "bev") {
    this.orbitMode = mode;
    if (mode === "bev") {
      this.controls.mouseButtons = {
        LEFT: THREE.MOUSE.PAN,
        MIDDLE: THREE.MOUSE.DOLLY,
        RIGHT: THREE.MOUSE.PAN,
      };
      this.controls.enableRotate = false;
      this.controls.enablePan = this.lockedOrbitTarget === null;
      this.controls.screenSpacePanning = true;
      return;
    }
    this.controls.enableRotate = true;
    this.controls.enablePan = this.lockedOrbitTarget === null;
    this.controls.mouseButtons = {
      LEFT: THREE.MOUSE.ROTATE,
      MIDDLE: THREE.MOUSE.ROTATE,
      RIGHT: THREE.MOUSE.PAN,
    };
    this.controls.screenSpacePanning = true;
  }

  private collectPointsInScreenRect(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    depthGate?: PointMaskDepthGate | null,
  ): { positions: Float32Array; indices: number[] } | null {
    const rect = this.container.getBoundingClientRect();
    const toNdcX = (cx: number) => ((cx - rect.left) / rect.width) * 2 - 1;
    const toNdcY = (cy: number) => -((cy - rect.top) / rect.height) * 2 + 1;
    const nx0 = Math.min(toNdcX(x0), toNdcX(x1));
    const nx1 = Math.max(toNdcX(x0), toNdcX(x1));
    const ny0 = Math.min(toNdcY(y0), toNdcY(y1));
    const ny1 = Math.max(toNdcY(y0), toNdcY(y1));
    return this.collectProjectedPoints(nx0, nx1, ny0, ny1, null, depthGate);
  }

  private collectPointsInScreenPolygon(
    polygon: readonly ScreenPoint[],
    depthGate?: PointMaskDepthGate | null,
  ): { positions: Float32Array; indices: number[] } | null {
    const positions = this.getPointPositions();
    if (!positions) return null;
    if (polygon.length < 3) return null;
    const rect = this.container.getBoundingClientRect();
    const toNdcX = (cx: number) => ((cx - rect.left) / rect.width) * 2 - 1;
    const toNdcY = (cy: number) => -((cy - rect.top) / rect.height) * 2 + 1;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    const ndcPolygon = polygon.map((p) => {
      const x = toNdcX(p.x);
      const y = toNdcY(p.y);
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      return { x, y };
    });
    return this.collectProjectedPoints(
      minX,
      maxX,
      minY,
      maxY,
      (ndcX, ndcY) => isPointInPolygon({ x: ndcX, y: ndcY }, ndcPolygon),
      depthGate,
    );
  }

  private isPointSelectable(x: number, y: number, z: number): boolean {
    const filter = this.elevationFilter;
    if (filter?.hideGround && z < this.groundZ + filter.groundOffset) {
      return false;
    }
    if (filter?.zSliceEnabled) {
      const lo = Math.min(filter.zMin, filter.zMax);
      const hi = Math.max(filter.zMin, filter.zMax);
      if (z < lo || z > hi) return false;
    }
    if (!isPointInsideAoi(x, y, z, this.aoiBox ?? null)) {
      return false;
    }
    return true;
  }

  private collectProjectedPoints(
    minNdcX: number,
    maxNdcX: number,
    minNdcY: number,
    maxNdcY: number,
    containsNdc: ((ndcX: number, ndcY: number) => boolean) | null,
    depthGate?: PointMaskDepthGate | null,
  ): { positions: Float32Array; indices: number[] } | null {
    const positions = this.getPointPositions();
    if (!positions) return null;
    this.camera.updateMatrixWorld();
    const vp = new THREE.Matrix4().multiplyMatrices(
      this.camera.projectionMatrix,
      this.camera.matrixWorldInverse,
    );
    const e = vp.elements;
    const m00 = e[0],
      m01 = e[4],
      m02 = e[8],
      m03 = e[12];
    const m10 = e[1],
      m11 = e[5],
      m12 = e[9],
      m13 = e[13];
    const m30 = e[3],
      m31 = e[7],
      m32 = e[11],
      m33 = e[15];
    const gateActive = Boolean(depthGate?.enabled);
    const gateMin = gateActive ? Math.min(depthGate!.minDepthM, depthGate!.maxDepthM) : 0;
    const gateMax = gateActive ? Math.max(depthGate!.minDepthM, depthGate!.maxDepthM) : Infinity;
    const camX = this.camera.position.x;
    const camY = this.camera.position.y;
    const camZ = this.camera.position.z;
    const out: number[] = [];
    const indices: number[] = [];
    const n = Math.floor(positions.length / 3);
    for (let i = 0; i < n; i += 1) {
      const i3 = i * 3;
      const px = positions[i3];
      const py = positions[i3 + 1];
      const pz = positions[i3 + 2];
      if (!this.isPointSelectable(px, py, pz)) continue;
      if (gateActive) {
        const dist = Math.hypot(px - camX, py - camY, pz - camZ);
        if (dist < gateMin || dist > gateMax) continue;
      }
      const w = m30 * px + m31 * py + m32 * pz + m33;
      if (w <= 0) continue;
      const invW = 1 / w;
      const ndcX = (m00 * px + m01 * py + m02 * pz + m03) * invW;
      if (ndcX < minNdcX || ndcX > maxNdcX) continue;
      const ndcY = (m10 * px + m11 * py + m12 * pz + m13) * invW;
      if (ndcY < minNdcY || ndcY > maxNdcY) continue;
      if (!containsNdc || containsNdc(ndcX, ndcY)) {
        out.push(px, py, pz);
        const version = this.getPointVersion?.() ?? null;
        const pcdIndex = version
          ? resolvePcdFilePointIndex(version, i)
          : this.pointCloudKind === "pcd"
            ? i * this.pointIndexStride
            : null;
        if (pcdIndex !== null) indices.push(pcdIndex);
      }
    }
    return out.length > 0 ? { positions: new Float32Array(out), indices } : null;
  }

  selectPointsInScreenRect(x0: number, y0: number, x1: number, y1: number): Float32Array | null {
    return this.collectPointsInScreenRect(x0, y0, x1, y1)?.positions ?? null;
  }

  selectPointMaskInScreenRect(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    depthGate?: PointMaskDepthGate | null,
  ): PointMaskSelection | null {
    if (this.getPointMaskSourceGeneration() === null) return null;
    const selected = this.collectPointsInScreenRect(x0, y0, x1, y1, depthGate);
    if (!selected) return null;
    return {
      pointIndices: selected.indices,
      decimateStride: this.pointIndexStride,
      sourcePointCount: this.sourcePointCount,
    };
  }

  selectPointMaskInScreenPolygon(
    polygon: readonly ScreenPoint[],
    depthGate?: PointMaskDepthGate | null,
  ): PointMaskSelection | null {
    if (this.getPointMaskSourceGeneration() === null) return null;
    const selected = this.collectPointsInScreenPolygon(polygon, depthGate);
    if (!selected) return null;
    return {
      pointIndices: selected.indices,
      decimateStride: this.pointIndexStride,
      sourcePointCount: this.sourcePointCount,
    };
  }

  regionGrowPointMaskAt(
    clientX: number,
    clientY: number,
    options: { radiusM?: number; excludeGround?: boolean } = {},
  ): PointMaskSelection | null {
    if (this.disposed || this.isPointWriteBlocked()) return null;
    const positions = this.getPointPositions();
    if (!positions) return null;
    if (this.getPointMaskSourceGeneration() === null) return null;
    const hit = this.pickPoint(clientX, clientY);
    if (hit?.pointIndex == null) return null;
    const renderedIdx = Math.floor(hit.pointIndex / this.pointIndexStride);
    const minZ =
      options.excludeGround !== false
        ? this.groundZ + Math.max(0.15, this.elevationFilter.groundOffset)
        : null;
    const indices = euclideanRegionGrow(positions, renderedIdx, this.getSpatialGrid(), {
      radiusM: options.radiusM ?? 0.45,
      minZ,
      pointIndexStride: this.pointIndexStride,
      isPointAllowed: (x, y, z) => this.isPointSelectable(x, y, z),
    });
    if (indices.length === 0) return null;
    return {
      pointIndices: indices,
      decimateStride: this.pointIndexStride,
      sourcePointCount: this.sourcePointCount,
    };
  }

  setBoxSelecting(active: boolean) {
    this.controls.enabled = !active;
  }

  getPointsGeometry(): THREE.BufferGeometry | null {
    return this.pointGeometry;
  }

  setTriViewLayout(layout: TriViewClientLayout | null): void {
    if (!this.triViewPass.setLayout(layout)) return;
    this.triViewLayout = layout;
    this.syncTriViewCanvasLayer();
    this.invalidateAll("tri-layout");
  }

  setTriViewElevated(elevated: boolean): void {
    if (this.disposed) return;
    if (elevated === this.triViewElevated) return;
    this.triViewElevated = elevated;
    this.syncTriViewCanvasLayer();
    this.invalidateAll("tri-layer");
  }

  private syncTriViewCanvasLayer(): void {
    const canvas = this.renderer.domElement;
    if (this.renderSurface !== this.container || !this.triViewElevated || !this.triViewLayout) {
      canvas.style.removeProperty("z-index");
      canvas.style.removeProperty("clip-path");
      return;
    }
    const rect = canvas.getBoundingClientRect();
    const clipPath = clientRectToCanvasClipPath(this.triViewLayout.panel, {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
    });
    if (!clipPath) {
      canvas.style.removeProperty("z-index");
      canvas.style.removeProperty("clip-path");
      return;
    }
    canvas.style.zIndex = "var(--sc-z-local-overlay)";
    canvas.style.clipPath = clipPath;
  }

  setTriViewBox(box: Psr | null): void {
    if (!this.triViewPass.setBox(box)) return;
    this.triViewBox = box;
    this.syncTriViewGeometry();
    this.prewarmTriView();
    this.invalidateTri();
    if (this.octreeSession) {
      this.scheduleOctreeLodRefinement(24);
    }
  }

  setTriViewOverviewBox(box: Psr | null): void {
    this.triViewOverviewBox = box;
    if (this.triViewPass.setOverviewBox(box) && !this.triViewBox) {
      this.invalidateTri();
    }
  }

  getTriViewOverviewBox(): Psr | null {
    return this.triViewOverviewBox;
  }

  setTriViewVicinityMargin(margin: number): void {
    const next = clampVicinityMargin(margin);
    if (next === this.triViewVicinityMargin) return;
    this.triViewVicinityMargin = next;
    this.triViewPass.setVicinityMargin(next);
    this.syncTriViewGeometry();
    this.invalidateTri("tri-vicinity");
  }

  setMainVicinityClip(box: Psr | null, margin: number): void {
    const clamped = clampVicinityMargin(margin);
    const prev = this.mainVicinityClip;
    if (!box && !prev) return;
    if (
      box &&
      prev &&
      prev.margin === clamped &&
      prev.box.center.every((v, i) => v === box.center[i]) &&
      prev.box.size.every((v, i) => v === box.size[i]) &&
      prev.box.rotation.every((v, i) => v === box.rotation[i])
    ) {
      return;
    }
    this.mainVicinityClip = box ? { box, margin: clamped } : null;
    this.applyMainClippingPlanes();
    this.invalidateMain("main-vicinity");
  }

  setElevationFilter(filter: PointCloudElevationFilter): void {
    const prev = this.elevationFilter;
    if (
      prev.hideGround === filter.hideGround &&
      prev.groundOffset === filter.groundOffset &&
      prev.zSliceEnabled === filter.zSliceEnabled &&
      prev.zMin === filter.zMin &&
      prev.zMax === filter.zMax
    ) {
      return;
    }
    this.elevationFilter = { ...filter };
    this.applyMainClippingPlanes();
    this.invalidateMain("elevation-filter");
  }

  setAoiBox(aoi: AoiBoxState | null): void {
    this.aoiBox = aoi ? { ...aoi, center: [...aoi.center], size: [...aoi.size] } : null;
    if (aoi && aoi.active && aoi.keepOutline) {
      this.aoiOutline.visible = true;
      this.aoiOutline.position.set(aoi.center[0], aoi.center[1], aoi.center[2]);
      this.aoiOutline.scale.set(aoi.size[0], aoi.size[1], aoi.size[2]);
    } else {
      this.aoiOutline.visible = false;
    }
    this.applyMainClippingPlanes();
    this.invalidateMain("aoi-box");
  }

  setBaseColorMode(mode: Exclude<PointCloudColorMode, "camera_rgb">): boolean {
    this.activeBaseColorMode = mode;
    if (this.recoveryDescriptor?.kind === "octree") {
      this.recoveryDescriptor = {
        ...this.recoveryDescriptor,
        preferNativeRgb:
          mode === "native_rgb" && this.recoveryDescriptor.manifest.attributes.includes("rgb"),
      };
    }
    const geom = this.pointGeometry;
    const positions = this.getPointPositions();
    if (!geom || !positions || !this.heightColors) return false;
    const nextColors =
      computePointCloudModeColors(mode, {
        positions,
        heightColors: this.heightColors,
        intensities: this.intensities,
        nativeRgb: this.nativeRgb,
      }) ?? this.heightColors;
    this.baseColors = nextColors;
    if (this.usingCustomColors) return true;
    this.webGpuPointLayer?.updateColors(nextColors);
    this.syncTriViewGeometry();
    this.invalidateMain("color-mode");
    this.invalidateTri("color-mode");
    return true;
  }

  setShowHeadingIndicator(visible: boolean): void {
    if (visible === this.showHeadingIndicator) return;
    this.showHeadingIndicator = visible;
    for (const group of this.boxGroups.values()) {
      const heading = group.children[2];
      if (heading) heading.visible = visible;
    }
    this.invalidateMain("heading-indicator");
  }

  setShowEdgeDimensions(visible: boolean): void {
    if (visible === this.showEdgeDimensions) return;
    this.showEdgeDimensions = visible;
    this.syncDimensionLabels(this.lastSelectedBox);
    this.invalidateMain("edge-dimensions");
  }

  private applyMainClippingPlanes(): void {
    const planes: THREE.Plane[] = [];
    const clip = this.mainVicinityClip;
    if (clip) {
      planes.push(
        ...boxLocalClipPlanes(clip.box.center, clip.box.size, clip.box.rotation, clip.margin),
      );
    }
    if (this.elevationFilter.hideGround) {
      const floorZ = this.groundZ + this.elevationFilter.groundOffset;
      planes.push(new THREE.Plane(new THREE.Vector3(0, 0, 1), -floorZ));
    }
    if (this.elevationFilter.zSliceEnabled) {
      const lo = Math.min(this.elevationFilter.zMin, this.elevationFilter.zMax);
      const hi = Math.max(this.elevationFilter.zMin, this.elevationFilter.zMax);
      planes.push(new THREE.Plane(new THREE.Vector3(0, 0, 1), -lo));
      planes.push(new THREE.Plane(new THREE.Vector3(0, 0, -1), hi));
    }
    if (this.aoiBox) {
      planes.push(...aoiBoxClipPlanes(this.aoiBox));
    }
    this.webGpuPointLayer?.setClippingPlanes(planes);
  }

  private getSpatialGrid(): SpatialPointGrid | null {
    if (this.spatialGrid) return this.spatialGrid;
    const geom = this.pointGeometry;
    if (!geom || this.renderedPointCount === 0) return null;
    if (!this.ensureCpuPointDataMaterialized()) return null;
    const posAttr = geom.getAttribute("position") as THREE.BufferAttribute | undefined;
    if (!posAttr) return null;
    this.spatialGrid = new SpatialPointGrid(posAttr.array as Float32Array, this.renderedPointCount);
    return this.spatialGrid;
  }

  private syncTriViewGeometry(): void {
    const geom = this.pointGeometry;
    if (!geom) {
      this.triViewGeometryStale = false;
      this.triViewPass.setGeometry(null);
      return;
    }
    if (this.renderedPointCount > 0 && !this.triViewActive && !this.triViewBox) {
      if (!this.isCpuPointDataMaterialized()) {
        this.triViewGeometryStale = true;
        return;
      }
    }
    if (this.renderedPointCount > 0 && !this.ensureCpuPointDataMaterialized()) {
      this.triViewGeometryStale = true;
      return;
    }
    this.triViewGeometryStale = false;
    if (this.renderedPointCount <= TRIVIEW_CULL_THRESHOLD) {
      this.triViewPass.setGeometry(geom);
      return;
    }
    const posAttr = geom.getAttribute("position") as THREE.BufferAttribute | undefined;
    const colAttr = geom.getAttribute("color") as THREE.BufferAttribute | undefined;
    if (!posAttr || !colAttr) {
      this.triViewPass.setGeometry(geom);
      return;
    }
    const box = this.triViewBox;
    if (!box) {
      this.uploadTriViewOverviewPoints(
        posAttr.array as Float32Array,
        colAttr.array as Float32Array,
        this.renderedPointCount,
      );
      return;
    }
    const grid = this.getSpatialGrid();
    if (!grid) {
      this.triViewPass.setGeometry(geom);
      return;
    }
    const halfDiag =
      Math.hypot(box.size[0], box.size[1], box.size[2]) * 0.5 + this.triViewVicinityMargin + 0.5;
    const extracted = grid.extractAabbPoints(
      box.center[0] - halfDiag,
      box.center[0] + halfDiag,
      box.center[1] - halfDiag,
      box.center[1] + halfDiag,
      box.center[2] - halfDiag,
      box.center[2] + halfDiag,
      posAttr.array as Float32Array,
      colAttr.array as Float32Array,
      Math.floor(this.renderedPointCount * 0.25),
    );
    if (!extracted) {
      this.triViewPass.setGeometry(geom);
      return;
    }
    this.uploadTriViewLocalPoints(extracted.positions, extracted.colors, extracted.count);
  }

  private ensureTriViewLocalGeometry(count: number): {
    positions: THREE.BufferAttribute;
    colors: THREE.BufferAttribute;
    fresh: boolean;
  } {
    const needed = Math.max(1024, count);
    if (!this.triViewLocalGeometry || needed > this.triViewLocalCapacity) {
      if (this.triViewLocalGeometry) {
        const staleTriGeom = this.triViewLocalGeometry;
        this.disposeAfterPrewarm(() => staleTriGeom.dispose());
      }
      const cap = Math.max(16_384, Math.ceil((needed * 1.5) / 4096) * 4096);
      const localGeom = new THREE.BufferGeometry();
      const positions = new THREE.BufferAttribute(new Float32Array(cap * 3), 3);
      const colors = new THREE.BufferAttribute(new Float32Array(cap * 3), 3);
      positions.setUsage(THREE.DynamicDrawUsage);
      colors.setUsage(THREE.DynamicDrawUsage);
      localGeom.setAttribute("position", positions);
      localGeom.setAttribute("color", colors);
      this.triViewLocalGeometry = localGeom;
      this.triViewLocalCapacity = cap;
      return { positions, colors, fresh: true };
    }
    return {
      positions: this.triViewLocalGeometry.getAttribute("position") as THREE.BufferAttribute,
      colors: this.triViewLocalGeometry.getAttribute("color") as THREE.BufferAttribute,
      fresh: false,
    };
  }

  private commitTriViewLocalGeometry(
    pAttr: THREE.BufferAttribute,
    cAttr: THREE.BufferAttribute,
    count: number,
    fresh: boolean,
  ): void {
    const localGeom = this.triViewLocalGeometry;
    if (!localGeom) return;
    if (!fresh && count > 0) {
      pAttr.clearUpdateRanges();
      pAttr.addUpdateRange(0, count * 3);
      pAttr.needsUpdate = true;
      cAttr.clearUpdateRanges();
      cAttr.addUpdateRange(0, count * 3);
      cAttr.needsUpdate = true;
    }
    localGeom.setDrawRange(0, count);
    this.triViewPass.setGeometry(localGeom);
  }

  private uploadTriViewLocalPoints(
    positions: Float32Array,
    colors: Float32Array,
    count: number,
  ): void {
    const { positions: pAttr, colors: cAttr, fresh } = this.ensureTriViewLocalGeometry(count);
    if (count > 0) {
      (pAttr.array as Float32Array).set(positions);
      (cAttr.array as Float32Array).set(colors);
    }
    this.commitTriViewLocalGeometry(pAttr, cAttr, count, fresh);
  }

  private uploadTriViewOverviewPoints(
    positions: Float32Array,
    colors: Float32Array,
    renderedCount: number,
  ): void {
    const count = Math.min(renderedCount, TRIVIEW_OVERVIEW_MAX_POINTS);
    const { positions: pAttr, colors: cAttr, fresh } = this.ensureTriViewLocalGeometry(count);
    const dstPos = pAttr.array as Float32Array;
    const dstCol = cAttr.array as Float32Array;
    const step = renderedCount / count;
    for (let index = 0; index < count; index += 1) {
      const src = Math.min(renderedCount - 1, Math.floor(index * step)) * 3;
      const dst = index * 3;
      dstPos[dst] = positions[src];
      dstPos[dst + 1] = positions[src + 1];
      dstPos[dst + 2] = positions[src + 2];
      dstCol[dst] = colors[src];
      dstCol[dst + 1] = colors[src + 1];
      dstCol[dst + 2] = colors[src + 2];
    }
    this.commitTriViewLocalGeometry(pAttr, cAttr, count, fresh);
  }

  setPointBudgetConfig(config: Partial<PointBudgetConfig>): void {
    const changed = this.pointBudgetController.setConfig(config);
    if (changed) {
      this.applyPointBudgetDrawCount();
      this.invalidateMain("point-budget-config");
      if (this.octreeSession) {
        this.scheduleOctreeLodRefinement(24);
      }
    }
  }

  getPointBudgetSnapshot(): PointBudgetSnapshot {
    return this.pointBudgetController.getSnapshot();
  }

  private applyPointBudgetDrawCount(): void {
    const geom = this.pointGeometry;
    if (!geom || this.renderedPointCount <= 0) return;
    const targetCount = this.pointBudgetController.getActiveDrawCount();
    this.webGpuPointLayer?.setPointCount(targetCount);
  }

  private setOrbitInteracting(active: boolean): void {
    if (this.lodRestoreTimer !== null) {
      window.clearTimeout(this.lodRestoreTimer);
      this.lodRestoreTimer = null;
    }
    if (this.orbitInteracting === active) return;
    this.orbitInteracting = active;
    if (this.pointBudgetController.setInteracting(active)) {
      this.applyPointBudgetDrawCount();
      this.invalidateMain(active ? "orbit-lod-on" : "orbit-lod-off");
    }
    if (!active && this.octreeSession) {
      this.scheduleOctreeLodRefinement(40);
    }
  }

  private scheduleLodRestore(): void {
    if (!this.orbitInteracting) return;
    if (this.lodRestoreTimer !== null) window.clearTimeout(this.lodRestoreTimer);
    this.lodRestoreTimer = window.setTimeout(() => {
      this.lodRestoreTimer = null;
      this.setOrbitInteracting(false);
    }, 120);
  }

  private disposeAfterPrewarm(
    fn: () => void,
    inflight: Promise<void> | null = this.triViewPass.getInflightPrewarm(),
  ): void {
    if (inflight) {
      void inflight.finally(fn);
    } else {
      fn();
    }
  }

  private prewarmTriView(): void {
    const completion = this.triViewPass.prewarm(this.renderer);
    if (!completion) return;
    void completion.then(() => {
      if (!this.disposed) this.invalidateTri();
    });
  }

  setTriViewCameraRef(cameraRef: Psr | null): void {
    if (this.triViewPass.setCameraRef(cameraRef)) this.invalidateTri();
  }

  setTriViewZoomByView(zoomByView: Record<TriView, number>): void {
    if (this.triViewPass.setZoomByView(zoomByView)) this.invalidateTri();
  }

  setTriViewActive(active: boolean): void {
    this.triViewActive = active;
    if (active && this.triViewGeometryStale) {
      this.syncTriViewGeometry();
      this.prewarmTriView();
    }
    if (!this.triViewPass.setActive(active)) return;
    this.invalidateAll("tri-active");
  }

  setPointSize(size: number) {
    if (size === this.pointSize) return;
    this.pointSize = size;
    this.triViewPass.setPointSize(size);
    this.webGpuPointLayer?.setPointSize(size);
    if (this.pointRaycastObject) {
      (this.pointRaycastObject.material as THREE.PointsMaterial).size = size;
    }
    for (const neighbor of this.neighborPoints) {
      neighbor.webGpuLayer.setPointSize(size * 0.8);
    }
    this.invalidateMain();
    this.invalidateTri();
  }

  setGridVisible(visible: boolean) {
    if (visible === this.grid.visible) return;
    this.grid.visible = visible;
    this.invalidateMain();
  }

  setQualityGroundPlane(z: number | null): void {
    const visible = z != null && Number.isFinite(z);
    this.qualityGroundGrid.visible = visible;
    if (visible) this.qualityGroundGrid.position.z = z!;
    this.invalidateMain("quality-ground-plane");
  }

  setMeasurementPaths(paths: readonly SceneMeasurementPath[]): void {
    this.clearMeasurementLayer();
    for (const path of paths) {
      if (path.positions.length === 0) continue;
      const color = path.active ? 0xf59e0b : 0x38bdf8;
      const points = path.positions.map((position) => new THREE.Vector3(...position));

      const markerGeometry = new THREE.BufferGeometry().setFromPoints(points);
      const markerMaterial = new THREE.PointsMaterial({
        color,
        depthTest: false,
        depthWrite: false,
        size: path.active ? 0.2 : 0.16,
        sizeAttenuation: true,
      });
      const markers = new THREE.Points(markerGeometry, markerMaterial);
      markers.name = `measurement-markers:${path.id}`;
      markers.renderOrder = 40;
      this.measurementLayer.add(markers);

      if (points.length < 2) continue;
      const lineGeometry = new THREE.BufferGeometry().setFromPoints(points);
      const lineMaterial = new THREE.LineBasicMaterial({
        color,
        depthTest: false,
        depthWrite: false,
        transparent: true,
        opacity: path.active ? 1 : 0.9,
      });
      const line = new THREE.Line(lineGeometry, lineMaterial);
      line.name = `measurement-line:${path.id}`;
      line.renderOrder = 39;
      this.measurementLayer.add(line);
    }
    this.invalidateMain("measurement-paths");
  }

  private clearMeasurementLayer(): void {
    for (const child of [...this.measurementLayer.children]) {
      this.measurementLayer.remove(child);
      const renderable = child as THREE.Object3D & {
        geometry?: THREE.BufferGeometry;
        material?: THREE.Material | THREE.Material[];
      };
      renderable.geometry?.dispose();
      const materials = Array.isArray(renderable.material)
        ? renderable.material
        : renderable.material
          ? [renderable.material]
          : [];
      materials.forEach((material) => material.dispose());
    }
  }

  setAxisGizmoVisible(visible: boolean) {
    if (visible === this.axisGizmoVisible) return;
    this.axisGizmoVisible = visible;
    this.axisGroup.visible = visible;
    this.invalidateMain();
  }

  setCameraDamping(dampingFactor: number) {
    this.configuredCameraDamping = dampingFactor;
    this.controls.dampingFactor = dampingFactor;
  }

  setViewChangeHandler(handler: ((view: PointCloudViewState) => void) | null) {
    this.onViewChange = handler;
  }

  getViewState(): PointCloudViewState {
    return {
      position: this.camera.position.toArray() as [number, number, number],
      target: this.controls.target.toArray() as [number, number, number],
      up: this.camera.up.toArray() as [number, number, number],
      mode: this.orbitMode,
      ...(this.projectionMode === "ortho"
        ? { orthoHalfHeight: this.orthoHalfHeight, orthoZoom: this.orthoCamera.zoom }
        : {}),
    };
  }

  applyViewState(view: PointCloudViewState | null | undefined): boolean {
    if (!view || (view.mode !== "orbit" && view.mode !== "bev")) return false;
    const values = [...view.position, ...view.target, ...view.up];
    if (values.length !== 9 || values.some((v) => !Number.isFinite(v))) return false;
    const viewChangeHandler = this.onViewChange;
    const dampingEnabled = this.controls.enableDamping;
    this.onViewChange = null;
    this.controls.enableDamping = false;
    this.controls.update();
    if (view.mode === "bev") {
      const dist = Math.hypot(
        view.position[0] - view.target[0],
        view.position[1] - view.target[1],
        view.position[2] - view.target[2],
      );
      this.orthoHalfHeight =
        typeof view.orthoHalfHeight === "number" &&
        Number.isFinite(view.orthoHalfHeight) &&
        view.orthoHalfHeight > 0
          ? view.orthoHalfHeight
          : orthoHalfHeightFromPerspective(dist || this.viewRadius * 2, this.perspectiveCamera.fov);
      this.orthoCamera.zoom =
        typeof view.orthoZoom === "number" && Number.isFinite(view.orthoZoom) && view.orthoZoom > 0
          ? view.orthoZoom
          : 1;
      this.setProjectionMode("ortho");
    } else {
      this.setProjectionMode("perspective");
    }
    this.camera.position.fromArray(view.position);
    this.controls.target.fromArray(view.target);
    this.camera.up.fromArray(view.up);
    this.setOrbitMouseMode(view.mode);
    this.syncCameraProjectionAspect(
      this.container.clientWidth || 1,
      this.container.clientHeight || 1,
    );
    this.camera.updateProjectionMatrix();
    this.controls.update();
    this.camera.updateMatrixWorld(true);
    this.controls.enableDamping = dampingEnabled;
    this.controls.dampingFactor = this.configuredCameraDamping;
    this.lastControlsUpdateMs = null;
    this.onViewChange = viewChangeHandler;
    this.onViewChange?.(this.getViewState());
    this.invalidateMain("apply-view-state");
    return true;
  }

  getPointPositions(): Float32Array | null {
    if (this.disposed || this.isPointWriteBlocked()) return null;
    if (!this.ensureCpuPointDataMaterialized()) return null;
    const attr = this.pointGeometry?.getAttribute("position") as THREE.BufferAttribute | undefined;
    if (!attr || this.renderedPointCount === 0) return null;
    const positions = attr.array as Float32Array;
    return positions.subarray(0, this.renderedPointCount * 3);
  }

  getBaseColors(): Float32Array | null {
    if (!this.baseColors && this.renderedPointCount > 0) {
      this.ensureCpuPointDataMaterialized();
    }
    return this.baseColors;
  }

  clearPointCloud() {
    this.activeLoadSeq += 1;
    this.cancelActiveRecovery();
    this.abortActiveComputeOps();
    this.cancelOctreeLodSession();
    this.pointCloudKind = null;
    this.qualityGroundGrid.visible = false;
    this.sharedPointPositions?.clear();
    this.notifySharedPointPositionsListeners();
    this.gpuCuboidCompute?.bindSharedPositionBuffer(null);
    this.activePointIdentity = null;
    this.recoveryDescriptor = null;
    this.activePointMaskIndices = null;
    this.sceneGeneration += 1;
    this.pointVersion += 1;
    if (this.webGpuPointLayer && this.points) {
      if (this.renderedPointCount > 0) this.pointPositionsGeneration += 1;
      this.points.visible = false;
      this.webGpuPointLayer.setPointCount(0);
      this.pointGeometry?.setDrawRange(0, 0);
      this.renderedPointCount = 0;
    } else {
      this.removePoints();
    }
    this.triViewPass.setGeometry(this.pointGeometry);
    this.triViewOverviewBox = null;
    this.triViewPass.setOverviewBox(null);
    this.heightColors = null;
    this.intensities = null;
    this.nativeRgb = null;
    this.baseColors = null;
    this.cpuMaterializedVersion = null;
    this.triViewGeometryStale = false;
    this.groundZ = 0;
    this.setRecoveryState(null);
    this.notifyPointCloudCommitListeners();
    this.invalidateMain();
    this.invalidateTri();
  }

  retirePointCloud() {
    this.activeLoadSeq += 1;
    this.cancelActiveRecovery();
    this.abortActiveComputeOps();
    this.cancelOctreeLodSession();
    this.disposeCompute();
    this.qualityGroundGrid.visible = false;
    this.setCameraTextureColorization(null);
    this.removePoints();
    this.disposeSharedPointPositions();
    this.activePointIdentity = null;
    this.recoveryDescriptor = null;
    this.activePointMaskIndices = null;
    this.sceneGeneration += 1;
    this.pointVersion += 1;
    this.syncPointCloudRuntimeBudget();
    this.triViewPass.setGeometry(null);
    this.triViewOverviewBox = null;
    this.triViewPass.setOverviewBox(null);
    this.heightColors = null;
    this.intensities = null;
    this.nativeRgb = null;
    this.baseColors = null;
    this.cpuMaterializedVersion = null;
    this.triViewGeometryStale = false;
    this.groundZ = 0;
    this.setRecoveryState(null);
    this.notifyPointCloudCommitListeners();
    this.invalidateMain();
    this.invalidateTri();
  }

  setPointCloudVisible(visible: boolean) {
    if (this.points?.visible === visible) return;
    if (this.points) this.points.visible = visible;
    this.triViewPass.setVisible(visible);
    this.invalidateMain();
    this.invalidateTri();
  }

  setPointColors(colors: Float32Array | null) {
    const geom = this.pointGeometry;
    if (!geom) return;
    if (colors === null && !this.usingCustomColors) return;
    const target = colors ?? this.getBaseColors();
    if (!target) return;
    this.usingCustomColors = colors !== null;
    this.webGpuPointLayer?.updateColors(target);
    this.syncTriViewGeometry();
    this.invalidateMain();
    this.invalidateTri();
  }

  setCameraTextureColorization(samples: readonly GpuCameraTextureSample[] | null) {
    this.webGpuPointLayer?.setCameraColorization(samples);
    this.triViewPass.setCameraTextureColorization(samples);
    this.invalidateMain("camera-texture");
    this.invalidateTri("camera-texture");
  }

  setCameraTextureColorAdjust(adjust: ColorAdjust) {
    this.webGpuPointLayer?.setColorAdjust(adjust);
    this.triViewPass.setCameraTextureColorAdjust(adjust);
    this.invalidateMain("camera-color-adjust");
    this.invalidateTri("camera-color-adjust");
  }

  highlightPointMask(indices: readonly number[] | null) {
    if (this.disposed || this.isPointWriteBlocked() || this.getPointMaskSourceGeneration() === null)
      return;
    const isEmpty = !indices || indices.length === 0;
    this.activePointMaskIndices = isEmpty ? null : [...indices];
    if (this.webGpuPointLayer) {
      if (isEmpty && !this.hasPointMaskHighlight) return;
      this.hasPointMaskHighlight = !isEmpty;
      this.webGpuPointLayer.setSelection(indices, this.pointIndexStride);
      this.invalidateMain();
      this.invalidateTri();
      return;
    }
    if (isEmpty && !this.hasPointMaskHighlight) return;
    const geom = this.pointGeometry;
    if (!geom) return;
    const base = this.baseColors;
    if (!base) return;
    const attr = geom.getAttribute("color") as THREE.BufferAttribute;
    const colors = attr.array as Float32Array;
    colors.set(base);
    if (!isEmpty && this.pointIndexStride > 0) {
      const count = Math.floor(colors.length / 3);
      for (let k = 0; k < indices.length; k += 1) {
        const raw = indices[k];
        if (raw % this.pointIndexStride !== 0) continue;
        const i = raw / this.pointIndexStride;
        if (i >= 0 && i < count) {
          colors[i * 3] = 1;
          colors[i * 3 + 1] = 0.12;
          colors[i * 3 + 2] = 0.12;
        }
      }
    }
    this.hasPointMaskHighlight = !isEmpty;
    attr.clearUpdateRanges();
    attr.addUpdateRange(0, this.renderedPointCount * 3);
    attr.needsUpdate = true;
    this.syncTriViewGeometry();
    this.invalidateMain();
    this.invalidateTri();
  }

  setRenderSurface(surface: HTMLElement | null): void {
    const next = surface ?? this.container;
    if (this.renderSurface === next) return;
    this.renderSurface = next;
    this.lastLayoutRenderKey = "";
    next.appendChild(this.renderer.domElement);
    this.resize();
  }

  resize() {
    const { clientWidth: w, clientHeight: h } = this.container;
    if (w > 0 && h > 0) {
      this.syncCameraProjectionAspect(w, h);
    }
    const width = this.renderSurface.clientWidth;
    const height = this.renderSurface.clientHeight;
    let surfaceChanged = false;
    if (width > 0 && height > 0 && (width !== this.surfaceWidth || height !== this.surfaceHeight)) {
      this.surfaceWidth = width;
      this.surfaceHeight = height;
      this.renderer.setSize(width, height);
      surfaceChanged = true;
    }
    this.syncTriViewCanvasLayer();
    const nextLayoutKey = this.computeLayoutRenderKey();
    if (!surfaceChanged && nextLayoutKey === this.lastLayoutRenderKey) return;
    this.lastLayoutRenderKey = nextLayoutKey;
    this.invalidateAll("resize");
  }

  private removePoints() {
    if (!this.points) return;
    this.scene.remove(this.points);
    const inflightPrewarm = this.triViewPass.getInflightPrewarm();
    this.triViewPass.setGeometry(null);
    const staleWebGpuLayer = this.webGpuPointLayer;
    this.webGpuPointLayer = null;
    this.pointRaycastObject?.material.dispose();
    this.pointRaycastObject = null;
    const stalePointGeometry = this.pointGeometry;
    this.pointGeometry = null;
    if (staleWebGpuLayer || stalePointGeometry) {
      this.disposeAfterPrewarm(() => {
        staleWebGpuLayer?.dispose();
        stalePointGeometry?.dispose();
      }, inflightPrewarm);
    }
    this.points = null;
    this.pointCloudKind = null;
    this.pointIndexStride = 1;
    this.sourcePointCount = 0;
    this.renderedPointCount = 0;
    this.cpuMaterializedVersion = null;
    this.triViewGeometryStale = false;
    this.pointPositionsGeneration += 1;
    this.syncPointCloudRuntimeBudget();
    this.invalidateMain();
  }

  setBoxes(boxes: SceneBox[]) {
    const signature = JSON.stringify(
      boxes.map(({ id, center, size, rotation, color, selected, label }) => [
        id,
        center,
        size,
        rotation,
        color,
        selected,
        label ?? null,
      ]),
    );
    if (signature === this.boxSignature) return;
    this.boxSignature = signature;
    const next = new Set(boxes.map((b) => b.id));
    for (const [id, group] of this.boxGroups) {
      if (!next.has(id)) {
        if (this.transform.object === group) this.transform.detach();
        this.boxLayer.remove(group);
        this.releaseBoxGroup(group);
        this.boxGroups.delete(id);
      }
    }
    for (const b of boxes) {
      let group = this.boxGroups.get(b.id);
      if (!group) {
        group = this.acquireBoxGroup(b.id);
        this.boxGroups.set(b.id, group);
        this.boxLayer.add(group);
      }
      this.updateBoxGroup(group, b);
    }
    this.syncBoxLabels(boxes, next);
    const selected = boxes.find((b) => b.selected) ?? null;
    this.lastSelectedBox = selected
      ? { center: selected.center, size: selected.size, rotation: selected.rotation }
      : null;
    this.syncDimensionLabels(this.lastSelectedBox);
    this.invalidateMain("boxes");
  }

  private syncDimensionLabels(box: BoxPsr | null) {
    if (!box || !this.showEdgeDimensions) {
      for (const sprite of this.dimensionLabels) sprite.visible = false;
      return;
    }
    const euler = new THREE.Euler(box.rotation[0], box.rotation[1], box.rotation[2], "XYZ");
    const center = new THREE.Vector3(box.center[0], box.center[1], box.center[2]);
    const [l, w, h] = box.size;
    const entries: Array<{ text: string; offset: THREE.Vector3 }> = [
      { text: `L ${l.toFixed(2)}m`, offset: new THREE.Vector3(0, -w / 2 - 0.16, -h / 2) },
      { text: `W ${w.toFixed(2)}m`, offset: new THREE.Vector3(-l / 2 - 0.16, 0, -h / 2) },
      { text: `H ${h.toFixed(2)}m`, offset: new THREE.Vector3(-l / 2 - 0.16, -w / 2 - 0.16, 0) },
    ];
    while (this.dimensionLabels.length < entries.length) {
      const sprite = this.createLabelSprite("", 0.34);
      this.dimensionLabels.push(sprite);
      this.labelLayer.add(sprite);
    }
    for (let i = 0; i < entries.length; i += 1) {
      const sprite = this.dimensionLabels[i];
      const entry = entries[i];
      if (sprite.userData.text !== entry.text) {
        this.drawLabelTexture(sprite, entry.text, 0.34);
      }
      const pos = entry.offset.applyEuler(euler).add(center);
      sprite.position.copy(pos);
      sprite.visible = true;
    }
  }

  private syncBoxLabels(boxes: SceneBox[], next: Set<string>) {
    const labeledIds = new Set<string>();
    for (const b of boxes) {
      if (b.label) labeledIds.add(b.id);
    }
    for (const [id, sprite] of this.boxLabels) {
      if (!next.has(id) || !labeledIds.has(id)) {
        this.labelLayer.remove(sprite);
        this.releaseLabelSprite(sprite);
        this.boxLabels.delete(id);
      }
    }
    for (const b of boxes) {
      if (!b.label) continue;
      let sprite = this.boxLabels.get(b.id);
      if (!sprite) {
        sprite = this.acquireLabelSprite(b.label);
        this.boxLabels.set(b.id, sprite);
        this.labelLayer.add(sprite);
      } else if (sprite.userData.text !== b.label) {
        this.drawLabelTexture(sprite, b.label);
      }
      this.scratchBoxEuler.set(b.rotation[0], b.rotation[1], b.rotation[2], "XYZ");
      this.scratchLabelOffset.set(0, 0, b.size[2] / 2 + 0.3).applyEuler(this.scratchBoxEuler);
      sprite.position.set(
        b.center[0] + this.scratchLabelOffset.x,
        b.center[1] + this.scratchLabelOffset.y,
        b.center[2] + this.scratchLabelOffset.z,
      );
    }
  }

  private acquireLabelSprite(text: string, worldH = 0.55): THREE.Sprite {
    const pooled = this.labelSpritePool.pop();
    if (pooled) {
      pooled.visible = true;
      if (text && (pooled.userData.text !== text || pooled.userData.worldH !== worldH)) {
        this.drawLabelTexture(pooled, text, worldH);
      }
      return pooled;
    }
    return this.createLabelSprite(text, worldH);
  }

  private releaseLabelSprite(sprite: THREE.Sprite) {
    if (this.labelSpritePool.length < 256) {
      sprite.visible = false;
      this.labelSpritePool.push(sprite);
      return;
    }
    this.disposeLabelSprite(sprite);
  }

  private createLabelSprite(text: string, worldH = 0.55): THREE.Sprite {
    const sprite = new THREE.Sprite(
      new THREE.SpriteMaterial({ transparent: true, depthTest: false, depthWrite: false }),
    );
    sprite.renderOrder = 4;
    if (text) this.drawLabelTexture(sprite, text, worldH);
    return sprite;
  }

  private getOrCreateLabelTexture(text: string): {
    texture: THREE.CanvasTexture;
    aspect: number;
  } {
    const existing = this.labelTextureCache.get(text);
    if (existing) {
      this.labelTextureCache.delete(text);
      this.labelTextureCache.set(text, existing);
      return existing;
    }
    const fontPx = 44;
    const padX = 18;
    const padY = 12;
    if (!this.labelMeasureCtx) {
      this.labelMeasureCtx = document.createElement("canvas").getContext("2d");
    }
    const measure = this.labelMeasureCtx;
    if (measure) measure.font = `600 ${fontPx}px sans-serif`;
    const textW = measure ? measure.measureText(text).width : text.length * fontPx * 0.6;
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.ceil(textW + padX * 2));
    canvas.height = Math.ceil(fontPx + padY * 2);
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = "rgba(0, 0, 0, 0.55)";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.font = `600 ${fontPx}px sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = "#ffffff";
      ctx.fillText(text, canvas.width / 2, canvas.height / 2);
    }
    const texture = new THREE.CanvasTexture(canvas);
    texture.needsUpdate = true;
    const entry = { texture, aspect: canvas.width / canvas.height };
    this.labelTextureCache.set(text, entry);
    if (this.labelTextureCache.size > 384) {
      const inUse = new Set<THREE.Texture>();
      for (const s of this.boxLabels.values()) {
        const m = (s.material as THREE.SpriteMaterial).map;
        if (m) inUse.add(m);
      }
      for (const s of this.dimensionLabels) {
        const m = (s.material as THREE.SpriteMaterial).map;
        if (m) inUse.add(m);
      }
      for (const s of this.labelSpritePool) {
        const m = (s.material as THREE.SpriteMaterial).map;
        if (m) inUse.add(m);
      }
      for (const [key, cached] of this.labelTextureCache) {
        if (this.labelTextureCache.size <= 256) break;
        if (inUse.has(cached.texture)) continue;
        cached.texture.dispose();
        this.labelTextureCache.delete(key);
      }
    }
    return entry;
  }

  private drawLabelTexture(sprite: THREE.Sprite, text: string, worldH = 0.55) {
    const { texture, aspect } = this.getOrCreateLabelTexture(text);
    const mat = sprite.material as THREE.SpriteMaterial;
    if (mat.map !== texture) {
      mat.map = texture;
      mat.needsUpdate = true;
    }
    sprite.scale.set(worldH * aspect, worldH, 1);
    sprite.userData.text = text;
    sprite.userData.worldH = worldH;
  }

  private disposeLabelSprite(sprite: THREE.Sprite) {
    const mat = sprite.material as THREE.SpriteMaterial;
    mat.map = null;
    mat.dispose();
  }

  setReferenceBoxes(boxes: ReferenceBox[]) {
    const signature = JSON.stringify(
      boxes.map(({ id, center, size, rotation, color, dim }) => [
        id,
        center,
        size,
        rotation,
        color,
        dim ?? false,
      ]),
    );
    if (signature === this.referenceBoxSignature) return;
    this.referenceBoxSignature = signature;
    for (const seg of this.referenceBoxes) {
      this.referenceLayer.remove(seg);
      (seg.material as THREE.Material).dispose();
    }
    this.referenceBoxes = [];
    for (const b of boxes) {
      const mat = new THREE.LineDashedMaterial({
        color: new THREE.Color(b.color).multiplyScalar(0.5),
        transparent: true,
        opacity: b.dim ? 0.22 : 0.5,
        depthTest: false,
        dashSize: 0.3,
        gapSize: 0.15,
      });
      const seg = new THREE.LineSegments(this.unitEdges, mat);
      seg.computeLineDistances();
      seg.renderOrder = 1;
      seg.position.set(b.center[0], b.center[1], b.center[2]);
      seg.quaternion.setFromEuler(
        new THREE.Euler(b.rotation[0], b.rotation[1], b.rotation[2], "XYZ"),
      );
      seg.scale.set(b.size[0], b.size[1], b.size[2]);
      this.referenceLayer.add(seg);
      this.referenceBoxes.push(seg);
    }
    this.invalidateMain("reference-boxes");
  }

  setNeighborPoints(
    frames: {
      positions: Float32Array;
      matrix: THREE.Matrix4;
      dir: "past" | "future";
      distance: number;
    }[],
  ) {
    if (frames.length === 0 && this.neighborPoints.length === 0) return;
    for (const pointLayer of this.neighborPoints) this.disposeNeighborPointLayer(pointLayer);
    this.neighborPoints = [];
    for (const f of frames) {
      const geom = new THREE.BufferGeometry();
      geom.setAttribute("position", new THREE.BufferAttribute(f.positions, 3));
      const color = f.dir === "future" ? NEIGHBOR_FUTURE_COLOR : NEIGHBOR_PAST_COLOR;
      const webGpuLayer = this.createWebGpuLayer(geom, {
        pointSize: this.pointSize * 0.8,
        sizeAttenuation: this.projectionMode === "perspective",
        color,
        opacity: neighborOpacity(f.distance),
        depthWrite: false,
      });
      const object = webGpuLayer.object;
      object.matrixAutoUpdate = false;
      object.matrix.copy(f.matrix);
      object.renderOrder = 0;
      this.neighborLayer.add(object);
      this.neighborPoints.push({ object, geometry: geom, webGpuLayer });
    }
    this.syncPointCloudRuntimeBudget();
    this.invalidateMain("neighbor-points");
  }

  private disposeNeighborPointLayer(pointLayer: NeighborPointLayer) {
    this.neighborLayer.remove(pointLayer.object);
    pointLayer.geometry.dispose();
    pointLayer.webGpuLayer.dispose();
  }

  private acquireBoxGroup(id: string): THREE.Group {
    const pooled = this.boxGroupPool.pop();
    if (pooled) {
      pooled.userData.boxId = id;
      const fill = pooled.children[0] as THREE.Mesh | undefined;
      if (fill) fill.userData.boxId = id;
      pooled.visible = true;
      return pooled;
    }
    return this.createBoxGroup(id);
  }

  private releaseBoxGroup(group: THREE.Group) {
    group.userData.boxId = null;
    const fill = group.children[0] as THREE.Mesh | undefined;
    if (fill) fill.userData.boxId = null;
    if (this.boxGroupPool.length < 256) {
      group.visible = false;
      this.boxGroupPool.push(group);
      return;
    }
    this.disposeBoxGroup(group);
  }

  private createBoxGroup(id: string): THREE.Group {
    const group = new THREE.Group();
    group.userData.boxId = id;
    const fill = new THREE.Mesh(
      this.unitBox,
      new THREE.MeshBasicMaterial({
        transparent: true,
        opacity: 0.06,
        depthWrite: false,
        depthTest: false,
      }),
    );
    fill.renderOrder = 2;
    fill.userData.boxId = id;
    const edges = new THREE.LineSegments(
      this.unitEdges,
      new THREE.LineBasicMaterial({ transparent: true, depthTest: false }),
    );
    edges.renderOrder = 3;
    const heading = new THREE.LineSegments(
      this.unitHeading,
      new THREE.LineBasicMaterial({ transparent: true, opacity: 0.95, depthTest: false }),
    );
    heading.renderOrder = 3;
    heading.visible = this.showHeadingIndicator;
    group.add(fill);
    group.add(edges);
    group.add(heading);
    return group;
  }

  private updateBoxGroup(group: THREE.Group, b: SceneBox) {
    group.position.set(b.center[0], b.center[1], b.center[2]);
    this.scratchBoxEuler.set(b.rotation[0], b.rotation[1], b.rotation[2], "XYZ");
    group.quaternion.setFromEuler(this.scratchBoxEuler);
    group.scale.set(b.size[0], b.size[1], b.size[2]);
    const fill = group.children[0] as THREE.Mesh;
    const edges = group.children[1] as THREE.LineSegments;
    const heading = group.children[2] as THREE.LineSegments | undefined;
    const fillMat = fill.material as THREE.MeshBasicMaterial;
    const edgeMat = edges.material as THREE.LineBasicMaterial;
    fillMat.color.set(b.color);
    fillMat.opacity = b.selected ? 0.2 : 0.06;
    edgeMat.color.set(b.selected ? SELECTED_EDGE_COLOR : b.color);
    if (heading) {
      (heading.material as THREE.LineBasicMaterial).color.set(
        b.selected ? SELECTED_EDGE_COLOR : b.color,
      );
      heading.visible = this.showHeadingIndicator;
    }
  }

  private disposeBoxGroup(group: THREE.Group) {
    for (const child of group.children) {
      const mat = (child as THREE.Mesh | THREE.LineSegments).material;
      if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
      else (mat as THREE.Material).dispose();
    }
  }

  pickBox(clientX: number, clientY: number): string | null {
    const rect = this.container.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.boxLayer.updateMatrixWorld(true);
    this.raycaster.setFromCamera(ndc, this.camera);
    const meshes: THREE.Object3D[] = [];
    for (const group of this.boxGroups.values()) meshes.push(group.children[0]);
    const hit = this.raycaster.intersectObjects(meshes, false)[0];
    const id = hit?.object.userData.boxId;
    return typeof id === "string" ? id : null;
  }

  pickPoint(clientX: number, clientY: number): PointCloudPick | null {
    if (this.disposed || this.isPointWriteBlocked()) return null;
    const rect = this.container.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.camera.updateMatrixWorld(true);
    this.raycaster.setFromCamera(ndc, this.camera);
    const pointPickTarget =
      this.pointRaycastObject ?? (this.points instanceof THREE.Points ? this.points : null);
    if (!pointPickTarget || this.renderedPointCount === 0) return null;
    if (!this.ensureCpuPointDataMaterialized()) return null;

    const positionAttribute = pointPickTarget.geometry.getAttribute("position") as
      | THREE.BufferAttribute
      | undefined;
    if (!positionAttribute) return null;

    const version = this.getPointVersion?.() ?? null;
    const toFilePointIndex = (logicalIndex: number): number | null =>
      version
        ? resolvePcdFilePointIndex(version, logicalIndex)
        : this.pointCloudKind === "pcd"
          ? logicalIndex * this.pointIndexStride
          : null;

    if (this.renderedPointCount > 10_000) {
      const grid = this.getSpatialGrid();
      if (grid) {
        pointPickTarget.updateMatrixWorld(true);
        const invMat = new THREE.Matrix4().copy(pointPickTarget.matrixWorld).invert();
        const localRay = this.raycaster.ray.clone().applyMatrix4(invMat);
        const hit = grid.raycast(localRay, 0.3, positionAttribute.array as Float32Array);
        if (!hit || hit.index < 0 || hit.index >= this.renderedPointCount) return null;
        const pointPosition = new THREE.Vector3().fromBufferAttribute(positionAttribute, hit.index);
        pointPosition.applyMatrix4(pointPickTarget.matrixWorld);
        return {
          pointIndex: toFilePointIndex(hit.index),
          position: [pointPosition.x, pointPosition.y, pointPosition.z],
        };
      }
    }

    const previousThreshold = this.raycaster.params.Points?.threshold ?? 1;
    this.raycaster.params.Points = {
      ...(this.raycaster.params.Points ?? {}),
      threshold: 0.3,
    };
    let hit: THREE.Intersection | undefined;
    try {
      hit = this.raycaster.intersectObject(pointPickTarget, false)[0];
    } finally {
      this.raycaster.params.Points = {
        ...(this.raycaster.params.Points ?? {}),
        threshold: previousThreshold,
      };
    }
    if (
      !hit ||
      hit.index == null ||
      !Number.isInteger(hit.index) ||
      hit.index < 0 ||
      hit.index >= this.renderedPointCount
    ) {
      return null;
    }
    const pointPosition = new THREE.Vector3().fromBufferAttribute(positionAttribute, hit.index);
    pointPickTarget.updateMatrixWorld(true);
    pointPosition.applyMatrix4(pointPickTarget.matrixWorld);
    return {
      pointIndex: toFilePointIndex(hit.index),
      position: [pointPosition.x, pointPosition.y, pointPosition.z],
    };
  }

  focusBox(id: string): boolean {
    const group = this.boxGroups.get(id);
    if (!group) return false;
    if (this.projectionMode === "ortho") {
      const target = group.position.clone();
      const maxExtent = Math.max(Math.abs(group.scale.x), Math.abs(group.scale.y), 1.5);
      const desiredHalfHeight = Math.max(maxExtent * 1.6, 2.5);
      const zoom = THREE.MathUtils.clamp(this.orthoHalfHeight / desiredHalfHeight, 0.25, 40);
      this.controls.target.copy(target);
      this.orthoCamera.position.set(
        target.x,
        target.y,
        target.z + Math.max(this.viewRadius * 2.5, 20),
      );
      this.orthoCamera.zoom = zoom;
      this.orthoCamera.updateProjectionMatrix();
      this.controls.update();
      this.invalidateMain("focus-box-ortho");
      return true;
    }
    const framed = framePerspectiveBox({
      boxCenter: group.position.toArray() as [number, number, number],
      boxSize: [Math.abs(group.scale.x), Math.abs(group.scale.y), Math.abs(group.scale.z)],
      cameraPosition: this.perspectiveCamera.position.toArray() as [number, number, number],
      cameraTarget: this.controls.target.toArray() as [number, number, number],
      fallbackDirection: [-this.forward.x * 2.2, -this.forward.y * 2.2, 1.2],
      verticalFovDeg: this.perspectiveCamera.fov,
      aspect: this.perspectiveCamera.aspect,
      fullFrameFar: this.viewRadius * 50,
    });
    this.controls.target.fromArray(framed.target);
    this.perspectiveCamera.position.fromArray(framed.position);
    this.perspectiveCamera.near = framed.near;
    this.perspectiveCamera.far = framed.far;
    this.perspectiveCamera.updateProjectionMatrix();
    this.controls.update();
    this.invalidateMain("focus-box");
    return true;
  }

  placeOnGround(clientX: number, clientY: number): [number, number, number] | null {
    const rect = this.container.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(ndc, this.camera);

    const pointHit = this.pickPoint(clientX, clientY);
    if (pointHit) return pointHit.position;

    const plane = new THREE.Plane(new THREE.Vector3(0, 0, 1), -this.groundZ);
    const hit = new THREE.Vector3();
    if (!this.raycaster.ray.intersectPlane(plane, hit)) return null;
    return [hit.x, hit.y, this.groundZ];
  }

  setTransformHandler(cb: ((id: string, psr: BoxPsr, commit: boolean) => void) | null) {
    this.onTransformChange = cb;
  }

  attachTransform(id: string) {
    const group = this.boxGroups.get(id);
    if (group && this.transform.object === group) return;
    if (!group && !this.transform.object) return;
    if (group) this.transform.attach(group);
    else this.transform.detach();
    this.invalidateMain();
  }

  detachTransform() {
    if (!this.transform.object) return;
    this.transform.detach();
    this.invalidateMain();
  }

  setAllowPitchRollGizmo(allow: boolean) {
    if (allow === this.allowPitchRollGizmo) return;
    this.allowPitchRollGizmo = allow;
    this.setTransformMode(this.transformMode);
  }

  setTransformMode(mode: TransformMode) {
    this.transformMode = mode;
    this.transform.setMode(mode);
    const rotateOnlyZ = mode === "rotate" && !this.allowPitchRollGizmo;
    this.transform.showX = !rotateOnlyZ;
    this.transform.showY = !rotateOnlyZ;
    this.transform.showZ = true;
    this.invalidateMain();
  }

  shouldIgnoreClick(): boolean {
    if (this.suppressClickAfterDrag) {
      this.suppressClickAfterDrag = false;
      return true;
    }
    return false;
  }

  isTransformDragging(): boolean {
    return this.transformDragging;
  }

  private emitTransform(commit: boolean) {
    const obj = this.transform.object;
    const id = obj?.userData.boxId;
    if (!obj || typeof id !== "string" || !this.onTransformChange) return;
    const e = new THREE.Euler().setFromQuaternion(obj.quaternion, "XYZ");
    const s = obj.scale;
    const psr: BoxPsr = {
      center: [obj.position.x, obj.position.y, obj.position.z],
      size: [
        Math.max(Math.abs(s.x), 0.05),
        Math.max(Math.abs(s.y), 0.05),
        Math.max(Math.abs(s.z), 0.05),
      ],
      rotation: [e.x, e.y, e.z],
    };
    this.lastSelectedBox = psr;
    this.syncDimensionLabels(psr);
    if (this.mainVicinityClip) {
      this.mainVicinityClip = { box: psr, margin: this.mainVicinityClip.margin };
      this.applyMainClippingPlanes();
    }
    this.onTransformChange(id, psr, commit);
  }

  async renderOffscreenReadbackRgba(options?: {
    width?: number;
    height?: number;
    includeTriView?: boolean;
    triViewLayout?: TriViewClientLayout;
  }): Promise<{ width: number; height: number; data: Uint8ClampedArray } | null> {
    if (
      this.disposed ||
      !this.renderer.setRenderTarget ||
      !this.renderer.readRenderTargetPixelsAsync
    ) {
      return null;
    }
    const width = Math.max(1, Math.round(options?.width ?? (this.container.clientWidth || 640)));
    const height = Math.max(1, Math.round(options?.height ?? (this.container.clientHeight || 480)));
    if (options?.includeTriView) {
      if (this.triViewGeometryStale) {
        this.syncTriViewGeometry();
      }
      const inflight = this.triViewPass.getInflightPrewarm();
      if (inflight) await inflight;
    }
    const target = new THREE.RenderTarget(width, height, {
      type: THREE.UnsignedByteType,
      format: THREE.RGBAFormat,
      depthBuffer: true,
      stencilBuffer: false,
    });
    const prevTarget = this.renderer.getRenderTarget?.() ?? null;
    const prevAutoClear = this.renderer.autoClear;
    const prevTriLayout = options?.triViewLayout;
    const scopedRenderer = createRenderTargetScopedRenderer(this.renderer, target);
    const canvasRect: ClientRectSnapshot = { left: 0, top: 0, width, height };
    try {
      this.controls.update();
      this.syncCameraProjectionAspect(width, height);
      this.camera.clearViewOffset();
      const pointSize =
        this.projectionMode === "ortho"
          ? computeOrthoPointSizePixels(
              this.pointSize,
              (this.orthoCamera.top - this.orthoCamera.bottom) /
                Math.max(this.orthoCamera.zoom, 0.05),
              height,
              this.perspectiveCamera.fov,
              1,
            )
          : this.pointSize;
      this.webGpuPointLayer?.setPointSize(pointSize);
      this.renderer.setRenderTarget(target);
      this.renderer.autoClear = false;
      scopedRenderer.setScissorTest(false);
      scopedRenderer.setViewport(0, 0, width, height);
      scopedRenderer.clear(true, true, true);
      scopedRenderer.render(this.scene, this.camera);
      if (options?.includeTriView) {
        if (prevTriLayout) {
          this.triViewPass.setLayout(prevTriLayout);
          this.triViewPass.setActive(true);
        }
        this.triViewPass.render(scopedRenderer, canvasRect, true);
      }
      const raw = await this.renderer.readRenderTargetPixelsAsync(target, 0, 0, width, height);
      const data = normalizeRenderTargetReadbackRgba(
        raw,
        width,
        height,
        this.rendererStatus.actualBackend === "webgl2-fallback",
      );
      this.diagnosticReadbackCount += 1;
      return { width, height, data };
    } finally {
      this.camera.clearViewOffset();
      this.syncCameraProjectionAspect(
        this.container.clientWidth || 1,
        this.container.clientHeight || 1,
      );
      this.renderer.setScissorTest(false);
      this.renderer.setRenderTarget(prevTarget);
      this.renderer.autoClear = prevAutoClear;
      target.dispose();
    }
  }

  async renderTriViewOffscreenReadbackRgba(
    width: number,
    height: number,
    layout?: TriViewClientLayout,
  ): Promise<{ width: number; height: number; data: Uint8ClampedArray } | null> {
    if (this.disposed) return null;
    if (this.triViewGeometryStale) {
      this.syncTriViewGeometry();
    }
    const physW = Math.max(1, Math.round(width));
    const physH = Math.max(1, Math.round(height));
    const data = await this.triViewPass.renderOffscreenReadbackRgba(
      this.renderer,
      physW,
      physH,
      layout,
    );
    if (!data) return null;
    this.diagnosticReadbackCount += 1;
    return { width: physW, height: physH, data };
  }

  dispose() {
    this.disposed = true;
    const debugContainer = this.container as HTMLElement & { __pointCloudScene?: PointCloudScene };
    const ownsDebugContainer = debugContainer.__pointCloudScene === this;
    if (ownsDebugContainer) delete debugContainer.__pointCloudScene;
    if (POINT_CLOUD_TEST_PROBES_ENABLED && ownsDebugContainer) {
      delete this.container.dataset.pointcloudRendererCount;
      delete this.container.dataset.pointcloudSubmitCount;
      delete this.container.dataset.pointcloudMainPassCount;
      delete this.container.dataset.pointcloudTriPassCount;
      delete this.container.dataset.pointcloudLastSubmitAt;
      delete this.container.dataset.pointcloudTriActiveRenderAt;
      delete this.container.dataset.pointcloudLastInvalidateReason;
      delete this.container.dataset.pointcloudLastInvalidateAt;
    }
    if (this.lodRestoreTimer !== null) {
      window.clearTimeout(this.lodRestoreTimer);
      this.lodRestoreTimer = null;
    }
    const inflightPrewarm = this.triViewPass.getInflightPrewarm();
    if (this.triViewLocalGeometry) {
      const staleTriGeom = this.triViewLocalGeometry;
      this.triViewLocalGeometry = null;
      this.disposeAfterPrewarm(() => staleTriGeom.dispose(), inflightPrewarm);
    }
    this.triViewLocalCapacity = 0;
    this.spatialGrid = null;
    this.cancelActiveRecovery();
    this.abortActiveComputeOps();
    this.recoveryListeners.clear();
    this.pointCloudCommitListeners.clear();
    this.recoveryDescriptor = null;
    this.activePointIdentity = null;
    this.activePointMaskIndices = null;
    this.recoveryState = null;
    this.renderScheduler.dispose();
    this.cancelOctreeLodSession();
    this.disposeCompute();
    this.removePoints();
    this.disposeSharedPointPositions();
    this.gpuBudget.dispose();
    this.triViewPass.dispose();
    for (const group of this.boxGroups.values()) this.disposeBoxGroup(group);
    this.boxGroups.clear();
    for (const group of this.boxGroupPool) this.disposeBoxGroup(group);
    this.boxGroupPool = [];
    for (const sprite of this.boxLabels.values()) {
      this.labelLayer.remove(sprite);
      this.disposeLabelSprite(sprite);
    }
    this.boxLabels.clear();
    for (const sprite of this.labelSpritePool) {
      this.disposeLabelSprite(sprite);
    }
    this.labelSpritePool = [];
    for (const sprite of this.dimensionLabels) {
      this.labelLayer.remove(sprite);
      this.disposeLabelSprite(sprite);
    }
    this.dimensionLabels = [];
    for (const cached of this.labelTextureCache.values()) {
      cached.texture.dispose();
    }
    this.labelTextureCache.clear();
    this.labelMeasureCtx = null;
    for (const seg of this.referenceBoxes) {
      this.referenceLayer.remove(seg);
      (seg.material as THREE.Material).dispose();
    }
    this.referenceBoxes = [];
    this.clearMeasurementLayer();
    for (const pointLayer of this.neighborPoints) this.disposeNeighborPointLayer(pointLayer);
    this.neighborPoints = [];
    this.unitEdges.dispose();
    this.unitBox.dispose();
    this.unitHeading.dispose();
    (this.aoiOutline.material as THREE.Material).dispose();
    this.qualityGroundGrid.geometry.dispose();
    const qualityGroundMaterial = this.qualityGroundGrid.material;
    if (Array.isArray(qualityGroundMaterial)) {
      qualityGroundMaterial.forEach((material) => material.dispose());
    } else {
      qualityGroundMaterial.dispose();
    }
    this.transform.detach();
    this.scene.remove(this.transform.getHelper());
    this.transform.dispose();
    this.disposeAxisGizmo();
    this.controls.dispose();
    const rendererToDispose = this.renderer;
    this.renderer.domElement.remove();
    this.disposeAfterPrewarm(() => {
      disposePointCloudRenderer(rendererToDispose);
    }, inflightPrewarm);
  }

  private disposeAxisGizmo() {
    this.axisScene.traverse((obj) => {
      const sharesThreeSingletonGeometry =
        obj instanceof THREE.Sprite || obj.parent instanceof THREE.ArrowHelper;
      if (!sharesThreeSingletonGeometry) {
        const withGeometry = obj as THREE.Object3D & { geometry?: THREE.BufferGeometry };
        withGeometry.geometry?.dispose();
      }
      const material = (
        obj as THREE.Object3D & {
          material?: THREE.Material | THREE.Material[];
        }
      ).material;
      const disposeMaterial = (mat: THREE.Material) => {
        const withMap = mat as THREE.Material & { map?: THREE.Texture | null };
        withMap.map?.dispose();
        mat.dispose();
      };
      if (Array.isArray(material)) material.forEach(disposeMaterial);
      else material?.dispose();
    });
  }
}
