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

function annotation(version: number | undefined, attributes: Record<string, string>) {
  return {
    id: annotationId,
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
