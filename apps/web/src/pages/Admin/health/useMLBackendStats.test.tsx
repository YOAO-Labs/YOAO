import { StrictMode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAuthStore } from "@/stores/authStore";
import { createTestUser } from "@/test/auth";
import { useMLBackendStats } from "./useMLBackendStats";

class Socket {
  static all: Socket[] = [];
  onopen: (() => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  close = vi.fn();
  constructor(readonly url: string) {
    Socket.all.push(this);
  }
  send(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}
const at = (i: number) => new Date(1780000000000 + i * 1000).toISOString();
const sample = (i: number, backends: unknown[] = []) => ({ timestamp: at(i), backends });
const login = (
  id: string,
  role: "project_admin" | "super_admin" | "employee" | "viewer" = "project_admin",
) => useAuthStore.getState().setAuth(`token-${id}`, createTestUser({ id, role }));
const hidden = (value: boolean) => {
  vi.spyOn(document, "hidden", "get").mockReturnValue(value);
  document.dispatchEvent(new Event("visibilitychange"));
};

beforeEach(() => {
  Socket.all = [];
  vi.stubGlobal("WebSocket", Socket);
  login("manager");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useAuthStore.getState().logout();
});

describe("性能订阅", () => {
  it("只在前台授权视图订阅，区分连接、首帧、心跳、空快照和断线", async () => {
    hidden(true);
    const { result, unmount } = renderHook(useMLBackendStats);
    expect(Socket.all).toHaveLength(0);
    act(() => hidden(false));
    await waitFor(() => expect(Socket.all).toHaveLength(1));
    const ws = Socket.all[0];
    expect(ws.url).toContain("/ws/ml-backend-stats?token=token-manager");
    expect(result.current.status).toBe("connecting");
    act(() => {
      ws.onopen?.();
      ws.send({ type: "ping" });
      ws.send({ timestamp: "bad", backends: [] });
      ws.send(sample(0, [null]));
    });
    expect(result.current.status).toBe("waiting");
    expect(result.current.frames).toEqual([]);
    act(() => ws.send(sample(1)));
    expect(result.current.status).toBe("live");
    expect(result.current.frames).toEqual([sample(1)]);
    act(() => ws.onclose?.({ code: 1006 }));
    expect(result.current.status).toBe("closed");
    expect(result.current.frames[0].timestamp).toBe(at(1));
    act(() => {
      result.current.reconnect();
      result.current.reconnect();
    });
    expect(Socket.all).toHaveLength(2);
    act(() => Socket.all[1].send(sample(5)));
    expect(result.current.frames).toEqual([sample(5)]);
    unmount();
    expect(Socket.all[1].close).toHaveBeenCalledOnce();
  });
  it("在应用的 StrictMode 下只建一次订阅；暂停、单步和 60 帧窗口均消费同一条流", async () => {
    const { result } = renderHook(useMLBackendStats, { wrapper: StrictMode });
    await waitFor(() => expect(Socket.all).toHaveLength(1));
    const ws = Socket.all[0];
    act(() => {
      ws.send(sample(1));
      result.current.setPaused(true);
      result.current.sampleOnce();
      ws.send({ type: "ping" });
    });
    expect(result.current.frames).toEqual([sample(1)]);
    act(() => {
      ws.send(sample(2));
      ws.send(sample(3));
    });
    expect(result.current.frames[result.current.frames.length - 1]?.timestamp).toBe(at(2));
    act(() => result.current.sampleOnce());
    expect(result.current.frames[result.current.frames.length - 1]?.timestamp).toBe(at(3));
    act(() => {
      for (let i = 4; i <= 70; i++) ws.send(sample(i));
      result.current.setPaused(false);
      ws.send(sample(70));
      ws.send(sample(69));
    });
    expect(result.current.frames.map((f) => f.timestamp)).toEqual(
      Array.from({ length: 60 }, (_, i) => at(i + 11)),
    );
  });
  it("减少动态效果时首帧可读，后续只随手动采样变化", async () => {
    const match = window.matchMedia;
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      ...match(query),
      matches: query.includes("reduced-motion"),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    const { result } = renderHook(useMLBackendStats);
    await waitFor(() => expect(Socket.all).toHaveLength(1));
    act(() => {
      Socket.all[0].send(sample(1));
      Socket.all[0].send(sample(2));
    });
    expect(result.current.frames[result.current.frames.length - 1]?.timestamp).toBe(at(1));
    expect(result.current.paused).toBe(true);
    act(() => result.current.sampleOnce());
    expect(result.current.frames[result.current.frames.length - 1]?.timestamp).toBe(at(2));
  });
  it("撤权清除数据，切回前台不自动重试；切换账号或降权不得读到旧帧", async () => {
    const { result } = renderHook(useMLBackendStats);
    await waitFor(() => expect(Socket.all).toHaveLength(1));
    const ws = Socket.all[0];
    act(() => {
      ws.send(sample(1));
      ws.onclose?.({ code: 1008 });
      hidden(true);
    });
    act(() => hidden(false));
    expect(result.current.status).toBe("auth_failed");
    expect(result.current.frames).toEqual([]);
    act(() => result.current.reconnect());
    expect(Socket.all).toHaveLength(1);
    act(() => login("second", "super_admin"));
    await waitFor(() => expect(Socket.all).toHaveLength(2));
    expect(Socket.all[1].url).toContain("token-second");
    act(() => Socket.all[1].send(sample(3)));
    act(() => login("second", "project_admin"));
    await waitFor(() => expect(Socket.all).toHaveLength(3));
    expect(result.current.frames).toEqual([]);
    expect(Socket.all[1].close).toHaveBeenCalledOnce();
    act(() => {
      hidden(true);
    });
    expect(Socket.all[2].close).toHaveBeenCalledOnce();
    act(() => hidden(false));
    await waitFor(() => expect(Socket.all).toHaveLength(4));
    act(() => login("second", "employee"));
    expect(result.current.frames).toEqual([]);
    act(() => login("second", "viewer"));
    act(() => useAuthStore.getState().logout());
    expect(Socket.all).toHaveLength(4);
  });
});
