export const POINT_CLOUD_RENDER_MAIN = 1 << 0;
export const POINT_CLOUD_RENDER_TRI = 1 << 1;
export const POINT_CLOUD_RENDER_ALL = POINT_CLOUD_RENDER_MAIN | POINT_CLOUD_RENDER_TRI;

export interface PointCloudRenderPlan {
  renderMain: boolean;
  renderTri: boolean;
  mainDirty: boolean;
  triDirty: boolean;
}

export function resolvePointCloudRenderPlan(
  dirtyMask: number,
  controlsChanged: boolean,
  options: { partialComposite?: boolean } = {},
): PointCloudRenderPlan {
  const mainDirty = (dirtyMask & POINT_CLOUD_RENDER_MAIN) !== 0 || controlsChanged;
  const triDirty = (dirtyMask & POINT_CLOUD_RENDER_TRI) !== 0;
  if (options.partialComposite) {
    return {
      renderMain: mainDirty,
      renderTri: triDirty,
      mainDirty,
      triDirty,
    };
  }
  const anyDirty = mainDirty || triDirty;
  return {
    renderMain: anyDirty,
    renderTri: anyDirty,
    mainDirty,
    triDirty,
  };
}

type RequestFrame = (callback: FrameRequestCallback) => number;
type CancelFrame = (handle: number) => void;

export class PointCloudRenderScheduler {
  private frameHandle = 0;
  private dirtyMask = 0;
  private disposed = false;
  private paused = false;

  constructor(
    private readonly render: (dirtyMask: number) => boolean | void,
    private readonly requestFrame: RequestFrame = window.requestAnimationFrame.bind(window),
    private readonly cancelFrame: CancelFrame = window.cancelAnimationFrame.bind(window),
  ) {}

  setPaused(paused: boolean): void {
    if (this.disposed || this.paused === paused) return;
    this.paused = paused;
    if (paused) {
      if (this.frameHandle !== 0) {
        this.cancelFrame(this.frameHandle);
        this.frameHandle = 0;
      }
      return;
    }
    if (this.dirtyMask !== 0 && this.frameHandle === 0) {
      this.frameHandle = this.requestFrame(this.flush);
    }
  }

  invalidate(mask = POINT_CLOUD_RENDER_ALL): void {
    if (this.disposed) return;
    this.dirtyMask |= mask;
    if (this.paused || this.frameHandle !== 0) return;
    this.frameHandle = this.requestFrame(this.flush);
  }

  dispose(): void {
    this.disposed = true;
    this.paused = false;
    this.dirtyMask = 0;
    if (this.frameHandle !== 0) this.cancelFrame(this.frameHandle);
    this.frameHandle = 0;
  }

  private readonly flush: FrameRequestCallback = () => {
    this.frameHandle = 0;
    if (this.disposed || this.paused) return;
    const dirtyMask = this.dirtyMask;
    this.dirtyMask = 0;
    const keepRendering = this.render(dirtyMask) === true;
    if (keepRendering) this.invalidate(POINT_CLOUD_RENDER_MAIN);
  };
}
