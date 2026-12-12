import type { PointMaskSelection } from "./PointCloudScene";

interface PointMaskBrushStrokeOptions {
  readonly subtract: boolean;
  readonly initialIndices: readonly number[] | null;
  readonly sample: (
    x: number,
    y: number,
    signal: AbortSignal,
  ) => Promise<PointMaskSelection | null>;
  readonly onPreview: (indices: readonly number[] | null) => void;
}

export class PointMaskBrushStroke {
  private readonly controller = new AbortController();
  private readonly indices = new Set<number>();
  private readonly preview: Set<number>;
  private selection: PointMaskSelection | null = null;
  private pending = Promise.resolve();
  private error: { cause: unknown } | null = null;
  private finishing = false;

  constructor(private readonly options: PointMaskBrushStrokeOptions) {
    this.preview = new Set(options.initialIndices);
  }

  get subtract(): boolean {
    return this.options.subtract;
  }

  append(x: number, y: number): void {
    const { signal } = this.controller;
    if (this.finishing || signal.aborted) return;
    this.pending = this.pending
      .then(async () => {
        if (signal.aborted) return;
        const selected = await this.options.sample(x, y, signal);
        if (signal.aborted || !selected) return;
        this.selection = selected;
        for (const index of selected.pointIndices) {
          this.indices.add(index);
          if (this.subtract) this.preview.delete(index);
          else this.preview.add(index);
        }
        this.options.onPreview(Array.from(this.preview));
      })
      .catch((cause: unknown) => {
        if (signal.aborted) return;
        this.error = { cause };
        this.cancel();
      });
  }

  async finish(): Promise<PointMaskSelection | null> {
    this.finishing = true;
    await this.pending;
    if (this.error) throw this.error.cause;
    if (this.controller.signal.aborted || !this.selection || this.indices.size === 0) return null;
    return {
      ...this.selection,
      pointIndices: Array.from(this.indices).sort((a, b) => a - b),
    };
  }

  cancel(): void {
    if (this.controller.signal.aborted) return;
    this.controller.abort();
    this.options.onPreview(this.options.initialIndices);
  }
}
