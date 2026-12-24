import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InteractiveAnnotateResponse } from "@/api/ml-backends";
import type { JsonSchemaObject } from "../components/SchemaForm";
import { filterInteractiveParamsSchema, resolveInteractiveParamsValue } from "./interactiveParams";
import { useInteractiveAI, type InteractiveTransport } from "./useInteractiveAI";

const MODEL_PARAMS_SCHEMA: JsonSchemaObject = {
  type: "object",
  properties: {
    score_threshold: { type: "number", minimum: 0, maximum: 1, default: 0.5 },
    simplify_tolerance: { type: "number", minimum: 0, maximum: 10, default: 1.5 },
    refine_holes: { type: "boolean", default: false },
  },
};

function okResponse(): InteractiveAnnotateResponse {
  return {
    result: [
      {
        type: "polygonlabels",
        value: {
          points: [
            [0.1, 0.1],
            [0.4, 0.1],
            [0.4, 0.4],
          ],
          polygonlabels: ["car"],
        },
        score: 0.9,
      },
    ],
    score: 0.9,
    inference_time_ms: 12,
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("useInteractiveAI requestContextDefaults param forwarding", () => {
  it("forwards custom schema params and variants on point prompts and busts cache when a param changes", async () => {
    vi.useFakeTimers();
    const sentContexts: Record<string, unknown>[] = [];
    const transport: InteractiveTransport = async ({ context }) => {
      sentContexts.push(context);
      return okResponse();
    };

    const schema = filterInteractiveParamsSchema(MODEL_PARAMS_SCHEMA, {
      omitScoreThreshold: false,
    });
    const initialDefaults = {
      ...resolveInteractiveParamsValue(schema, { simplify_tolerance: 2.5, refine_holes: true }),
      model_variants: { size: "large" },
      model_id: "sam-interactive",
      output_geometry: "polygon",
    };

    const { result, rerender } = renderHook(
      ({ defaults }: { defaults: Record<string, unknown> }) =>
        useInteractiveAI({
          projectId: "proj-1",
          taskId: "task-1",
          mlBackendId: "backend-1",
          transport,
          requestContextDefaults: defaults,
        }),
      { initialProps: { defaults: initialDefaults } },
    );

    act(() => {
      result.current.runPoint([0.5, 0.5], 1);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    expect(sentContexts).toHaveLength(1);
    expect(sentContexts[0]).toMatchObject({
      type: "point",
      model_id: "sam-interactive",
      model_variants: { size: "large" },
      score_threshold: 0.5,
      simplify_tolerance: 2.5,
      refine_holes: true,
      output_geometry: "polygon",
    });

    act(() => {
      result.current.cancel();
    });
    rerender({
      defaults: {
        ...resolveInteractiveParamsValue(schema, { simplify_tolerance: 4.0, refine_holes: false }),
        model_variants: { size: "large" },
        model_id: "sam-interactive",
        output_geometry: "polygon",
      },
    });

    act(() => {
      result.current.runPoint([0.5, 0.5], 1);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    expect(sentContexts).toHaveLength(2);
    expect(sentContexts[1]).toMatchObject({
      simplify_tolerance: 4.0,
      refine_holes: false,
    });
  });

  it("keeps exemplar score_threshold owned by exemplarThreshold while forwarding updated custom params on reruns", async () => {
    vi.useFakeTimers();
    const sentContexts: Record<string, unknown>[] = [];
    const transport: InteractiveTransport = async ({ context }) => {
      sentContexts.push(context);
      return okResponse();
    };

    const exemplarSchema = filterInteractiveParamsSchema(MODEL_PARAMS_SCHEMA, {
      omitScoreThreshold: true,
    });

    const { result, rerender } = renderHook(
      ({ saved }: { saved: Record<string, unknown> }) =>
        useInteractiveAI({
          projectId: "proj-1",
          taskId: "task-1",
          mlBackendId: "backend-1",
          transport,
          requestContextDefaults: {
            ...resolveInteractiveParamsValue(exemplarSchema, saved),
            model_id: "sam-exemplar",
            output_geometry: "polygon",
          },
        }),
      {
        initialProps: {
          saved: { score_threshold: 0.9, simplify_tolerance: 2.0, refine_holes: true },
        },
      },
    );

    await act(async () => {
      result.current.runExemplar([0.1, 0.1, 0.3, 0.3], 1, "mask");
    });

    expect(sentContexts).toHaveLength(1);
    expect(sentContexts[0]).toMatchObject({
      type: "exemplar",
      simplify_tolerance: 2.0,
      refine_holes: true,
    });
    expect(sentContexts[0]).not.toHaveProperty("score_threshold");

    rerender({
      saved: { score_threshold: 0.9, simplify_tolerance: 3.5, refine_holes: false },
    });

    act(() => {
      result.current.setExemplarThreshold(0.7);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });

    expect(sentContexts).toHaveLength(2);
    expect(sentContexts[1]).toMatchObject({
      type: "exemplar",
      score_threshold: 0.7,
      simplify_tolerance: 3.5,
      refine_holes: false,
    });

    act(() => {
      result.current.setExemplarThreshold(null);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });

    expect(sentContexts).toHaveLength(3);
    expect(sentContexts[2]).toMatchObject({
      type: "exemplar",
      simplify_tolerance: 3.5,
      refine_holes: false,
    });
    expect(sentContexts[2]).not.toHaveProperty("score_threshold");
  });

  it("strips score_threshold from requestContextDefaults on initial exemplar dispatch and reset even if defaults contain score_threshold", async () => {
    vi.useFakeTimers();
    const sentContexts: Record<string, unknown>[] = [];
    const transport: InteractiveTransport = async ({ context }) => {
      sentContexts.push(context);
      return okResponse();
    };

    const { result, rerender } = renderHook(
      ({ simplify }: { simplify: number }) =>
        useInteractiveAI({
          projectId: "proj-1",
          taskId: "task-1",
          mlBackendId: "backend-1",
          transport,
          requestContextDefaults: {
            score_threshold: 0.85,
            simplify_tolerance: simplify,
            model_id: "sam-exemplar",
            output_geometry: "polygon",
          },
        }),
      { initialProps: { simplify: 1.5 } },
    );

    await act(async () => {
      result.current.runExemplar([0.1, 0.1, 0.3, 0.3], 1, "mask");
    });

    expect(sentContexts).toHaveLength(1);
    expect(sentContexts[0]).not.toHaveProperty("score_threshold");
    expect(sentContexts[0]).toMatchObject({ type: "exemplar", simplify_tolerance: 1.5 });

    rerender({ simplify: 2.5 });
    act(() => {
      result.current.setExemplarThreshold(0.7);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(sentContexts).toHaveLength(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });

    expect(sentContexts).toHaveLength(2);
    expect(sentContexts[1]).toMatchObject({
      type: "exemplar",
      score_threshold: 0.7,
      simplify_tolerance: 2.5,
    });

    act(() => {
      result.current.setExemplarThreshold(null);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(sentContexts).toHaveLength(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });

    expect(sentContexts).toHaveLength(3);
    expect(sentContexts[2]).toMatchObject({
      type: "exemplar",
      simplify_tolerance: 2.5,
    });
    expect(sentContexts[2]).not.toHaveProperty("score_threshold");
  });

  it("drops late responses, clears candidates, cache, retry state, and mask_input when sessionGeneration bumps even with identical prompt and model", async () => {
    let resolveFirst!: (resp: InteractiveAnnotateResponse) => void;
    let rejectSecond!: (err: Error) => void;
    const sentContexts: Record<string, unknown>[] = [];
    const transport: InteractiveTransport = ({ context }) => {
      sentContexts.push(context);
      if (sentContexts.length === 1) {
        return new Promise<InteractiveAnnotateResponse>((resolve) => {
          resolveFirst = resolve;
        });
      }
      if (sentContexts.length === 2) {
        return new Promise<InteractiveAnnotateResponse>((_resolve, reject) => {
          rejectSecond = reject;
        });
      }
      return Promise.resolve({
        ...okResponse(),
        mask_input_next: "session-mask-gen-3",
      });
    };

    const defaults = {
      model_id: "sam3-interactive-seg",
      output_geometry: "polygon",
      simplify_tolerance: 1.5,
    };

    const { result, rerender } = renderHook(
      ({ sessionGeneration }: { sessionGeneration: number }) =>
        useInteractiveAI({
          projectId: "proj-1",
          taskId: "task-1",
          mlBackendId: "backend-1",
          transport,
          sessionGeneration,
          requestContextDefaults: defaults,
        }),
      { initialProps: { sessionGeneration: 0 } },
    );

    act(() => {
      result.current.runBbox([0.1, 0.1, 0.5, 0.5]);
    });
    expect(result.current.isRunning).toBe(true);

    rerender({ sessionGeneration: 1 });
    expect(result.current.isRunning).toBe(false);
    expect(result.current.candidates).toEqual([]);

    await act(async () => {
      resolveFirst({
        ...okResponse(),
        mask_input_next: "stale-mask-from-gen-0",
      });
    });
    expect(result.current.candidates).toEqual([]);
    expect(result.current.canAcceptCandidates).toBe(false);

    act(() => {
      result.current.runBbox([0.1, 0.1, 0.5, 0.5]);
    });
    expect(sentContexts).toHaveLength(2);
    expect(sentContexts[1]).not.toHaveProperty("mask_input");

    rerender({ sessionGeneration: 2 });
    await act(async () => {
      rejectSecond(new Error("late failure from gen 1"));
    });
    expect(result.current.error).toBeNull();
    expect(result.current.canRetry).toBe(false);

    await act(async () => {
      result.current.runBbox([0.1, 0.1, 0.5, 0.5]);
    });
    expect(sentContexts).toHaveLength(3);
    expect(result.current.candidates).toHaveLength(1);

    rerender({ sessionGeneration: 3 });
    expect(result.current.candidates).toEqual([]);
    expect(result.current.canAcceptCandidates).toBe(false);

    await act(async () => {
      result.current.runBbox([0.1, 0.1, 0.5, 0.5]);
    });
    expect(sentContexts).toHaveLength(4);
    expect(sentContexts[3]).not.toHaveProperty("mask_input");
  });
});
