import {
  probeCrossOriginIsolation,
  type CrossOriginIsolationScope,
} from "@/api/crossOriginIsolation";
import type { MediaEnhanceFullParams, MediaRasterFrame } from "../stage/shared/mediaImageEnhancer";
import type {
  OverlayRevisionEnvelope,
  PresentationConfirmation,
  PresentationTarget,
  ViewportRevisionEnvelope,
} from "./framePresentationProtocol";
import type { GpuCoreAccountingSnapshot } from "./gpuDeviceSessionCore";
import {
  MASK_TILE_INSTANCE_STRIDE_FLOATS,
  type PackedBitMaskSceneBuffers,
} from "./maskBitTileShader";
import type { GpuViewportTransform, WorkbenchGpuAdapterInfo, WorkbenchGpuDomain } from "./schemas";
import {
  CIRCLE_STRIDE_FLOATS,
  OBB_STRIDE_FLOATS,
  SEG_STRIDE_FLOATS,
  TRI_VERTEX_STRIDE_FLOATS,
  type PackedVectorSceneBuffers,
} from "./vectorPacker";
import { closeVideoFrameDeterministically } from "./videoExternalPipeline";

export const WORKBENCH_RENDER_MAX_IN_FLIGHT_FRAMES = 1;
export const WORKBENCH_RENDER_MAX_PENDING_FRAMES = 1;
export const WORKBENCH_RENDER_MAX_SLOT_CAPACITY =
  WORKBENCH_RENDER_MAX_IN_FLIGHT_FRAMES + WORKBENCH_RENDER_MAX_PENDING_FRAMES;

export const VIEWPORT_SEQLOCK_BYTE_LENGTH = 96;

const SEQLOCK_HEADER_SEQ = 0;
const SEQLOCK_HEADER_GENERATION = 1;
const SEQLOCK_HEADER_VIEWPORT_REV = 2;
const SEQLOCK_HEADER_FRAME_INDEX = 3;

const SEQLOCK_F64_PAN_X = 2;
const SEQLOCK_F64_PAN_Y = 3;
const SEQLOCK_F64_SCALE = 4;
const SEQLOCK_F64_CANVAS_W = 5;
const SEQLOCK_F64_CANVAS_H = 6;
const SEQLOCK_F64_DPR = 7;
const SEQLOCK_F64_IMAGE_W = 8;
const SEQLOCK_F64_IMAGE_H = 9;

export type ViewportTransportKind = "shared-array-buffer" | "post-message";

export interface ViewportSeqlockSnapshot {
  readonly generation: number;
  readonly frameIndex: number;
  readonly viewportRevision: number;
  readonly panX: number;
  readonly panY: number;
  readonly scale: number;
  readonly canvasWidth: number;
  readonly canvasHeight: number;
  readonly dpr: number;
  readonly imageWidth: number;
  readonly imageHeight: number;
}

export interface ViewportSeqlockHandle {
  readonly buffer: SharedArrayBuffer;
  write(snapshot: ViewportSeqlockSnapshot): number;
  read(maxAttempts?: number): ViewportSeqlockSnapshot | null;
}

export function createViewportSeqlockBuffer(
  scope: CrossOriginIsolationScope = globalThis,
): ViewportSeqlockHandle | null {
  const caps = probeCrossOriginIsolation(scope);
  if (!caps.sharedArrayBufferAvailable) {
    return null;
  }
  const BufferCtor = scope.SharedArrayBuffer as new (byteLength: number) => SharedArrayBuffer;
  const buffer = new BufferCtor(VIEWPORT_SEQLOCK_BYTE_LENGTH);
  return wrapViewportSeqlockBuffer(buffer);
}

export function wrapViewportSeqlockBuffer(buffer: SharedArrayBuffer): ViewportSeqlockHandle {
  return {
    buffer,
    write: (snapshot) => writeViewportSeqlock(buffer, snapshot),
    read: (maxAttempts) => readViewportSeqlock(buffer, maxAttempts),
  };
}

export function writeViewportSeqlock(
  buffer: SharedArrayBuffer,
  snapshot: ViewportSeqlockSnapshot,
): number {
  const header = new Int32Array(buffer, 0, 4);
  const floats = new Float64Array(buffer, 0, 12);
  const currentSeq = Atomics.load(header, SEQLOCK_HEADER_SEQ);
  const oddSeq = (currentSeq & 1) === 0 ? currentSeq + 1 : currentSeq + 2;
  Atomics.store(header, SEQLOCK_HEADER_SEQ, oddSeq);
  header[SEQLOCK_HEADER_GENERATION] = snapshot.generation | 0;
  header[SEQLOCK_HEADER_VIEWPORT_REV] = snapshot.viewportRevision | 0;
  header[SEQLOCK_HEADER_FRAME_INDEX] = snapshot.frameIndex | 0;
  floats[SEQLOCK_F64_PAN_X] = snapshot.panX;
  floats[SEQLOCK_F64_PAN_Y] = snapshot.panY;
  floats[SEQLOCK_F64_SCALE] = snapshot.scale;
  floats[SEQLOCK_F64_CANVAS_W] = snapshot.canvasWidth;
  floats[SEQLOCK_F64_CANVAS_H] = snapshot.canvasHeight;
  floats[SEQLOCK_F64_DPR] = snapshot.dpr;
  floats[SEQLOCK_F64_IMAGE_W] = snapshot.imageWidth;
  floats[SEQLOCK_F64_IMAGE_H] = snapshot.imageHeight;
  const evenSeq = oddSeq + 1;
  Atomics.store(header, SEQLOCK_HEADER_SEQ, evenSeq);
  return evenSeq;
}

export function readViewportSeqlock(
  buffer: SharedArrayBuffer,
  maxAttempts = 8,
): ViewportSeqlockSnapshot | null {
  const header = new Int32Array(buffer, 0, 4);
  const floats = new Float64Array(buffer, 0, 12);
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const seqBefore = Atomics.load(header, SEQLOCK_HEADER_SEQ);
    if (seqBefore <= 0 || (seqBefore & 1) !== 0) {
      continue;
    }
    const generation = header[SEQLOCK_HEADER_GENERATION];
    const viewportRevision = header[SEQLOCK_HEADER_VIEWPORT_REV];
    const frameIndex = header[SEQLOCK_HEADER_FRAME_INDEX];
    const panX = floats[SEQLOCK_F64_PAN_X];
    const panY = floats[SEQLOCK_F64_PAN_Y];
    const scale = floats[SEQLOCK_F64_SCALE];
    const canvasWidth = floats[SEQLOCK_F64_CANVAS_W];
    const canvasHeight = floats[SEQLOCK_F64_CANVAS_H];
    const dpr = floats[SEQLOCK_F64_DPR];
    const imageWidth = floats[SEQLOCK_F64_IMAGE_W];
    const imageHeight = floats[SEQLOCK_F64_IMAGE_H];
    const seqAfter = Atomics.load(header, SEQLOCK_HEADER_SEQ);
    if (seqBefore === seqAfter) {
      return {
        generation,
        frameIndex,
        viewportRevision,
        panX,
        panY,
        scale,
        canvasWidth,
        canvasHeight,
        dpr,
        imageWidth,
        imageHeight,
      };
    }
  }
  return null;
}

export function viewportSnapshotToEnvelope(
  sourceIdentity: string,
  snapshot: ViewportSeqlockSnapshot,
): ViewportRevisionEnvelope {
  return {
    sourceIdentity,
    generation: snapshot.generation,
    viewportRevision: snapshot.viewportRevision,
    viewport: {
      canvasWidth: snapshot.canvasWidth,
      canvasHeight: snapshot.canvasHeight,
      dpr: snapshot.dpr,
      panX: snapshot.panX,
      panY: snapshot.panY,
      scale: snapshot.scale,
    },
    imageWidth: snapshot.imageWidth,
    imageHeight: snapshot.imageHeight,
  };
}

export function coalesceViewportEnvelope(
  current: ViewportRevisionEnvelope | null,
  incoming: ViewportRevisionEnvelope,
): ViewportRevisionEnvelope {
  if (!current) return incoming;
  if (incoming.generation < current.generation) return current;
  if (
    incoming.generation === current.generation &&
    incoming.sourceIdentity === current.sourceIdentity &&
    incoming.viewportRevision < current.viewportRevision
  ) {
    return current;
  }
  return incoming;
}

export interface SerializableWorkerVectorBuffers {
  readonly obbData: ArrayBuffer;
  readonly obbCount: number;
  readonly triData: ArrayBuffer;
  readonly triVertexCount: number;
  readonly segData: ArrayBuffer;
  readonly segCount: number;
  readonly circleData: ArrayBuffer;
  readonly circleCount: number;
  readonly maxDrawRank: number;
  readonly shapeCount: number;
  readonly recompiledShapeCount: number;
  readonly reusedShapeCount: number;
  readonly pickIdToAnnotationId: readonly string[];
  readonly revision: number;
}

export interface SerializableWorkerBitMaskBuffers {
  readonly tileInstancesData: ArrayBuffer;
  readonly tileCount: number;
  readonly maskWordsData: ArrayBuffer;
  readonly maskWordCount: number;
  readonly nextDrawRank: number;
  readonly nextPickId: number;
  readonly pickIdToAnnotationId: readonly string[];
  readonly revision: number;
}

export interface SerializableWorkerOverlayPayload {
  readonly vectors: SerializableWorkerVectorBuffers | null;
  readonly masks: SerializableWorkerBitMaskBuffers | null;
  readonly imageWidth: number;
  readonly imageHeight: number;
}

export interface SerializableWorkerTileEntry {
  readonly key: string;
  readonly image: ImageBitmap;
  readonly decodedWidth: number;
  readonly decodedHeight: number;
  readonly crop: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly world: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
}

export type SerializableWorkerRasterFrame = Extract<
  MediaRasterFrame,
  { kind: "scalar16" | "multiband" }
>;

export function clonePackedVectorBuffersForTransfer(packed: PackedVectorSceneBuffers | null): {
  readonly buffers: SerializableWorkerVectorBuffers | null;
  readonly transfer: Transferable[];
} {
  if (!packed) return { buffers: null, transfer: [] };
  const obbBytes = Math.min(packed.obbData.byteLength, packed.obbCount * OBB_STRIDE_FLOATS * 4);
  const triBytes = Math.min(
    packed.triData.byteLength,
    packed.triVertexCount * TRI_VERTEX_STRIDE_FLOATS * 4,
  );
  const segBytes = Math.min(packed.segData.byteLength, packed.segCount * SEG_STRIDE_FLOATS * 4);
  const circleBytes = Math.min(
    packed.circleData.byteLength,
    packed.circleCount * CIRCLE_STRIDE_FLOATS * 4,
  );
  const obbData = packed.obbData.slice(0, obbBytes);
  const triData = packed.triData.slice(0, triBytes);
  const segData = packed.segData.slice(0, segBytes);
  const circleData = packed.circleData.slice(0, circleBytes);
  return {
    buffers: {
      obbData,
      obbCount: packed.obbCount,
      triData,
      triVertexCount: packed.triVertexCount,
      segData,
      segCount: packed.segCount,
      circleData,
      circleCount: packed.circleCount,
      maxDrawRank: packed.maxDrawRank,
      shapeCount: packed.shapeCount,
      recompiledShapeCount: packed.recompiledShapeCount,
      reusedShapeCount: packed.reusedShapeCount,
      pickIdToAnnotationId: [...packed.pickIdToAnnotationId],
      revision: packed.revision,
    },
    transfer: [obbData, triData, segData, circleData],
  };
}

export function clonePackedBitMaskBuffersForTransfer(packed: PackedBitMaskSceneBuffers | null): {
  readonly buffers: SerializableWorkerBitMaskBuffers | null;
  readonly transfer: Transferable[];
} {
  if (!packed) return { buffers: null, transfer: [] };
  const tileBytes = Math.min(
    packed.tileInstancesData.byteLength,
    packed.tileCount * MASK_TILE_INSTANCE_STRIDE_FLOATS * 4,
  );
  const wordBytes = Math.min(packed.maskWordsData.byteLength, packed.maskWordCount * 4);
  const tileInstancesData = packed.tileInstancesData.slice(0, tileBytes);
  const maskWordsData = packed.maskWordsData.slice(0, wordBytes);
  return {
    buffers: {
      tileInstancesData,
      tileCount: packed.tileCount,
      maskWordsData,
      maskWordCount: packed.maskWordCount,
      nextDrawRank: packed.nextDrawRank,
      nextPickId: packed.nextPickId,
      pickIdToAnnotationId: [...packed.pickIdToAnnotationId],
      revision: packed.revision,
    },
    transfer: [tileInstancesData, maskWordsData],
  };
}

export function materializePackedVectorBuffers(
  serialized: SerializableWorkerVectorBuffers | null,
): PackedVectorSceneBuffers | null {
  if (!serialized) return null;
  return {
    ...serialized,
    candidateLabels: [],
  };
}

export function materializePackedBitMaskBuffers(
  serialized: SerializableWorkerBitMaskBuffers | null,
): PackedBitMaskSceneBuffers | null {
  if (!serialized) return null;
  return serialized;
}

export type VideoFrameConsumptionOutcome =
  | "presented"
  | "stale"
  | "superseded"
  | "cancelled"
  | "send-failed"
  | "render-error"
  | "port-closed"
  | "retiring";

export interface VideoFrameOwnershipStats {
  readonly received: number;
  readonly closed: number;
  readonly transferred: number;
  readonly presented: number;
  readonly droppedStale: number;
  readonly droppedSuperseded: number;
  readonly droppedCancelled: number;
  readonly droppedSendFailed: number;
  readonly droppedRenderError: number;
  readonly droppedPortClosed: number;
  readonly droppedRetiring: number;
  readonly inFlightCount: number;
  readonly pendingCount: number;
  readonly liveEstimate: number;
}

export interface QueuedDirectVideoFrame {
  readonly requestId: number;
  readonly sourceIdentity: string;
  readonly generation: number;
  readonly frameIndex: number;
  readonly width: number;
  readonly height: number;
  readonly videoFrame: VideoFrame;
}

export interface VideoFrameEnqueueOutcome {
  readonly accepted: boolean;
  readonly outcome: "queued-pending" | "superseded-previous" | "dropped-stale" | "dropped-retiring";
  readonly supersededRequestId: number | null;
  readonly availableSlots: number;
}

export class BoundedVideoFrameSlotQueue {
  private inFlight: QueuedDirectVideoFrame | null = null;
  private pending: QueuedDirectVideoFrame | null = null;
  private closed = false;
  private activeSourceIdentity = "";
  private activeGeneration = 0;
  private received = 0;
  private closedCount = 0;
  private transferred = 0;
  private presented = 0;
  private droppedStale = 0;
  private droppedSuperseded = 0;
  private droppedCancelled = 0;
  private droppedSendFailed = 0;
  private droppedRenderError = 0;
  private droppedPortClosed = 0;
  private droppedRetiring = 0;

  private closeFrame(
    frame: VideoFrame,
    outcome: Exclude<VideoFrameConsumptionOutcome, "send-failed">,
  ): void {
    if (closeVideoFrameDeterministically(frame)) {
      this.closedCount += 1;
    }
    switch (outcome) {
      case "presented":
        this.presented += 1;
        break;
      case "stale":
        this.droppedStale += 1;
        break;
      case "superseded":
        this.droppedSuperseded += 1;
        break;
      case "cancelled":
        this.droppedCancelled += 1;
        break;
      case "render-error":
        this.droppedRenderError += 1;
        break;
      case "port-closed":
        this.droppedPortClosed += 1;
        break;
      case "retiring":
        this.droppedRetiring += 1;
        break;
      default: {
        const exhaustive: never = outcome;
        void exhaustive;
      }
    }
  }

  getAvailableSlots(): number {
    if (this.closed) return 0;
    const used = (this.inFlight ? 1 : 0) + (this.pending ? 1 : 0);
    return Math.max(0, WORKBENCH_RENDER_MAX_SLOT_CAPACITY - used);
  }

  hasInFlight(): boolean {
    return this.inFlight !== null;
  }

  hasPending(): boolean {
    return this.pending !== null;
  }

  peekInFlight(): QueuedDirectVideoFrame | null {
    return this.inFlight;
  }

  peekPending(): QueuedDirectVideoFrame | null {
    return this.pending;
  }

  setActiveTarget(sourceIdentity: string, generation: number): QueuedDirectVideoFrame | null {
    this.activeSourceIdentity = sourceIdentity;
    this.activeGeneration = generation;
    let droppedPending: QueuedDirectVideoFrame | null = null;
    if (
      this.pending &&
      (this.pending.sourceIdentity !== sourceIdentity || this.pending.generation < generation)
    ) {
      droppedPending = this.pending;
      this.pending = null;
      this.closeFrame(droppedPending.videoFrame, "stale");
    }
    return droppedPending;
  }

  enqueue(item: QueuedDirectVideoFrame): VideoFrameEnqueueOutcome {
    this.received += 1;
    if (this.closed) {
      this.closeFrame(item.videoFrame, "retiring");
      return {
        accepted: false,
        outcome: "dropped-retiring",
        supersededRequestId: null,
        availableSlots: 0,
      };
    }

    if (
      this.activeGeneration > 0 &&
      (item.generation < this.activeGeneration ||
        (item.generation === this.activeGeneration &&
          this.activeSourceIdentity !== "" &&
          item.sourceIdentity !== this.activeSourceIdentity))
    ) {
      this.closeFrame(item.videoFrame, "stale");
      return {
        accepted: false,
        outcome: "dropped-stale",
        supersededRequestId: null,
        availableSlots: this.getAvailableSlots(),
      };
    }

    if (this.pending) {
      if (item.generation < this.pending.generation) {
        this.closeFrame(item.videoFrame, "stale");
        return {
          accepted: false,
          outcome: "dropped-stale",
          supersededRequestId: null,
          availableSlots: this.getAvailableSlots(),
        };
      }
      const superseded = this.pending;
      this.pending = item;
      this.closeFrame(superseded.videoFrame, "superseded");
      return {
        accepted: true,
        outcome: "superseded-previous",
        supersededRequestId: superseded.requestId,
        availableSlots: this.getAvailableSlots(),
      };
    }

    this.pending = item;
    return {
      accepted: true,
      outcome: "queued-pending",
      supersededRequestId: null,
      availableSlots: this.getAvailableSlots(),
    };
  }

  promoteNextForSubmit(): QueuedDirectVideoFrame | null {
    if (this.closed || this.inFlight || !this.pending) return null;
    const next = this.pending;
    this.pending = null;
    this.inFlight = next;
    return next;
  }

  completeInFlight(
    requestId: number,
    outcome: Exclude<VideoFrameConsumptionOutcome, "send-failed">,
  ): boolean {
    if (!this.inFlight || this.inFlight.requestId !== requestId) return false;
    const finished = this.inFlight;
    this.inFlight = null;
    this.closeFrame(finished.videoFrame, outcome);
    return true;
  }

  cancelMatching(sourceIdentity: string, maxGenerationInclusive: number): number[] {
    const cancelledIds: number[] = [];
    if (
      this.pending &&
      this.pending.sourceIdentity === sourceIdentity &&
      this.pending.generation <= maxGenerationInclusive
    ) {
      const dropped = this.pending;
      this.pending = null;
      this.closeFrame(dropped.videoFrame, "cancelled");
      cancelledIds.push(dropped.requestId);
    }
    return cancelledIds;
  }

  drainAndClose(
    reason: "cancelled" | "port-closed" | "retiring" | "render-error",
    markClosed = reason === "retiring",
  ): number[] {
    if (markClosed) {
      this.closed = true;
    }
    const closedIds: number[] = [];
    if (this.pending) {
      const pending = this.pending;
      this.pending = null;
      this.closeFrame(pending.videoFrame, reason);
      closedIds.push(pending.requestId);
    }
    if (this.inFlight) {
      const inFlight = this.inFlight;
      this.inFlight = null;
      this.closeFrame(inFlight.videoFrame, reason);
      closedIds.push(inFlight.requestId);
    }
    return closedIds;
  }

  recordSenderTransferAttempt(succeeded: boolean): void {
    if (succeeded) {
      this.transferred += 1;
    } else {
      this.droppedSendFailed += 1;
    }
  }

  getStats(): VideoFrameOwnershipStats {
    const inFlightCount = this.inFlight ? 1 : 0;
    const pendingCount = this.pending ? 1 : 0;
    return {
      received: this.received,
      closed: this.closedCount,
      transferred: this.transferred,
      presented: this.presented,
      droppedStale: this.droppedStale,
      droppedSuperseded: this.droppedSuperseded,
      droppedCancelled: this.droppedCancelled,
      droppedSendFailed: this.droppedSendFailed,
      droppedRenderError: this.droppedRenderError,
      droppedPortClosed: this.droppedPortClosed,
      droppedRetiring: this.droppedRetiring,
      inFlightCount,
      pendingCount,
      liveEstimate: Math.max(0, this.received - this.closedCount),
    };
  }
}

export function safeTransferVideoFrame(
  postFn: (transfer: Transferable[]) => void,
  frame: VideoFrame,
): { readonly ok: boolean; readonly closedBySender: boolean } {
  try {
    postFn([frame as unknown as Transferable]);
    return { ok: true, closedBySender: false };
  } catch {
    const closedBySender = closeVideoFrameDeterministically(frame);
    return { ok: false, closedBySender };
  }
}

export interface DirectDecodePortBackpressureController {
  readonly availableCredits: number;
  readonly pendingCount: number;
  applyCredit(credits: number): void;
  enqueueOrSend(
    item: QueuedDirectVideoFrame,
    send: (frame: QueuedDirectVideoFrame) => boolean,
  ): {
    readonly sent: boolean;
    readonly queued: boolean;
    readonly closedBySender: boolean;
    readonly supersededRequestId: number | null;
  };
  flush(send: (frame: QueuedDirectVideoFrame) => boolean): number;
  cancelTarget(sourceIdentity: string, maxGenerationInclusive: number): number[];
  closeAll(): number[];
}

export function createDirectDecodePortBackpressureController(
  initialCredits = WORKBENCH_RENDER_MAX_SLOT_CAPACITY,
): DirectDecodePortBackpressureController {
  let credits = Math.max(0, Math.min(WORKBENCH_RENDER_MAX_SLOT_CAPACITY, initialCredits));
  let pending: QueuedDirectVideoFrame | null = null;
  let closed = false;

  const trySendItem = (
    item: QueuedDirectVideoFrame,
    send: (frame: QueuedDirectVideoFrame) => boolean,
  ): boolean => {
    credits = Math.max(0, credits - 1);
    const ok = send(item);
    if (!ok) {
      closeVideoFrameDeterministically(item.videoFrame);
      credits = Math.min(WORKBENCH_RENDER_MAX_SLOT_CAPACITY, credits + 1);
      return false;
    }
    return true;
  };

  return {
    get availableCredits() {
      return credits;
    },
    get pendingCount() {
      return pending ? 1 : 0;
    },
    applyCredit(nextCredits: number) {
      if (closed) return;
      credits = Math.max(0, Math.min(WORKBENCH_RENDER_MAX_SLOT_CAPACITY, nextCredits));
    },
    enqueueOrSend(item, send) {
      if (closed) {
        const closedBySender = closeVideoFrameDeterministically(item.videoFrame);
        return { sent: false, queued: false, closedBySender, supersededRequestId: null };
      }
      if (credits > 0 && !pending) {
        const sent = trySendItem(item, send);
        return { sent, queued: false, closedBySender: !sent, supersededRequestId: null };
      }
      if (pending) {
        if (item.generation < pending.generation) {
          const closedBySender = closeVideoFrameDeterministically(item.videoFrame);
          return { sent: false, queued: false, closedBySender, supersededRequestId: null };
        }
        const superseded = pending;
        pending = item;
        closeVideoFrameDeterministically(superseded.videoFrame);
        return {
          sent: false,
          queued: true,
          closedBySender: false,
          supersededRequestId: superseded.requestId,
        };
      }
      pending = item;
      return { sent: false, queued: true, closedBySender: false, supersededRequestId: null };
    },
    flush(send) {
      if (closed || credits <= 0 || !pending) return 0;
      const next = pending;
      pending = null;
      return trySendItem(next, send) ? 1 : 0;
    },
    cancelTarget(sourceIdentity, maxGenerationInclusive) {
      if (
        pending &&
        pending.sourceIdentity === sourceIdentity &&
        pending.generation <= maxGenerationInclusive
      ) {
        const dropped = pending;
        pending = null;
        closeVideoFrameDeterministically(dropped.videoFrame);
        return [dropped.requestId];
      }
      return [];
    },
    closeAll() {
      closed = true;
      credits = 0;
      if (!pending) return [];
      const dropped = pending;
      pending = null;
      closeVideoFrameDeterministically(dropped.videoFrame);
      return [dropped.requestId];
    },
  };
}

export type MainToRenderWorkerMessage =
  | {
      readonly kind: "init";
      readonly leaseGeneration: number;
      readonly domain: WorkbenchGpuDomain;
      readonly surfaceKind: "image" | "video";
      readonly canvas: OffscreenCanvas;
      readonly viewportBuffer: SharedArrayBuffer | null;
      readonly decodePort?: MessagePort;
    }
  | {
      readonly kind: "attach-decode-port";
      readonly leaseGeneration: number;
      readonly port: MessagePort;
    }
  | {
      readonly kind: "detach-decode-port";
      readonly leaseGeneration: number;
    }
  | {
      readonly kind: "set-target";
      readonly leaseGeneration: number;
      readonly target: PresentationTarget;
      readonly overlayOnly: boolean;
      readonly smoothing: boolean;
      readonly enhanceParams: MediaEnhanceFullParams;
    }
  | {
      readonly kind: "update-viewport";
      readonly leaseGeneration: number;
      readonly envelope: ViewportRevisionEnvelope;
    }
  | {
      readonly kind: "sync-overlay";
      readonly leaseGeneration: number;
      readonly envelope: OverlayRevisionEnvelope<SerializableWorkerOverlayPayload>;
    }
  | {
      readonly kind: "submit-image-frame";
      readonly leaseGeneration: number;
      readonly sourceIdentity: string;
      readonly generation: number;
      readonly frameIndex: number;
      readonly baseImage: ImageBitmap | null;
      readonly imageWidth: number;
      readonly imageHeight: number;
      readonly tiles: readonly SerializableWorkerTileEntry[];
      readonly rasterFrame: SerializableWorkerRasterFrame | null;
      readonly residentToken: string | number | null;
    }
  | {
      readonly kind: "invalidate-resident";
      readonly leaseGeneration: number;
      readonly sourceIdentity: string;
      readonly reason: string;
    }
  | {
      readonly kind: "prepare-hover";
      readonly leaseGeneration: number;
      readonly requestId: number;
      readonly target: PresentationTarget;
      readonly viewport: GpuViewportTransform;
    }
  | {
      readonly kind: "probe-hover";
      readonly leaseGeneration: number;
      readonly requestId: number;
      readonly target: PresentationTarget;
      readonly viewport: GpuViewportTransform;
      readonly cssX: number;
      readonly cssY: number;
    }
  | {
      readonly kind: "retire";
      readonly leaseGeneration: number;
      readonly reason: string;
    };

export type RenderWorkerToMainMessage =
  | {
      readonly kind: "ready";
      readonly leaseGeneration: number;
      readonly adapterInfo: WorkbenchGpuAdapterInfo;
      readonly hasTimestampQuery: boolean;
      readonly preferredFormat: GPUTextureFormat;
      readonly viewportTransport: ViewportTransportKind;
    }
  | {
      readonly kind: "unavailable";
      readonly leaseGeneration: number;
      readonly reason: string;
      readonly rejectedSoftwareAdapter: boolean;
    }
  | {
      readonly kind: "presented";
      readonly leaseGeneration: number;
      readonly confirmation: PresentationConfirmation;
      readonly mainSubmitMs: number;
      readonly gpuPassMs: number | null;
      readonly overlayOnly: boolean;
      readonly allocatedVramBytes: number;
      readonly presentedNewContentFrames: number;
      readonly rafIntervalMs: number | null;
    }
  | {
      readonly kind: "frame-failed";
      readonly leaseGeneration: number;
      readonly target: PresentationTarget;
      readonly reason: string;
    }
  | {
      readonly kind: "resident-invalidated";
      readonly leaseGeneration: number;
      readonly sourceIdentity: string;
      readonly residentToken: string | number | null;
      readonly generation?: number;
      readonly frameIndex?: number;
    }
  | {
      readonly kind: "hover-prepared";
      readonly leaseGeneration: number;
      readonly requestId: number;
      readonly ok: boolean;
    }
  | {
      readonly kind: "hover-probed";
      readonly leaseGeneration: number;
      readonly requestId: number;
      readonly annotationId: string | null;
      readonly rawPickId: number;
      readonly latencyMs: number;
    }
  | {
      readonly kind: "telemetry";
      readonly leaseGeneration: number;
      readonly accounting: GpuCoreAccountingSnapshot;
      readonly rafIntervalMs: number | null;
      readonly presentedNewContentFrames: number;
      readonly videoFrameStats: VideoFrameOwnershipStats;
    }
  | {
      readonly kind: "device-lost";
      readonly leaseGeneration: number;
      readonly reason: string;
      readonly retiredBytes: number;
      readonly videoFrameStats: VideoFrameOwnershipStats;
    }
  | {
      readonly kind: "retired";
      readonly leaseGeneration: number;
      readonly reason: string;
      readonly retiredBytes: number;
      readonly leakedVideoFrames: number;
      readonly videoFrameStats: VideoFrameOwnershipStats;
    };

export type DecodeWorkerToRenderWorkerMessage =
  | {
      readonly kind: "decoded-video-frame";
      readonly requestId: number;
      readonly sourceIdentity: string;
      readonly generation: number;
      readonly frameIndex: number;
      readonly width: number;
      readonly height: number;
      readonly videoFrame: VideoFrame;
    }
  | {
      readonly kind: "cancel-target";
      readonly sourceIdentity: string;
      readonly generation: number;
    };

export type RenderWorkerToDecodeWorkerMessage =
  | {
      readonly kind: "flow-credit";
      readonly availableSlots: number;
      readonly activeGeneration: number;
      readonly activeSourceIdentity: string;
    }
  | {
      readonly kind: "frame-consumed";
      readonly requestId: number;
      readonly generation: number;
      readonly frameIndex: number;
      readonly outcome: VideoFrameConsumptionOutcome;
    };

export interface WorkbenchRenderWorkerCapabilityScope {
  readonly window?: unknown;
  readonly Worker?: unknown;
  readonly OffscreenCanvas?: unknown;
  readonly HTMLCanvasElement?: { prototype?: { transferControlToOffscreen?: unknown } };
  readonly navigator?: { userAgent?: string };
}

export function canUseWorkbenchRenderWorker(
  scope: WorkbenchRenderWorkerCapabilityScope = globalThis as unknown as WorkbenchRenderWorkerCapabilityScope,
): boolean {
  const userAgent = scope.navigator?.userAgent ?? "";
  if (/jsdom/i.test(userAgent)) {
    return false;
  }
  return (
    typeof scope.window !== "undefined" &&
    typeof scope.Worker === "function" &&
    typeof scope.OffscreenCanvas === "function" &&
    typeof scope.HTMLCanvasElement?.prototype?.transferControlToOffscreen === "function"
  );
}
