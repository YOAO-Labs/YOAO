import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SceneTimelineFrameSummary } from "@/api/generated";
import type { TaskResponse } from "@/types";

const getTaskMock = vi.fn();
const getAnnotationsMock = vi.fn();
const probeClientTiffManifestMock = vi.fn();
const readClientTiffOverviewMock = vi.fn();

vi.mock("@/api/tasks", () => ({
  tasksApi: {
    get: (...args: unknown[]) => getTaskMock(...args),
    getAnnotations: (...args: unknown[]) => getAnnotationsMock(...args),
    getImagePyramid: vi.fn(),
  },
}));

vi.mock("@/api/originals", () => ({
  captureOriginalOwner: () => null,
}));

vi.mock("../../stage/clientTileFallback", () => ({
  isClientTiffCandidateUrl: (url: string | null | undefined) =>
    Boolean(url && /\.(?:tif|tiff)(?:$|[?#])/i.test(url)),
  probeClientTiffManifest: (...args: unknown[]) => probeClientTiffManifestMock(...args),
  readClientTiffOverview: (...args: unknown[]) => readClientTiffOverviewMock(...args),
}));

import { useImageSceneMediaAdapter } from "./useImageSceneMediaAdapter";

function createWrapper() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

describe("useImageSceneMediaAdapter", () => {
  const originalImage = globalThis.Image;

  beforeEach(() => {
    vi.clearAllMocks();
    getAnnotationsMock.mockResolvedValue([]);
  });

  afterEach(() => {
    globalThis.Image = originalImage;
  });

  it("buffers 16-bit scientific TIFF frames via worker probe and overview instead of HTML Image", async () => {
    const imageCtorSpy = vi.fn();
    globalThis.Image = imageCtorSpy as unknown as typeof Image;

    const tiffTask = {
      id: "task-tiff-1",
      dataset_item_id: "item-tiff-1",
      file_name: "scalar16.tif",
      file_url: "/files/scalar16.tif",
      storage_mode: "managed",
    } as unknown as TaskResponse;
    getTaskMock.mockResolvedValue(tiffTask);

    const probe = {
      manifest: {
        schema: "aap-image-pyramid/v1",
        generation: 0,
        sourceFingerprint: "item-tiff-1",
        normalizationVersion: "client-tiff/v1",
        width: 1024,
        height: 768,
        tileSize: 256,
        overlap: 0,
        format: "webp",
        levels: [{ level: 0, scaleFactor: 1, width: 1024, height: 768, columns: 4, rows: 3 }],
        overview: { width: 1024, height: 768, contentDigest: "client-tiff" },
      },
      scientific: {
        bandCount: 1,
        display: { kind: "scalar16", windowMin: 0, windowMax: 65535 },
      },
    };
    const samples = {
      kind: "scalar16",
      width: 1024,
      height: 768,
      data: new Uint16Array(4),
    };
    probeClientTiffManifestMock.mockResolvedValue(probe);
    readClientTiffOverviewMock.mockResolvedValue(samples);

    const { result } = renderHook(() => useImageSceneMediaAdapter(), {
      wrapper: createWrapper(),
    });
    const onBuffer = vi.fn();
    result.current.subscribeBufferUpdates(onBuffer);

    const summary = {
      frame_index: 1,
      state: "available",
      task_id: "task-tiff-1",
    } as SceneTimelineFrameSummary;

    await act(async () => {
      await result.current.prefetchFrame(summary, "task-tiff-0");
    });

    await waitFor(() => {
      expect(result.current.isBuffered(summary)).toBe(true);
    });

    expect(imageCtorSpy).not.toHaveBeenCalled();
    expect(probeClientTiffManifestMock).toHaveBeenCalledWith(
      "/files/scalar16.tif",
      "item-tiff-1",
      expect.any(AbortSignal),
    );
    expect(readClientTiffOverviewMock).toHaveBeenCalledWith(
      "/files/scalar16.tif",
      expect.any(AbortSignal),
    );
    expect(result.current.getBufferedTiff("task-tiff-1")).toEqual({
      url: "/files/scalar16.tif",
      probe,
      samples,
    });
    expect(onBuffer).toHaveBeenCalled();

    act(() => {
      result.current.clearWindow();
    });
    expect(result.current.isBuffered(summary)).toBe(false);
    expect(result.current.getBufferedTiff("task-tiff-1")).toBeNull();
  });

  it("buffers ordinary raster images via HTML Image when no original owner is active", async () => {
    class MockImage {
      decoding = "";
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      private _src = "";
      get src() {
        return this._src;
      }
      set src(value: string) {
        this._src = value;
        queueMicrotask(() => this.onload?.());
      }
    }
    globalThis.Image = MockImage as unknown as typeof Image;

    getTaskMock.mockResolvedValue({
      id: "task-jpg-1",
      dataset_item_id: "item-jpg-1",
      file_name: "frame_001.jpg",
      file_url: "/files/frame_001.jpg",
      storage_mode: "managed",
    } as unknown as TaskResponse);

    const { result } = renderHook(() => useImageSceneMediaAdapter(), {
      wrapper: createWrapper(),
    });
    const summary = {
      frame_index: 1,
      state: "available",
      task_id: "task-jpg-1",
    } as SceneTimelineFrameSummary;

    await act(async () => {
      await result.current.prefetchFrame(summary, "task-jpg-0");
    });

    await waitFor(() => {
      expect(result.current.isBuffered(summary)).toBe(true);
    });
    expect(result.current.getBufferedImage("task-jpg-1")?.src).toBe("/files/frame_001.jpg");
    expect(probeClientTiffManifestMock).not.toHaveBeenCalled();
  });
});
