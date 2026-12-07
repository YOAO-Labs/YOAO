import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

const page = vi.fn();
const list = vi.fn();
const remove = vi.fn();
vi.mock("@/api/projects", () => ({
  projectsApi: {
    page: (...args: unknown[]) => page(...args),
    list: (...args: unknown[]) => list(...args),
    remove: (...args: unknown[]) => remove(...args),
  },
}));
vi.mock("@/stores/authStore", () => {
  const state = { user: { id: "u1" }, token: "test-token" };
  const useAuthStore = Object.assign((selector: (value: unknown) => unknown) => selector(state), {
    getState: () => state,
    subscribe: vi.fn(() => vi.fn()),
  });
  return { useAuthStore };
});

import { useDeleteProject, useProjectPage, useProjects, useProjectsInfinite } from "./useProjects";

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const firstResponse = {
  items: [{ id: "p1", name: "First" }],
  next_cursor: "cur-2",
  has_more: true,
  total: 21,
};
const secondResponse = {
  items: [{ id: "p2", name: "Second" }],
  next_cursor: null,
  has_more: false,
  total: null,
};

beforeEach(() => {
  page.mockReset();
  list.mockReset();
  remove.mockReset().mockResolvedValue(undefined);
});

describe("project page query ownership", () => {
  it("cancels the old search and ignores its delayed response", async () => {
    let resolveFirst!: (value: unknown) => void;
    page.mockImplementation((params) =>
      params.search === "first"
        ? new Promise((resolve) => {
            resolveFirst = resolve;
          })
        : Promise.resolve(secondResponse),
    );
    const hook = renderHook(({ search }) => useProjectPage({ search, limit: 20 }), {
      initialProps: { search: "first" },
      wrapper,
    });
    await waitFor(() => expect(page).toHaveBeenCalledOnce());
    const signal = page.mock.calls[0][1].signal as AbortSignal;
    hook.rerender({ search: "second" });
    await waitFor(() => expect(hook.result.current.data).toEqual(secondResponse));
    expect(signal.aborted).toBe(true);
    await act(async () => {
      resolveFirst(firstResponse);
    });
    expect(hook.result.current.data).toEqual(secondResponse);
  });

  it("loads cursor pages via useProjectsInfinite and invalidates after project mutation", async () => {
    page.mockImplementation((params) =>
      Promise.resolve(params.cursor ? secondResponse : firstResponse),
    );
    list.mockResolvedValue([{ id: "p1" }]);
    const hook = renderHook(
      () => ({
        legacy: useProjects(),
        infinite: useProjectsInfinite({ limit: 20 }),
        deletion: useDeleteProject(),
      }),
      { wrapper },
    );
    await waitFor(() => expect(hook.result.current.infinite.isSuccess).toBe(true));
    expect(hook.result.current.legacy.data).toEqual([{ id: "p1" }]);
    expect(hook.result.current.infinite.hasNextPage).toBe(true);
    await act(async () => {
      await hook.result.current.infinite.fetchNextPage();
    });
    await waitFor(() => expect(hook.result.current.infinite.data?.pages).toHaveLength(2));
    expect(page).toHaveBeenLastCalledWith(
      { limit: 20, cursor: "cur-2" },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(hook.result.current.infinite.hasNextPage).toBe(false);
    await act(async () => {
      await hook.result.current.deletion.mutateAsync("p1");
    });
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  });
});
