import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adminSystemHealthApi, type SystemHealthResponse } from "@/api/adminSystemHealth";
import { renderWithProviders } from "@/test/renderWithProviders";
import { ServicesView } from "./ServicesView";

const sample: SystemHealthResponse = {
  status: "down",
  version: "probe-a",
  components: [
    { name: "db", label: "PostgreSQL", status: "ok", latency_ms: 0, detail: null },
    { name: "redis", label: "Redis", status: "down", latency_ms: null, detail: "连接超时" },
    { name: "minio", label: "MinIO", status: "ok", latency_ms: 2, detail: null },
    { name: "celery", label: "Celery", status: "degraded", latency_ms: 3.4, detail: null },
  ],
  celery: {
    active_count: 1,
    queues: [{ name: "ml", length: 42, status: "degraded" }],
    workers: [
      { name: "worker-1", last_heartbeat_seconds_ago: 180, pool_max: 4, status: "degraded" },
    ],
  },
};

const get = vi.spyOn(adminSystemHealthApi, "get");
const mount = () => renderWithProviders(<ServicesView owner="test-session" />);

beforeEach(() => {
  get.mockReset().mockResolvedValue(sample);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("service health", () => {
  it("leads with unavailable services, then traces degradation to the queue and worker", async () => {
    mount();
    const table = await screen.findByRole("table", { name: "基础服务探测" });
    const [, first, second, third, fourth] = within(table).getAllByRole("row");
    expect(first).toHaveTextContent("Redis不可用—连接超时");
    expect(second).toHaveTextContent("Celery降级3.4 ms");
    expect(third).toHaveTextContent("PostgreSQL正常0 ms");
    expect(fourth).toHaveTextContent("MinIO正常");
    expect(screen.getByRole("row", { name: /ml 42 降级/ })).toBeVisible();
    expect(screen.getByRole("row", { name: /worker-1 180 秒前 4 降级/ })).toBeVisible();
  });

  it("retains the successful probe time and data on a refresh error until retry succeeds", async () => {
    const first = "2026-01-01T03:00:00.000Z";
    const later = "2026-01-01T03:00:05.000Z";
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(first) });
    mount();
    const base = within(await screen.findByRole("region", { name: "基础服务" }));
    expect(base.getByRole("time")).toHaveAttribute("datetime", first);
    vi.setSystemTime(new Date(later));
    get.mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(base.getByRole("button", { name: "立即刷新" }));
    expect(await base.findByRole("status")).toHaveTextContent(/刷新失败/);
    expect(base.getByRole("time")).toHaveAttribute("datetime", first);
    expect(base.getByText(/版本 probe-a/)).toBeVisible();
    expect(base.getByRole("row", { name: /Redis 不可用/ })).toBeVisible();
    get.mockResolvedValueOnce({ ...sample, version: "probe-b" });
    fireEvent.click(base.getByRole("button", { name: "重试探测" }));
    expect(await base.findByText(/版本 probe-b/)).toBeVisible();
    expect(base.getByRole("time")).toHaveAttribute("datetime", later);
    expect(base.queryByRole("status")).not.toBeInTheDocument();
  });

  it("recovers from a failed first request without ever reporting a failed Celery probe as zero", async () => {
    get.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({
      ...sample,
      components: [
        {
          name: "celery",
          label: "Celery",
          status: "down",
          latency_ms: null,
          detail: "no workers responded",
        },
      ],
      celery: { active_count: 0, queues: [], workers: [] },
    });
    mount();
    expect(screen.getByRole("status")).toHaveTextContent(/等待首次探测/);
    fireEvent.click(await screen.findByRole("button", { name: "重试探测" }));
    expect(await screen.findByText("no workers responded")).toBeVisible();
    expect(screen.getByRole("region", { name: "Celery 队列" })).toHaveTextContent(/积压数量未知/);
    expect(screen.getByRole("region", { name: "Celery Worker" })).not.toHaveTextContent(
      /0 个 Worker/,
    );
    expect(screen.queryByRole("navigation", { name: /分页/ })).not.toBeInTheDocument();
  });

  it("paginates the worker and queue tables independently", async () => {
    get.mockResolvedValueOnce({
      ...sample,
      celery: {
        queues: Array.from({ length: 21 }, (_, i) => ({
          name: `queue-${i + 1}`,
          status: "ok",
          length: i + 1,
        })),
        workers: Array.from({ length: 21 }, (_, i) => ({
          name: `worker-${i + 1}`,
          status: "ok",
          pool_max: 1,
          last_heartbeat_seconds_ago: 0,
        })),
        active_count: 21,
      },
    });
    mount();
    const queuePagination = within(await screen.findByRole("navigation", { name: "队列分页" }));
    const workerPagination = within(screen.getByRole("navigation", { name: "Worker分页" }));
    fireEvent.click(queuePagination.getByText("下一页"));
    expect(screen.getByText("queue-21")).toBeVisible();
    expect(screen.queryByText("queue-1")).not.toBeInTheDocument();
    expect(screen.getByText("worker-1")).toBeVisible();
    fireEvent.click(workerPagination.getByText("下一页"));
    fireEvent.click(queuePagination.getByText("上一页"));
    expect(screen.getByText("queue-1")).toBeVisible();
    expect(screen.getByText("worker-21")).toBeVisible();
  });

  it("polls every 12 seconds only in the foreground and aborts probes on hide or exit", async () => {
    vi.useFakeTimers();
    let hidden = true;
    const hiddenProperty = vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
    const visibilityState = vi
      .spyOn(document, "visibilityState", "get")
      .mockImplementation(() => (hidden ? "hidden" : "visible"));
    const switchVisibility = (next: boolean) => {
      hidden = next;
      fireEvent(document, new Event("visibilitychange"));
    };
    get.mockResolvedValueOnce(sample).mockImplementation(() => new Promise(() => {}));
    try {
      const view = mount();
      await act(() => vi.advanceTimersByTimeAsync(24_000));
      expect(get).not.toHaveBeenCalled();
      switchVisibility(false);
      await act(() => vi.advanceTimersByTimeAsync(11_999));
      expect(get).toHaveBeenCalledTimes(1);
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(get).toHaveBeenCalledTimes(2);
      const [, [polling]] = get.mock.calls;
      switchVisibility(true);
      expect(polling.aborted).toBe(true);
      await act(() => vi.advanceTimersByTimeAsync(24_000));
      expect(get).toHaveBeenCalledTimes(2);
      switchVisibility(false);
      expect(get).toHaveBeenCalledTimes(3);
      const [[resumed]] = get.mock.calls.slice(-1);
      view.unmount();
      expect(resumed.aborted).toBe(true);
      await act(() => vi.advanceTimersByTimeAsync(24_000));
      expect(get).toHaveBeenCalledTimes(3);
    } finally {
      hiddenProperty.mockRestore();
      visibilityState.mockRestore();
    }
  });
});
