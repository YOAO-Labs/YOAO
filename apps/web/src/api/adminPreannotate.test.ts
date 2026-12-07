import { beforeEach, describe, expect, it, vi } from "vitest";
import { apiClient } from "./client";
import { adminPreannotateApi, type PreannotateQueueItem } from "./adminPreannotate";

vi.mock("./client", () => ({ apiClient: { get: vi.fn() } }));
beforeEach(() => vi.mocked(apiClient.get).mockReset());

const history: PreannotateQueueItem[] = Array.from({ length: 201 }, (_, index) => ({
  batch_id: `batch-${index}`,
  batch_name: `Batch ${index}`,
  batch_status: "pre_annotated",
  project_id: "project-one",
  project_name: "Image review",
  total_tasks: 10,
  prediction_count: 7,
  failed_count: index === 0 ? 2 : 0,
  can_retry: index === 0,
}));

describe("project preannotation history", () => {
  it("fetches single cursor-paginated pages scoped by project_id without offset", async () => {
    vi.mocked(apiClient.get)
      .mockResolvedValueOnce({
        items: structuredClone(history.slice(0, 50)),
        next_cursor: "cur-2",
        has_more: true,
        total: 201,
      })
      .mockResolvedValueOnce({
        items: structuredClone(history.slice(50, 100)),
        next_cursor: "cur-3",
        has_more: true,
        total: null,
      });
    const controller = new AbortController();
    const first = await adminPreannotateApi.queue(50, {
      projectId: "project-one",
      signal: controller.signal,
    });
    expect(first.items).toEqual(history.slice(0, 50));
    expect(first.next_cursor).toBe("cur-2");
    expect(first.has_more).toBe(true);
    const second = await adminPreannotateApi.queue(50, {
      projectId: "project-one",
      cursor: first.next_cursor,
      signal: controller.signal,
    });
    expect(second.items).toEqual(history.slice(50, 100));
    expect(vi.mocked(apiClient.get).mock.calls).toEqual([
      ["/admin/preannotate-queue?limit=50&project_id=project-one", { signal: controller.signal }],
      [
        "/admin/preannotate-queue?limit=50&project_id=project-one&cursor=cur-2",
        { signal: controller.signal },
      ],
    ]);
  });
});
