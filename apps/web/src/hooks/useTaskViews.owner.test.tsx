import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

import type { MeResponse } from "@/api/auth";
import { useAuthStore } from "@/stores/authStore";

const { queryTask, querySummary } = vi.hoisted(() => ({
  queryTask: vi.fn(),
  querySummary: vi.fn(),
}));

vi.mock("@/api/taskViews", () => ({
  taskViewsApi: {
    list: vi.fn(),
    query: (...args: unknown[]) => queryTask(...args),
    schema: vi.fn(),
    queryObjects: vi.fn(),
    queryTracks: vi.fn(),
    objectDetail: vi.fn(),
    trackDetail: vi.fn(),
    summary: (...args: unknown[]) => querySummary(...args),
    matches: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
    copy: vi.fn(),
  },
}));

import { useDataManagerSummary, useProjectTaskQuery } from "./useTaskViews";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function wrapper(client: QueryClient) {
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

function payload(marker: string) {
  return {
    filter_json: { marker },
    sort_json: [],
    columns_json: [],
    limit: 50,
  };
}

describe("Data Manager auth-owned query state", () => {
  beforeEach(() => {
    useAuthStore.getState().setAuth("owner-token-a", { id: "owner-a" } as MeResponse);
    queryTask.mockReset();
    querySummary.mockReset();
  });

  afterEach(() => {
    act(() => useAuthStore.getState().logout());
  });

  it("drops previous project and token data while scoping infinite query keys to auth owner", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const requests: Array<{
      projectId: string;
      payload: {
        filter_json: { marker: string };
        sort_json: never[];
        columns_json: never[];
        limit: number;
        cursor?: string | null;
      };
      pending: ReturnType<
        typeof deferred<{ marker: string; next_cursor: string | null; has_more: boolean }>
      >;
    }> = [];
    queryTask.mockImplementation(
      (
        projectId: string,
        requestPayload: {
          filter_json: { marker: string };
          sort_json: never[];
          columns_json: never[];
          limit: number;
          cursor?: string | null;
        },
      ) => {
        const pending = deferred<{
          marker: string;
          next_cursor: string | null;
          has_more: boolean;
        }>();
        requests.push({ projectId, payload: requestPayload, pending });
        return pending.promise;
      },
    );

    const hook = renderHook(
      ({
        projectId,
        requestPayload,
      }: {
        projectId: string;
        requestPayload: ReturnType<typeof payload>;
      }) => useProjectTaskQuery(projectId, requestPayload),
      {
        initialProps: { projectId: "project-a", requestPayload: payload("first") },
        wrapper: wrapper(client),
      },
    );
    await waitFor(() => expect(requests).toHaveLength(1));
    requests[0].pending.resolve({ marker: "first", next_cursor: null, has_more: false });
    await waitFor(() =>
      expect(hook.result.current.data?.pages[0]).toMatchObject({ marker: "first" }),
    );

    hook.rerender({ projectId: "project-b", requestPayload: payload("other-project") });
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(hook.result.current.data).toBeUndefined();
    requests[1].pending.resolve({ marker: "other-project", next_cursor: null, has_more: false });
    await waitFor(() =>
      expect(hook.result.current.data?.pages[0]).toMatchObject({ marker: "other-project" }),
    );

    act(() => useAuthStore.getState().setToken("owner-token-b"));
    await waitFor(() => expect(requests).toHaveLength(3));
    expect(hook.result.current.data).toBeUndefined();
    expect(
      client.getQueryCache().findAll({ queryKey: ["project-task-query"] })[0]?.queryKey,
    ).toEqual([
      "project-task-query",
      "project-b",
      {
        filter_json: { marker: "other-project" },
        sort_json: [],
        columns_json: [],
        limit: 50,
      },
      "owner-a",
      "owner-token-b",
    ]);
    requests[2].pending.resolve({ marker: "rotated-token", next_cursor: null, has_more: false });
    await waitFor(() =>
      expect(hook.result.current.data?.pages[0]).toMatchObject({ marker: "rotated-token" }),
    );
  });

  it("advances pages via opaque cursor without offset", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    queryTask
      .mockResolvedValueOnce({
        items: [{ id: "first-page" }],
        total: 2,
        next_cursor: "cursor-2",
        has_more: true,
      })
      .mockResolvedValueOnce({
        items: [{ id: "second-page" }],
        total: null,
        next_cursor: null,
        has_more: false,
      });
    const hook = renderHook(() => useProjectTaskQuery("p1", payload("first")), {
      wrapper: wrapper(client),
    });
    await waitFor(() => expect(hook.result.current.hasNextPage).toBe(true));
    await act(async () => {
      await hook.result.current.fetchNextPage();
    });
    expect(queryTask).toHaveBeenNthCalledWith(
      2,
      "p1",
      { ...payload("first"), cursor: "cursor-2" },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    await waitFor(() => expect(hook.result.current.data?.pages).toHaveLength(2));
  });

  it("scopes summary cache keys to the same auth owner", async () => {
    querySummary.mockResolvedValue({ marker: "summary" });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const hook = renderHook(
      ({ filterJson }: { filterJson: Record<string, unknown> }) =>
        useDataManagerSummary("project-a", filterJson),
      {
        initialProps: { filterJson: { marker: "summary" } },
        wrapper: wrapper(client),
      },
    );
    await waitFor(() => expect(hook.result.current.isSuccess).toBe(true));
    expect(
      client.getQueryCache().findAll({ queryKey: ["data-manager-summary"] })[0]?.queryKey,
    ).toEqual([
      "data-manager-summary",
      "project-a",
      { marker: "summary" },
      "owner-a",
      "owner-token-a",
    ]);
  });
});
