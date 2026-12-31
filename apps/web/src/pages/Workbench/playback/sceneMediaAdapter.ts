import type { SceneTimelineFrameSummary } from "@yoao/api-types";

export interface SceneMediaAdapter {
  syncWindow(
    summaries: readonly SceneTimelineFrameSummary[],
    activeTaskId: string,
    options: { playbackActive: boolean },
  ): void;
  prefetchFrame(summary: SceneTimelineFrameSummary, activeTaskId: string): Promise<void>;
  isBuffered(summary: SceneTimelineFrameSummary): boolean;
  subscribeBufferUpdates(listener: () => void): () => void;
  clearWindow(): void;
}
