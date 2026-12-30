import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PluginUiProposalCommitResponse } from "@/api/pluginUi";
import { useCreateAnnotation, useDeleteAnnotation, useUpdateAnnotation } from "@/hooks/useTasks";
import { useAuthStore } from "@/stores/authStore";
import * as offlineQueue from "../offlineQueue";
import { useWorkbenchAnnotationHistory } from "./useWorkbenchHistoryAndAttributes";

const taskId = "task-1";
const userId = "user-1";
const annotationId = "annotation-1";
const annotationQueryKey = ["annotations", taskId] as const;
const annotationPath = `/api/v1/tasks/${taskId}/annotations/${annotationId}`;
const fetchMock = vi.fn<typeof fetch>();
const initialAuth = useAuthStore.getState();
const before = { reviewer: "unassigned" };
const after = { reviewer: "unassigned", status: "checked" };

function annotation(
  version: number | undefined,
  attributes: Record<string, string>,
  id = annotationId,
) {
  return {
    id,
    task_id: taskId,
    user_id: userId,
    project_id: null,
    source: "manual",
    annotation_type: "bbox",
    class_name: "vehicle",
    geometry: { type: "bbox" as const, x: 0.1, y: 0.1, w: 0.2, h: 0.2 },
    confidence: null,
    parent_annotation_id: null,
    parent_prediction_id: null,
    lead_time: null,
    is_active: true,
    ground_truth: false,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: null,
    attributes,
    version,
  };
}

const replayedReceipt: PluginUiProposalCommitResponse = {
  kind: "patch_selected_attributes",
  replayed: true,
  updated_annotation: annotation(11, after),
  before_attributes: before,
  after_attributes: after,
  previous_version: 10,
  result_version: 11,
};

function setup() {
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: 1, retryDelay: 0 } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const annotationsRef = { current: [] };
  const latestAnnotationQueryKey = { current: annotationQueryKey };
  const hook = renderHook(
    () =>
      useWorkbenchAnnotationHistory({
        taskId,
        meUserId: userId,
        annotationSegmentId: null,
        annotationQueryKey,
        latestAnnotationQueryKey,
        annotationsRef,
        createAnnotation: useCreateAnnotation(taskId),
        deleteAnnotationMut: useDeleteAnnotation(taskId),
        updateAnnotationMut: useUpdateAnnotation(taskId),
      }),
    { wrapper },
  );
  return { ...hook, queryClient };
}

function sentPatches() {
  return fetchMock.mock.calls.map(([path, init]) => ({
    path,
    method: init?.method,
    version: new Headers(init?.headers).get("If-Match"),
    payload: JSON.parse(String(init?.body)),
  }));
}

beforeEach(() => {
  localStorage.setItem("token", "test-token");
  useAuthStore.setState({
    token: "test-token",
    sessionId: "session-1",
    user: { id: userId } as never,
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  sessionStorage.removeItem(`wb:hist:${userId}:${taskId}`);
  useAuthStore.setState(initialAuth);
  localStorage.removeItem("token");
  fetchMock.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("uses the proposal receipt and successive PATCH receipts for undo, redo, and undo", async () => {
  const { result } = setup();
  fetchMock
    .mockResolvedValueOnce(Response.json(annotation(17, before)))
    .mockResolvedValueOnce(Response.json(annotation(29, after)))
    .mockResolvedValueOnce(Response.json(annotation(34, before)));

  act(() => result.current.recordPluginAttributeCommit(replayedReceipt));
  await act(() => result.current.undo());
  act(() => result.current.recordPluginAttributeCommit(replayedReceipt));
  expect(result.current.canUndo).toBe(false);
  expect(result.current.canRedo).toBe(true);
  await act(() => result.current.redo());
  await act(() => result.current.undo());
  expect(result.current.canRedo).toBe(true);
  expect(sentPatches()).toEqual([
    { path: annotationPath, method: "PATCH", version: 'W/"11"', payload: { attributes: before } },
    { path: annotationPath, method: "PATCH", version: 'W/"17"', payload: { attributes: after } },
    { path: annotationPath, method: "PATCH", version: 'W/"29"', payload: { attributes: before } },
  ]);
});

it.each([false, true])(
  "undoes and redoes consecutive proposals on one annotation with interleaved history: %s",
  async (interleaved) => {
    const { result } = setup();
    const otherId = "annotation-2";
    const otherPath = `/api/v1/tasks/${taskId}/annotations/${otherId}`;
    const latest = { ...after, reviewer: "assigned" };
    const first = {
      ...replayedReceipt,
      updated_annotation: annotation(2, after),
      previous_version: 1,
      result_version: 2,
    };
    const second = {
      ...first,
      updated_annotation: annotation(3, latest),
      before_attributes: after,
      after_attributes: latest,
      previous_version: 2,
      result_version: 3,
    };

    act(() => {
      result.current.recordPluginAttributeCommit(first);
      if (interleaved) {
        result.current.recordPluginAttributeCommit({
          ...first,
          updated_annotation: annotation(2, after, otherId),
        });
      }
      result.current.recordPluginAttributeCommit(second);
    });

    fetchMock.mockResolvedValueOnce(Response.json(annotation(4, after)));
    if (interleaved) fetchMock.mockResolvedValueOnce(Response.json(annotation(3, before, otherId)));
    fetchMock
      .mockResolvedValueOnce(Response.json(annotation(5, before)))
      .mockResolvedValueOnce(Response.json(annotation(6, after)));
    if (interleaved) fetchMock.mockResolvedValueOnce(Response.json(annotation(4, after, otherId)));
    fetchMock.mockResolvedValueOnce(Response.json(annotation(7, latest)));

    await act(() => result.current.undo());
    if (interleaved) await act(() => result.current.undo());
    await act(() => result.current.undo());
    expect(result.current.canUndo).toBe(false);
    await act(() => result.current.redo());
    if (interleaved) await act(() => result.current.redo());
    await act(() => result.current.redo());
    expect(result.current.canRedo).toBe(false);

    expect(
      sentPatches().map(({ path, version, payload }) => [path, version, payload.attributes]),
    ).toEqual([
      [annotationPath, 'W/"3"', after],
      ...(interleaved ? [[otherPath, 'W/"2"', before]] : []),
      [annotationPath, 'W/"4"', before],
      [annotationPath, 'W/"5"', after],
      ...(interleaved ? [[otherPath, 'W/"3"', after]] : []),
      [annotationPath, 'W/"6"', latest],
    ]);
  },
);

it("does not rebase across an external edit between proposals on the same annotation", async () => {
  const { result } = setup();
  const intervening = { ...after, reviewer: "different user" };
  const latest = { ...intervening, status: "approved" };
  act(() => {
    result.current.recordPluginAttributeCommit({
      ...replayedReceipt,
      updated_annotation: annotation(2, after),
      previous_version: 1,
      result_version: 2,
    });
    result.current.recordPluginAttributeCommit({
      ...replayedReceipt,
      updated_annotation: annotation(4, latest),
      before_attributes: intervening,
      after_attributes: latest,
      previous_version: 3,
      result_version: 4,
    });
  });
  let currentVersion = 4;
  let currentAttributes = latest;
  fetchMock.mockImplementation(async (_path, init) => {
    if (new Headers(init?.headers).get("If-Match") !== `W/"${currentVersion}"`) {
      return Response.json(
        { detail: { reason: "version_mismatch", current_version: currentVersion } },
        { status: 409 },
      );
    }
    currentVersion += 1;
    currentAttributes = JSON.parse(String(init?.body)).attributes;
    return Response.json(annotation(currentVersion, currentAttributes));
  });

  await act(() => result.current.undo());
  await act(() => result.current.undo());

  expect(sentPatches().map((request) => request.version)).toEqual(['W/"4"', 'W/"2"']);
  expect(currentAttributes).toEqual(intervening);
  expect(result.current.canUndo).toBe(true);
  expect(result.current.canRedo).toBe(true);
});

it.each(["undo", "redo"] as const)(
  "preserves intervening edits and the pinned history version on a %s 409",
  async (direction) => {
    const { result, queryClient } = setup();
    const interveningEdit = [annotation(31, { reviewer: "different user", status: "rejected" })];
    if (direction === "redo") {
      act(() => result.current.recordPluginAttributeCommit(replayedReceipt));
      fetchMock.mockResolvedValueOnce(Response.json(annotation(17, before)));
      await act(() => result.current.undo());
    }
    queryClient.setQueryData(annotationQueryKey, interveningEdit);
    act(() => result.current.recordPluginAttributeCommit(replayedReceipt));
    expect(queryClient.getQueryData(annotationQueryKey)).toEqual(interveningEdit);

    const cachedDuringWrite: unknown[] = [];
    fetchMock.mockImplementation(async () => {
      cachedDuringWrite.push(queryClient.getQueryData(annotationQueryKey));
      return Response.json(
        { detail: { reason: "version_mismatch", current_version: 31 } },
        { status: 409 },
      );
    });

    await act(() => result.current[direction]());
    expect(result.current.canUndo).toBe(direction === "undo");
    expect(result.current.canRedo).toBe(direction === "redo");
    const completedWrites = direction === "redo" ? 1 : 0;
    expect(fetchMock).toHaveBeenCalledTimes(completedWrites + 1);
    expect(queryClient.getQueryData(annotationQueryKey)).toEqual(interveningEdit);

    await act(() => result.current[direction]());
    const expected = direction === "undo" ? 'W/"11"' : 'W/"17"';
    expect(
      sentPatches()
        .slice(completedWrites)
        .map((request) => request.version),
    ).toEqual([expected, expected]);
    expect(cachedDuringWrite).toEqual([interveningEdit, interveningEdit]);
  },
);

it("does not retry or queue an unconfirmed attribute undo after a transport failure", async () => {
  const { result } = setup();
  const enqueue = vi.spyOn(offlineQueue, "enqueueDurably").mockResolvedValue(undefined);
  fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
  act(() => result.current.recordPluginAttributeCommit(replayedReceipt));

  await act(() => result.current.undo());

  expect(fetchMock).toHaveBeenCalledOnce();
  expect(enqueue).not.toHaveBeenCalled();
  expect(result.current.canUndo).toBe(true);
  expect(result.current.canRedo).toBe(false);
});

it("does not create or move history on a response missing its version receipt", async () => {
  const { result, queryClient } = setup();
  queryClient.setQueryData(annotationQueryKey, [annotation(11, after)]);
  act(() =>
    result.current.recordPluginAttributeCommit({ ...replayedReceipt, result_version: null }),
  );
  expect(result.current.canUndo).toBe(false);

  act(() => result.current.recordPluginAttributeCommit(replayedReceipt));
  fetchMock.mockResolvedValueOnce(Response.json(annotation(undefined, before)));
  await act(() => result.current.undo());
  expect(result.current.canUndo).toBe(true);
  expect(result.current.canRedo).toBe(false);
});
