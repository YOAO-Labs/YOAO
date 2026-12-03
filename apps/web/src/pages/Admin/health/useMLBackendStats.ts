import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { usePageVisible } from "@/hooks/usePageVisible";
import { buildWsUrl } from "@/lib/wsHost";
import { useAuthStore } from "@/stores/authStore";
import { decodeFrame, WINDOW_SAMPLES, type Frame } from "./statsFrame";

type Status = "idle" | "connecting" | "waiting" | "live" | "closed" | "auth_failed";
interface Display {
  status: Status;
  frames: readonly Frame[];
  paused: boolean;
}
class StatsStream {
  private socket: WebSocket | null = null;
  private buffer: Frame[] = [];
  private listeners = new Set<() => void>();
  private nextSample = false;
  private newest = -Infinity;
  private display: Display = { status: "idle", frames: [], paused: false };

  constructor(private readonly token: string | null) {}

  snapshot = () => this.display;
  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => {
      this.listeners.delete(notify);
    };
  };
  private publish(patch: Partial<Display>) {
    this.display = { ...this.display, ...patch };
    this.listeners.forEach((notify) => notify());
  }
  setPaused = (paused: boolean) => {
    if (this.display.paused !== paused) {
      this.nextSample = false;
      this.publish({
        paused,
        ...(!paused && this.buffer.length ? { frames: this.buffer.slice() } : {}),
      });
    }
  };
  sampleOnce = () => {
    if (this.display.status !== "live") return;
    if (this.buffer[this.buffer.length - 1] !== this.display.frames[this.display.frames.length - 1])
      this.publish({ frames: this.buffer.slice() });
    else this.nextSample = true;
  };
  connect = () => {
    if (!this.token || document.hidden || this.socket || this.display.status === "auth_failed")
      return;
    this.publish({ status: "connecting" });
    let ws: WebSocket;
    try {
      ws = new WebSocket(buildWsUrl("/ws/ml-backend-stats", { token: this.token }));
    } catch {
      this.publish({ status: "closed" });
      return;
    }
    this.socket = ws;
    this.buffer = [];
    this.newest = -Infinity;
    ws.onopen = () => this.publish({ status: "waiting" });
    ws.onmessage = ({ data }) => {
      if (typeof data !== "string") return;
      const frame = decodeFrame(data);
      if (!frame) return;
      const at = Date.parse(frame.timestamp);
      if (at <= this.newest) return;
      this.newest = at;
      if (this.buffer.length === WINDOW_SAMPLES) this.buffer.shift();
      this.buffer.push(frame);
      if (this.display.status !== "live" || !this.display.paused || this.nextSample) {
        this.nextSample = false;
        this.publish({ status: "live", frames: this.buffer.slice() });
      }
    };
    ws.onclose = ({ code }) => {
      this.socket = null;
      if (code === 1008) {
        this.buffer = [];
        this.publish({ status: "auth_failed", frames: [] });
      } else {
        this.publish({
          status: "closed",
          ...(this.buffer.length ? { frames: this.buffer.slice() } : {}),
        });
      }
    };
  };
  disconnect = () => {
    if (this.socket) {
      this.socket.onopen = this.socket.onmessage = this.socket.onclose = null;
      this.socket.close();
      this.socket = null;
    }
    this.nextSample = false;
    if (this.display.status !== "auth_failed") this.publish({ status: "idle" });
  };
}

export function useMLBackendStats() {
  const session = useAuthStore((s) => s.session);
  const owner =
    session.status === "authenticated" &&
    !session.loggingOut &&
    (session.user.role === "super_admin" || session.user.role === "project_admin")
      ? session
      : null;
  const token = owner?.token ?? null;
  const identity = owner ? `${owner.sessionId}:${owner.user.id}:${owner.user.role}` : null;
  const stream = useMemo(() => new StatsStream(identity ? token : null), [token, identity]);
  const visible = usePageVisible();
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  const display = useSyncExternalStore(stream.subscribe, stream.snapshot);
  useEffect(() => {
    stream.setPaused(reduced);
  }, [stream, reduced]);
  useEffect(() => {
    if (!visible) return;
    let mounted = true;
    queueMicrotask(() => {
      if (mounted) stream.connect();
    });
    return () => {
      mounted = false;
      stream.disconnect();
    };
  }, [stream, visible]);
  return {
    ...display,
    reduced,
    reconnect: stream.connect,
    setPaused: stream.setPaused,
    sampleOnce: stream.sampleOnce,
  };
}
