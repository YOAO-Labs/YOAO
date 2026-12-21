import type { GpuMediaImageSource, GpuViewportTransform, WorkbenchGpuBackendKind } from "./schemas";

export interface PresentationTarget {
  readonly sourceIdentity: string;
  readonly generation: number;
  readonly frameIndex: number;
  readonly overlayRevision: number;
  readonly viewportRevision: number;
}

export type PresentationAdvanceReason =
  | "source-switch"
  | "seek"
  | "playback-toggle"
  | "domain-switch"
  | "device-rebuild"
  | "device-loss";

export interface DecodedFrameEnvelope<TSource = GpuMediaImageSource> {
  readonly sourceIdentity: string;
  readonly generation: number;
  readonly frameIndex: number;
  readonly width: number;
  readonly height: number;
  readonly source: TSource | null;
  readonly residentToken: string | number | null;
}

export interface OverlayRevisionEnvelope<TPayload = unknown> {
  readonly sourceIdentity: string;
  readonly generation: number;
  readonly frameIndex: number;
  readonly overlayRevision: number;
  readonly payload: TPayload;
}

export interface ViewportRevisionEnvelope {
  readonly sourceIdentity: string;
  readonly generation: number;
  readonly viewportRevision: number;
  readonly viewport: GpuViewportTransform;
  readonly imageWidth: number;
  readonly imageHeight: number;
}

export interface PresentationConfirmation extends PresentationTarget {
  readonly residentToken: string | number | null;
  readonly backend: WorkbenchGpuBackendKind;
  readonly presentedAtMs?: number;
}

export type ConfirmedEditableState =
  | {
      readonly kind: "waiting";
      readonly editable: false;
      readonly target: PresentationTarget;
      readonly reason: PresentationAdvanceReason | "initial" | "overlay-update" | "viewport-update";
    }
  | {
      readonly kind: "confirmed";
      readonly editable: true;
      readonly target: PresentationTarget;
      readonly confirmation: PresentationConfirmation;
    }
  | {
      readonly kind: "resident-invalidated";
      readonly editable: false;
      readonly target: PresentationTarget;
      readonly invalidatedToken: string | number | null;
    }
  | {
      readonly kind: "failed";
      readonly editable: false;
      readonly target: PresentationTarget;
      readonly reason: string;
    };

export interface ConfirmedPickSummary<THit = string> {
  readonly version: PresentationTarget;
  readonly resolveHit: (clientX: number, clientY: number, containerRect: DOMRect) => THit | null;
}

export interface ResidentBaseRecord {
  readonly sourceIdentity: string;
  readonly generation: number;
  readonly frameIndex: number;
  readonly residentToken: string | number;
}

export interface PresentationConfirmationHooks<THit = string> {
  readonly onPreciseFramePainted?: (frameIndex: number) => void;
  readonly onFramePresented?: (confirmation: PresentationConfirmation) => void;
  readonly pickSummary?: ConfirmedPickSummary<THit> | null;
}

export function isSamePresentationTarget(
  left: PresentationTarget | null | undefined,
  right: PresentationTarget | null | undefined,
): boolean {
  if (!left || !right) return false;
  return (
    left.sourceIdentity === right.sourceIdentity &&
    left.generation === right.generation &&
    left.frameIndex === right.frameIndex &&
    left.overlayRevision === right.overlayRevision &&
    left.viewportRevision === right.viewportRevision
  );
}

export function isSameBaseFrameIdentity(
  left: Pick<PresentationTarget, "sourceIdentity" | "generation" | "frameIndex"> | null | undefined,
  right:
    | Pick<PresentationTarget, "sourceIdentity" | "generation" | "frameIndex">
    | null
    | undefined,
): boolean {
  if (!left || !right) return false;
  return (
    left.sourceIdentity === right.sourceIdentity &&
    left.generation === right.generation &&
    left.frameIndex === right.frameIndex
  );
}

export function formatPresentationVersionKey(target: PresentationTarget): string {
  return `${target.sourceIdentity}|g${target.generation}|f${target.frameIndex}|o${target.overlayRevision}|v${target.viewportRevision}`;
}

export class ConfirmedPickSummaryStore<THit = string> {
  private current: ConfirmedPickSummary<THit> | null = null;

  publish(summary: ConfirmedPickSummary<THit> | null): void {
    this.current = summary;
  }

  invalidate(): void {
    this.current = null;
  }

  getForConfirmedState(state: ConfirmedEditableState): ConfirmedPickSummary<THit> | null {
    if (state.kind !== "confirmed" || !this.current) return null;
    if (!isSamePresentationTarget(this.current.version, state.confirmation)) return null;
    return this.current;
  }

  pickImmediateAtClient(
    state: ConfirmedEditableState,
    clientX: number,
    clientY: number,
    containerRect: DOMRect,
  ): THit | null {
    const summary = this.getForConfirmedState(state);
    if (!summary) return null;
    return summary.resolveHit(clientX, clientY, containerRect);
  }
}

export class FramePresentationController<THit = string> {
  private target: PresentationTarget;
  private editableState: ConfirmedEditableState;
  private residentBase: ResidentBaseRecord | null = null;
  private readonly invalidatedTokens = new Set<string | number>();
  private readonly pickStore = new ConfirmedPickSummaryStore<THit>();

  constructor(initial?: Partial<PresentationTarget>) {
    this.target = {
      sourceIdentity: initial?.sourceIdentity ?? "",
      generation: initial?.generation ?? 1,
      frameIndex: initial?.frameIndex ?? 0,
      overlayRevision: initial?.overlayRevision ?? 0,
      viewportRevision: initial?.viewportRevision ?? 0,
    };
    this.editableState = {
      kind: "waiting",
      editable: false,
      target: this.target,
      reason: "initial",
    };
  }

  getTarget(): PresentationTarget {
    return this.target;
  }

  getEditableState(): ConfirmedEditableState {
    return this.editableState;
  }

  getConfirmedVersion(): PresentationConfirmation | null {
    return this.editableState.kind === "confirmed" ? this.editableState.confirmation : null;
  }

  getResidentBase(): ResidentBaseRecord | null {
    return this.residentBase;
  }

  isEditable(): boolean {
    return this.editableState.kind === "confirmed";
  }

  isCacheValidForVersion(version: PresentationTarget | null | undefined): boolean {
    if (this.editableState.kind !== "confirmed") return false;
    return isSamePresentationTarget(this.editableState.confirmation, version);
  }

  advanceGeneration(params: {
    readonly sourceIdentity: string;
    readonly frameIndex: number;
    readonly reason: PresentationAdvanceReason;
    readonly overlayRevision?: number;
    readonly viewportRevision?: number;
  }): PresentationTarget {
    const nextGeneration = this.target.generation + 1;
    const nextTarget: PresentationTarget = {
      sourceIdentity: params.sourceIdentity,
      generation: nextGeneration,
      frameIndex: params.frameIndex,
      overlayRevision: params.overlayRevision ?? this.target.overlayRevision,
      viewportRevision: params.viewportRevision ?? this.target.viewportRevision,
    };
    this.target = nextTarget;
    this.residentBase = null;
    this.invalidatedTokens.clear();
    this.pickStore.invalidate();
    this.editableState = {
      kind: "waiting",
      editable: false,
      target: nextTarget,
      reason: params.reason,
    };
    return nextTarget;
  }

  updateViewport(viewportRevision?: number): PresentationTarget {
    const nextRevision = viewportRevision ?? this.target.viewportRevision + 1;
    if (nextRevision === this.target.viewportRevision) return this.target;
    const nextTarget: PresentationTarget = {
      ...this.target,
      viewportRevision: nextRevision,
    };
    this.target = nextTarget;
    this.pickStore.invalidate();
    if (this.residentBase && !isSameBaseFrameIdentity(this.residentBase, nextTarget)) {
      this.residentBase = null;
    }
    this.editableState = {
      kind: "waiting",
      editable: false,
      target: nextTarget,
      reason: "viewport-update",
    };
    return nextTarget;
  }

  updateOverlay(overlayRevision?: number): PresentationTarget {
    const nextRevision = overlayRevision ?? this.target.overlayRevision + 1;
    if (nextRevision === this.target.overlayRevision) return this.target;
    const nextTarget: PresentationTarget = {
      ...this.target,
      overlayRevision: nextRevision,
    };
    this.target = nextTarget;
    this.pickStore.invalidate();
    if (this.residentBase && !isSameBaseFrameIdentity(this.residentBase, nextTarget)) {
      this.residentBase = null;
    }
    this.editableState = {
      kind: "waiting",
      editable: false,
      target: nextTarget,
      reason: "overlay-update",
    };
    return nextTarget;
  }

  canReuseResidentBase(residentToken: string | number | null): boolean {
    if (residentToken === null || !this.residentBase) return false;
    if (this.invalidatedTokens.has(residentToken)) return false;
    return (
      this.residentBase.residentToken === residentToken &&
      isSameBaseFrameIdentity(this.residentBase, this.target)
    );
  }

  invalidateResident(): boolean {
    const prevToken = this.residentBase?.residentToken ?? null;
    if (prevToken !== null) {
      this.invalidatedTokens.add(prevToken);
    }
    this.residentBase = null;
    this.pickStore.invalidate();
    this.editableState = {
      kind: "resident-invalidated",
      editable: false,
      target: this.target,
      invalidatedToken: prevToken,
    };
    return prevToken !== null;
  }

  failTarget(target: PresentationTarget, reason: string): boolean {
    if (!isSamePresentationTarget(target, this.target)) return false;
    const prevToken = this.residentBase?.residentToken ?? null;
    if (prevToken !== null) {
      this.invalidatedTokens.add(prevToken);
    }
    this.residentBase = null;
    this.pickStore.invalidate();
    this.editableState = {
      kind: "failed",
      editable: false,
      target: this.target,
      reason,
    };
    return true;
  }

  handleDeviceLoss(reason: string): PresentationTarget {
    const nextTarget: PresentationTarget = {
      ...this.target,
      generation: this.target.generation + 1,
    };
    this.target = nextTarget;
    this.residentBase = null;
    this.invalidatedTokens.clear();
    this.pickStore.invalidate();
    this.editableState = {
      kind: "failed",
      editable: false,
      target: nextTarget,
      reason,
    };
    return nextTarget;
  }

  acceptConfirmation(
    confirmation: PresentationConfirmation,
    hooks?: PresentationConfirmationHooks<THit>,
  ): boolean {
    if (!isSamePresentationTarget(confirmation, this.target)) {
      return false;
    }
    if (
      confirmation.residentToken !== null &&
      this.invalidatedTokens.has(confirmation.residentToken)
    ) {
      return false;
    }
    this.editableState = {
      kind: "confirmed",
      editable: true,
      target: this.target,
      confirmation,
    };
    if (confirmation.residentToken !== null) {
      this.residentBase = {
        sourceIdentity: confirmation.sourceIdentity,
        generation: confirmation.generation,
        frameIndex: confirmation.frameIndex,
        residentToken: confirmation.residentToken,
      };
    }
    if (hooks?.pickSummary && isSamePresentationTarget(hooks.pickSummary.version, confirmation)) {
      this.pickStore.publish(hooks.pickSummary);
    } else if (hooks && "pickSummary" in hooks) {
      this.pickStore.invalidate();
    }
    hooks?.onPreciseFramePainted?.(confirmation.frameIndex);
    hooks?.onFramePresented?.(confirmation);
    return true;
  }

  publishPickSummary(summary: ConfirmedPickSummary<THit> | null): boolean {
    if (!summary) {
      this.pickStore.invalidate();
      return true;
    }
    if (
      this.editableState.kind !== "confirmed" ||
      !isSamePresentationTarget(summary.version, this.editableState.confirmation)
    ) {
      return false;
    }
    this.pickStore.publish(summary);
    return true;
  }

  pickImmediateAtClient(clientX: number, clientY: number, containerRect: DOMRect): THit | null {
    return this.pickStore.pickImmediateAtClient(
      this.editableState,
      clientX,
      clientY,
      containerRect,
    );
  }
}

export interface MatchedCompositeBundle<TSource = GpuMediaImageSource, TOverlay = unknown> {
  readonly target: PresentationTarget;
  readonly base:
    | { readonly kind: "decoded"; readonly frame: DecodedFrameEnvelope<TSource> }
    | { readonly kind: "resident"; readonly residentToken: string | number };
  readonly overlay: OverlayRevisionEnvelope<TOverlay>;
  readonly viewport: ViewportRevisionEnvelope;
}

export interface CompositorSubmitResult {
  readonly ok: boolean;
  readonly residentToken: string | number | null;
  readonly backend: WorkbenchGpuBackendKind;
  readonly presentedAtMs?: number;
}

export class FramePresentationCompositor<TSource = GpuMediaImageSource, TOverlay = unknown> {
  private activeTarget: PresentationTarget | null = null;
  private stagedFrame: DecodedFrameEnvelope<TSource> | null = null;
  private stagedOverlay: OverlayRevisionEnvelope<TOverlay> | null = null;
  private stagedViewport: ViewportRevisionEnvelope | null = null;
  private residentBase: ResidentBaseRecord | null = null;
  private deviceLost = false;
  private submitEpoch = 0;

  getActiveTarget(): PresentationTarget | null {
    return this.activeTarget;
  }

  getResidentBase(): ResidentBaseRecord | null {
    return this.residentBase;
  }

  isDeviceLost(): boolean {
    return this.deviceLost;
  }

  setTarget(target: PresentationTarget): void {
    const baseChanged = !isSameBaseFrameIdentity(this.activeTarget, target);
    this.activeTarget = target;
    this.deviceLost = false;
    if (baseChanged) {
      this.stagedFrame = null;
      if (!isSameBaseFrameIdentity(this.residentBase, target)) {
        this.residentBase = null;
      }
    }
    if (
      this.stagedOverlay &&
      (!isSameBaseFrameIdentity(this.stagedOverlay, target) ||
        this.stagedOverlay.overlayRevision !== target.overlayRevision)
    ) {
      this.stagedOverlay = null;
    }
    if (
      this.stagedViewport &&
      (this.stagedViewport.sourceIdentity !== target.sourceIdentity ||
        this.stagedViewport.generation !== target.generation ||
        this.stagedViewport.viewportRevision !== target.viewportRevision)
    ) {
      this.stagedViewport = null;
    }
  }

  stageDecodedFrame(frame: DecodedFrameEnvelope<TSource>): boolean {
    if (this.deviceLost || !this.activeTarget) return false;
    if (!isSameBaseFrameIdentity(frame, this.activeTarget)) return false;
    this.stagedFrame = frame;
    return true;
  }

  stageOverlay(overlay: OverlayRevisionEnvelope<TOverlay>): boolean {
    if (this.deviceLost || !this.activeTarget) return false;
    if (
      !isSameBaseFrameIdentity(overlay, this.activeTarget) ||
      overlay.overlayRevision !== this.activeTarget.overlayRevision
    ) {
      return false;
    }
    this.stagedOverlay = overlay;
    return true;
  }

  stageViewport(viewport: ViewportRevisionEnvelope): boolean {
    if (this.deviceLost || !this.activeTarget) return false;
    if (
      viewport.sourceIdentity !== this.activeTarget.sourceIdentity ||
      viewport.generation !== this.activeTarget.generation ||
      viewport.viewportRevision !== this.activeTarget.viewportRevision
    ) {
      return false;
    }
    this.stagedViewport = viewport;
    return true;
  }

  invalidateResident(): void {
    this.residentBase = null;
    this.stagedFrame = null;
    this.submitEpoch += 1;
  }

  markDeviceLost(): void {
    this.deviceLost = true;
    this.residentBase = null;
    this.stagedFrame = null;
    this.stagedOverlay = null;
    this.stagedViewport = null;
    this.submitEpoch += 1;
  }

  resolveMatchedBundle(): MatchedCompositeBundle<TSource, TOverlay> | null {
    if (this.deviceLost || !this.activeTarget) return null;
    const target = this.activeTarget;
    const overlay = this.stagedOverlay;
    const viewport = this.stagedViewport;
    if (
      !overlay ||
      !isSameBaseFrameIdentity(overlay, target) ||
      overlay.overlayRevision !== target.overlayRevision
    ) {
      return null;
    }
    if (
      !viewport ||
      viewport.sourceIdentity !== target.sourceIdentity ||
      viewport.generation !== target.generation ||
      viewport.viewportRevision !== target.viewportRevision
    ) {
      return null;
    }
    if (this.stagedFrame && isSameBaseFrameIdentity(this.stagedFrame, target)) {
      return {
        target,
        base: { kind: "decoded", frame: this.stagedFrame },
        overlay,
        viewport,
      };
    }
    if (this.residentBase && isSameBaseFrameIdentity(this.residentBase, target)) {
      return {
        target,
        base: { kind: "resident", residentToken: this.residentBase.residentToken },
        overlay,
        viewport,
      };
    }
    return null;
  }

  canCompositeActiveTarget(): boolean {
    return this.resolveMatchedBundle() !== null;
  }

  trySubmit(
    submitFn: (bundle: MatchedCompositeBundle<TSource, TOverlay>) => CompositorSubmitResult,
  ): PresentationConfirmation | null {
    const bundle = this.resolveMatchedBundle();
    if (!bundle) return null;
    const epochBefore = this.submitEpoch;
    const targetBefore = bundle.target;
    const result = submitFn(bundle);
    if (
      !result.ok ||
      this.deviceLost ||
      this.submitEpoch !== epochBefore ||
      !isSamePresentationTarget(this.activeTarget, targetBefore)
    ) {
      return null;
    }
    if (result.residentToken !== null) {
      this.residentBase = {
        sourceIdentity: targetBefore.sourceIdentity,
        generation: targetBefore.generation,
        frameIndex: targetBefore.frameIndex,
        residentToken: result.residentToken,
      };
    }
    this.stagedFrame = null;
    return {
      ...targetBefore,
      residentToken: result.residentToken,
      backend: result.backend,
      presentedAtMs: result.presentedAtMs,
    };
  }

  async trySubmitAsync(
    submitFn: (
      bundle: MatchedCompositeBundle<TSource, TOverlay>,
    ) => Promise<CompositorSubmitResult>,
  ): Promise<PresentationConfirmation | null> {
    const bundle = this.resolveMatchedBundle();
    if (!bundle) return null;
    const epochBefore = this.submitEpoch;
    const targetBefore = bundle.target;
    const result = await submitFn(bundle);
    if (
      !result.ok ||
      this.deviceLost ||
      this.submitEpoch !== epochBefore ||
      !isSamePresentationTarget(this.activeTarget, targetBefore)
    ) {
      return null;
    }
    if (result.residentToken !== null) {
      this.residentBase = {
        sourceIdentity: targetBefore.sourceIdentity,
        generation: targetBefore.generation,
        frameIndex: targetBefore.frameIndex,
        residentToken: result.residentToken,
      };
    }
    this.stagedFrame = null;
    return {
      ...targetBefore,
      residentToken: result.residentToken,
      backend: result.backend,
      presentedAtMs: result.presentedAtMs,
    };
  }
}
