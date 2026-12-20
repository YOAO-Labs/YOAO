import { useState } from "react";
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { server } from "@/mocks/server";
import { createTestUser, resetAuthUser, seedAuthUser } from "@/test/auth";
import { renderWithProviders } from "@/test/renderWithProviders";
import {
  computeClassMappingSummary,
  resolvePreviewClassMatch,
} from "./PreannotateClassMappingSummary";
import { PreannotateLivePreviewCard } from "./PreannotateLivePreviewCard";
import type { PreannotateScopeState } from "./PreannotateScopePicker";

const PROJECT_ID = "proj-preview-1";
const BACKEND_ID = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  seedAuthUser(createTestUser({ id: "u-admin", role: "super_admin" }));
});

afterEach(() => {
  cleanup();
  resetAuthUser();
});

describe("computeClassMappingSummary and resolvePreviewClassMatch", () => {
  it("classifies exact matches, alias matches, and unmatched model classes", () => {
    const summary = computeClassMappingSummary({
      modelClasses: [
        { index: 0, name: "person" },
        { index: 1, name: "automobile" },
        { index: 2, name: "umbrella" },
      ],
      selectedClassIdx: new Set(),
      projectClassesConfig: {
        person: { alias: null },
        car: { alias: "vehicle, automobile" },
      },
    });

    expect(summary).not.toBeNull();
    expect(summary?.exactCount).toBe(1);
    expect(summary?.aliasCount).toBe(1);
    expect(summary?.unmatchedCount).toBe(1);
    expect(summary?.byModelIndex.get(1)).toEqual({
      index: 1,
      modelClassName: "automobile",
      kind: "alias",
      projectClassName: "car",
    });

    const aliasResolved = resolvePreviewClassMatch("automobile", {
      car: { alias: "vehicle, automobile" },
    });
    expect(aliasResolved.kind).toBe("alias");
    expect(aliasResolved.projectClassName).toBe("car");
  });
});

describe("PreannotateLivePreviewCard", () => {
  it("cycles samples, sends transient config to predict-test, and filters locally on confidence threshold changes", async () => {
    const user = userEvent.setup();
    const capturedRequests: Array<{ taskId: string | null; body: Record<string, unknown> }> = [];

    server.use(
      http.get("*/api/v1/tasks/task-1", () =>
        HttpResponse.json({
          id: "task-1",
          display_id: "T-001",
          file_name: "road-01.jpg",
          file_type: "image",
          file_url: "https://example.test/road-01.jpg",
        }),
      ),
      http.get("*/api/v1/tasks/task-2", () =>
        HttpResponse.json({
          id: "task-2",
          display_id: "T-002",
          file_name: "road-02.jpg",
          file_type: "image",
          file_url: "https://example.test/road-02.jpg",
        }),
      ),
      http.post(
        `*/api/v1/projects/${PROJECT_ID}/ml-backends/${BACKEND_ID}/predict-test`,
        async ({ request }) => {
          const url = new URL(request.url);
          const body = (await request.json()) as Record<string, unknown>;
          capturedRequests.push({ taskId: url.searchParams.get("task_id"), body });
          return HttpResponse.json({
            wall_time_ms: 95,
            frame_index: null,
            results: [
              {
                task_id: url.searchParams.get("task_id"),
                result: [],
                score: 0.92,
                inference_time_ms: 64,
                model_version: "yolo11s",
                cache_hit: true,
                normalized_items: [
                  {
                    type: "rectanglelabels",
                    class_name: "automobile",
                    confidence: 0.92,
                    geometry: { type: "bbox", x: 0.1, y: 0.2, w: 0.3, h: 0.4 },
                  },
                  {
                    type: "rectanglelabels",
                    class_name: "umbrella",
                    confidence: 0.35,
                    geometry: { type: "bbox", x: 0.5, y: 0.5, w: 0.2, h: 0.2 },
                  },
                ],
              },
            ],
          });
        },
      ),
    );

    const scope: PreannotateScopeState = {
      batches: {
        "batch-1": { kind: "tasks", taskIds: new Set(["task-1", "task-2"]) },
      },
      unbatchedTaskIds: new Set(),
    };

    const classMappingSummary = computeClassMappingSummary({
      modelClasses: [
        { index: 0, name: "automobile" },
        { index: 1, name: "umbrella" },
      ],
      selectedClassIdx: new Set(),
      projectClassesConfig: {
        car: { alias: "automobile" },
      },
    });

    const baseProps = {
      projectId: PROJECT_ID,
      backendId: BACKEND_ID,
      scope,
      scopeSelected: true,
      scopeSummary: {
        wholeBatchCount: 0,
        explicitTaskCount: 2,
        estimatedTotalTasks: 2,
        requestSliceCount: 1,
      },
      isVideo: false,
      executionUnit: "frame" as const,
      isMultiStageSavedPipeline: false,
      predictMode: "skip_predicted" as const,
      onPredictModeChange: vi.fn(),
      maxConcurrency: 4,
      projectClassesConfig: { car: { alias: "automobile" } },
      classMappingSummary,
      liveConfidenceThreshold: 0.25,
      nonConfidenceConfigSignature: "sig-v1",
      buildPredictTestPayload: () => ({
        model_id: "yolo11",
        task: "detect",
        model_variants: { size: "s" },
        params: { confidence: 0.25 },
      }),
      canRun: true,
      submitting: false,
      onRun: vi.fn(),
    };

    function Harness() {
      const [threshold, setThreshold] = useState(0.25);
      const [sig, setSig] = useState("sig-v1");
      return (
        <>
          <button
            type="button"
            onClick={() => {
              setThreshold(0.7);
              setSig("sig-v2");
            }}
          >
            raise-threshold
          </button>
          <PreannotateLivePreviewCard
            {...baseProps}
            liveConfidenceThreshold={threshold}
            nonConfidenceConfigSignature={sig}
          />
        </>
      );
    }

    renderWithProviders(<Harness />);

    expect(await screen.findByText("road-01.jpg")).toBeInTheDocument();
    expect(screen.getByText("1 / 2")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "试跑单张" }));

    await waitFor(() => {
      expect(screen.getByText("显示 2 / 总检出 2")).toBeInTheDocument();
    });
    expect(screen.getByText("64 ms")).toBeInTheDocument();
    expect(screen.getByText("热缓存")).toBeInTheDocument();
    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0]).toEqual({
      taskId: "task-1",
      body: {
        model_id: "yolo11",
        task: "detect",
        model_variants: { size: "s" },
        params: { confidence: 0.25 },
      },
    });

    await user.click(screen.getByRole("button", { name: "raise-threshold" }));

    expect(screen.getByText("显示 1 / 总检出 2")).toBeInTheDocument();
    expect(screen.getByText(/模型或非阈值参数已变更/)).toBeInTheDocument();
    expect(capturedRequests).toHaveLength(1);

    await user.click(screen.getByRole("button", { name: "换一张" }));
    expect(await screen.findByText("road-02.jpg")).toBeInTheDocument();
    expect(screen.getByText("2 / 2")).toBeInTheDocument();
  });

  it("offers quick first-frame preview and explicit full-video test in video tracking mode", async () => {
    const user = userEvent.setup();
    const sentPayloads: Array<Record<string, unknown>> = [];

    server.use(
      http.get("*/api/v1/tasks/video-1", () =>
        HttpResponse.json({
          id: "video-1",
          display_id: "V-001",
          file_name: "clip-01.mp4",
          file_type: "video",
        }),
      ),
      http.get("*/api/v1/tasks/video-1/video/frames/0", () =>
        HttpResponse.json({ status: "ready", url: "https://example.test/frame-0.jpg" }),
      ),
      http.post(
        `*/api/v1/projects/${PROJECT_ID}/ml-backends/${BACKEND_ID}/predict-test`,
        async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          sentPayloads.push(body);
          if (body.frame_index === 0) {
            return HttpResponse.json({ wall_time_ms: 120, frame_index: 0, results: [] });
          }
          return HttpResponse.json({
            frame_index: null,
            results: [
              {
                task_id: "video-1",
                normalized_items: [0, 7].map((frame_index) => ({
                  class_name: "car",
                  geometry: {
                    type: "video_track_bbox",
                    track_id: `trk_${frame_index}`,
                    keyframes: [
                      {
                        frame_index,
                        bbox: { x: frame_index === 0 ? 0.1 : 0.6, y: 0.2, w: 0.3, h: 0.4 },
                        source: "prediction",
                      },
                    ],
                  },
                })),
              },
            ],
          });
        },
      ),
    );

    renderWithProviders(
      <PreannotateLivePreviewCard
        projectId={PROJECT_ID}
        backendId={BACKEND_ID}
        scope={{
          batches: { b1: { kind: "tasks", taskIds: new Set(["video-1"]) } },
          unbatchedTaskIds: new Set(),
        }}
        scopeSelected
        scopeSummary={{
          wholeBatchCount: 0,
          explicitTaskCount: 1,
          estimatedTotalTasks: 1,
          requestSliceCount: 1,
        }}
        isVideo
        executionUnit="video"
        isMultiStageSavedPipeline={false}
        predictMode="skip_predicted"
        onPredictModeChange={vi.fn()}
        maxConcurrency={null}
        projectClassesConfig={undefined}
        classMappingSummary={null}
        liveConfidenceThreshold={null}
        nonConfidenceConfigSignature="vid-1"
        buildPredictTestPayload={(opts) => ({
          model_id: "bytetrack",
          ...(opts.frameIndex !== undefined ? { frame_index: opts.frameIndex } : {}),
        })}
        canRun
        submitting={false}
        onRun={vi.fn()}
      />,
    );

    expect(await screen.findByText("clip-01.mp4")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "整段追踪试跑" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "试跑首帧看检出" }));
    expect(await screen.findByText("显示 0 / 总检出 0")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "整段追踪试跑" }));
    expect(await screen.findByText("显示 2 / 总检出 2")).toBeInTheDocument();
    expect(sentPayloads).toEqual([
      { model_id: "bytetrack", frame_index: 0 },
      { model_id: "bytetrack" },
    ]);
    const rect = screen.getByLabelText("试跑检出叠加（1 项）").querySelector("rect");
    expect(rect).toHaveAttribute("x", "0.1");
    expect(rect).toHaveAttribute("y", "0.2");
    expect(rect).toHaveAttribute("width", "0.3");
    expect(rect).toHaveAttribute("height", "0.4");
  });

  it("lets users switch write policy and multi-slice concurrency in the right rail", async () => {
    const user = userEvent.setup();
    const onPredictModeChange = vi.fn();
    const onConcurrencyChange = vi.fn();
    const onLastWinsChange = vi.fn();

    renderWithProviders(
      <PreannotateLivePreviewCard
        projectId={PROJECT_ID}
        backendId={BACKEND_ID}
        scope={{ batches: {}, unbatchedTaskIds: new Set() }}
        scopeSelected
        scopeSummary={{
          wholeBatchCount: 2,
          explicitTaskCount: 0,
          estimatedTotalTasks: 40,
          requestSliceCount: 2,
        }}
        isVideo={false}
        executionUnit="frame"
        isMultiStageSavedPipeline={false}
        predictMode="skip_predicted"
        onPredictModeChange={onPredictModeChange}
        concurrency="serial"
        onConcurrencyChange={onConcurrencyChange}
        conflictResolution={{
          conflictKeys: ["plate_text"],
          lastWins: false,
          onLastWinsChange,
        }}
        maxConcurrency={4}
        projectClassesConfig={undefined}
        classMappingSummary={null}
        liveConfidenceThreshold={null}
        nonConfidenceConfigSignature="sig-policy"
        buildPredictTestPayload={() => null}
        canRun
        submitting={false}
        onRun={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("radio", { name: "覆盖已有预测" }));
    expect(onPredictModeChange).toHaveBeenCalledWith("overwrite");

    await user.click(screen.getByRole("radio", { name: "追加新预测" }));
    expect(onPredictModeChange).toHaveBeenCalledWith("append");

    await user.click(screen.getByRole("radio", { name: "并行入队" }));
    expect(onConcurrencyChange).toHaveBeenCalledWith("parallel");

    await user.click(screen.getByRole("checkbox", { name: "多阶段同名属性键允许末位覆盖" }));
    expect(onLastWinsChange).toHaveBeenCalledWith(true);
  });
});
