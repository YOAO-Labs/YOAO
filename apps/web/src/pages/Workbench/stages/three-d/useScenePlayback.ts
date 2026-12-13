import { useCallback, useEffect, useRef, useState } from "react";

export const SCENE_PLAYBACK_RATES = [3, 6, 12, 24, 48] as const;

export type ScenePlaybackRate = (typeof SCENE_PLAYBACK_RATES)[number];

export interface ScenePlaybackFrameState {
  taskId: string | null;
  status: "loading" | "ready" | "error";
  error?: string | null;
}

export interface ScenePlaybackTarget {
  taskId: string;
  annotationId: string | null;
  frameIndex: number;
}

export interface ScenePlaybackOptions {
  active: boolean;
  onActiveChange: (active: boolean) => void;
  taskId: string | null;
  sceneId: string | null | undefined;
  frameState: ScenePlaybackFrameState;
  rate: ScenePlaybackRate;
  visible?: boolean;
  blocker?: string | null;
  atEnd: boolean;
  isNextBuffered?: (taskId: string) => boolean;
  resolveNext: (request: {
    taskId: string;
    restart: boolean;
    signal: AbortSignal;
  }) => Promise<ScenePlaybackTarget | null>;
  navigate: (target: ScenePlaybackTarget) => Promise<boolean>;
}

interface PlaybackSession {
  sceneId: string;
  taskId: string;
  previousTaskId: string | null;
  phase: "loading" | "dwell" | "resolving" | "navigating";
  displayedAt: number | null;
  targetDueAt: number | null;
  rate: ScenePlaybackRate;
  navStartedAt: number | null;
  navOverheadMs: number;
  deadline: number;
  restart: boolean;
  controller: AbortController;
}

const FRAME_WAIT_TIMEOUT_MS = 15_000;
const BUFFERED_WAIT_INDICATOR_DELAY_MS = 120;
const RAF_ALIGN_WINDOW_MS = 22;

export function useScenePlayback(options: ScenePlaybackOptions) {
  const { active, taskId, sceneId, frameState, rate, visible = true, blocker, atEnd } = options;
  const latest = useRef(options);
  latest.current = options;
  const session = useRef<PlaybackSession | null>(null);
  const activationConsumed = useRef(false);
  const navigationInFlight = useRef(false);
  const navigationGeneration = useRef(0);
  const exhaustedTaskId = useRef<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const waitTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const rafRef = useRef<number | null>(null);
  const [revision, setRevision] = useState(0);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const wake = useCallback(() => setRevision((value) => value + 1), []);
  const clearScheduledWake = useCallback(() => {
    clearTimeout(timerRef.current);
    timerRef.current = undefined;
    if (rafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);
  const clearWaitIndicatorTimer = useCallback(() => {
    clearTimeout(waitTimerRef.current);
    waitTimerRef.current = undefined;
  }, []);
  const stop = useCallback(
    (message: string | null = null, preserveNavigationInFlight = false) => {
      session.current?.controller.abort();
      session.current = null;
      if (!preserveNavigationInFlight) {
        navigationGeneration.current += 1;
        navigationInFlight.current = false;
      }
      clearScheduledWake();
      clearWaitIndicatorTimer();
      setWaiting(false);
      setError(message);
      latest.current.onActiveChange(false);
    },
    [clearScheduledWake, clearWaitIndicatorTimer],
  );
  const pause = useCallback(() => stop(null, true), [stop]);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.hidden && latest.current.active) stop();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      session.current?.controller.abort();
      session.current = null;
      navigationGeneration.current += 1;
      navigationInFlight.current = false;
      clearScheduledWake();
      clearWaitIndicatorTimer();
      activationConsumed.current = false;
    };
  }, [clearScheduledWake, clearWaitIndicatorTimer, stop]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let rafId: number | null = null;
    const cancelLocal = () => {
      clearTimeout(timer);
      timer = undefined;
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (rafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
    const schedule = (delay: number, alignToVsync = false) => {
      cancelLocal();
      const clamped = Math.max(0, delay);
      if (
        alignToVsync &&
        clamped > 0 &&
        clamped <= RAF_ALIGN_WINDOW_MS &&
        typeof requestAnimationFrame === "function"
      ) {
        const targetAt = performance.now() + clamped;
        const onFrame = () => {
          rafId = null;
          rafRef.current = null;
          const left = targetAt - performance.now();
          if (left <= 4) {
            clearTimeout(timer);
            timer = undefined;
            wake();
            return;
          }
          rafId = requestAnimationFrame(onFrame);
          rafRef.current = rafId;
        };
        rafId = requestAnimationFrame(onFrame);
        rafRef.current = rafId;
        timer = setTimeout(
          () => {
            cancelLocal();
            wake();
          },
          Math.ceil(clamped) + 2,
        );
        timerRef.current = timer;
        return;
      }
      const wakeDelay =
        alignToVsync && clamped > RAF_ALIGN_WINDOW_MS ? clamped - RAF_ALIGN_WINDOW_MS + 4 : clamped;
      timer = setTimeout(wake, Math.max(0, wakeDelay));
      timerRef.current = timer;
    };
    if (!active) {
      activationConsumed.current = false;
      session.current?.controller.abort();
      session.current = null;
      clearWaitIndicatorTimer();
      setWaiting(false);
      return;
    }
    if (!activationConsumed.current) {
      activationConsumed.current = true;
      if (!taskId || !sceneId || navigationInFlight.current) {
        stop(navigationInFlight.current ? "上一帧仍在切换，请稍后重试" : "请等待 Scene 加载后重试");
        return;
      }
      session.current = {
        sceneId,
        taskId,
        previousTaskId: null,
        phase: "loading",
        displayedAt: null,
        targetDueAt: null,
        rate,
        navStartedAt: null,
        navOverheadMs: 4,
        deadline: performance.now() + FRAME_WAIT_TIMEOUT_MS,
        restart: atEnd || exhaustedTaskId.current === taskId,
        controller: new AbortController(),
      };
      setError(null);
    }
    const run = session.current;
    if (!run) return;
    if (!visible || document.hidden || blocker) {
      stop(blocker || null);
      return;
    }
    if (
      (sceneId !== undefined && sceneId !== run.sceneId) ||
      (taskId === null
        ? run.previousTaskId === null
        : taskId !== run.taskId && taskId !== run.previousTaskId)
    ) {
      stop();
      return;
    }
    if (taskId === run.taskId) run.previousTaskId = null;
    if (frameState.taskId === taskId && frameState.status === "error") {
      stop(frameState.error || "当前帧加载失败，请重试后播放");
      return;
    }
    const ready =
      taskId === run.taskId &&
      sceneId === run.sceneId &&
      frameState.taskId === run.taskId &&
      frameState.status === "ready";
    const periodMs = 1000 / rate;
    const now = performance.now();
    if (run.rate !== rate) {
      run.rate = rate;
      if (run.phase === "dwell") {
        run.targetDueAt = now + periodMs;
      } else {
        run.targetDueAt = null;
      }
    }
    if (run.phase !== "dwell" && now >= run.deadline) {
      stop("等待帧加载超过 15 秒，播放已暂停，请重试");
      return;
    }
    if (run.phase === "dwell" && !ready) {
      run.phase = "loading";
      run.displayedAt = null;
      run.targetDueAt = null;
      run.deadline = now + FRAME_WAIT_TIMEOUT_MS;
    }
    if (run.phase === "loading" && ready) {
      run.phase = "dwell";
      run.displayedAt = now;
      if (run.navStartedAt !== null) {
        const measured = now - run.navStartedAt;
        if (measured >= 0 && measured < periodMs * 0.75) {
          run.navOverheadMs = Math.min(
            periodMs * 0.4,
            Math.max(0, run.navOverheadMs * 0.6 + measured * 0.4),
          );
        }
        run.navStartedAt = null;
      }
      if (run.targetDueAt === null || now - run.targetDueAt > periodMs * 0.75) {
        run.targetDueAt = now + periodMs;
      } else {
        const stepped = run.targetDueAt + periodMs;
        run.targetDueAt = Math.max(stepped, now + Math.min(16, periodMs * 0.25));
      }
    }
    if (run.phase === "dwell") {
      clearWaitIndicatorTimer();
      setWaiting(false);
    }
    if (run.phase !== "dwell") {
      schedule(run.deadline - now);
    } else {
      const nextBuffered = latest.current.isNextBuffered?.(run.taskId) ?? false;
      const leadMs = nextBuffered ? Math.min(run.navOverheadMs, periodMs * 0.4) : 0;
      const remaining = (run.targetDueAt ?? now + periodMs) - leadMs - now;
      if (remaining > 0) {
        schedule(remaining, true);
      } else {
        run.phase = "resolving";
        run.deadline = now + FRAME_WAIT_TIMEOUT_MS;
        run.navStartedAt = performance.now();
        if (nextBuffered) {
          clearWaitIndicatorTimer();
          waitTimerRef.current = setTimeout(() => {
            if (session.current === run && run.phase !== "dwell") {
              setWaiting(true);
            }
          }, BUFFERED_WAIT_INDICATOR_DELAY_MS);
        } else {
          clearWaitIndicatorTimer();
          setWaiting(true);
        }
        schedule(FRAME_WAIT_TIMEOUT_MS);
        const isCurrent = () =>
          session.current === run && !run.controller.signal.aborted && latest.current.active;
        void (async () => {
          try {
            const target = await latest.current.resolveNext({
              taskId: run.taskId,
              restart: run.restart,
              signal: run.controller.signal,
            });
            if (!isCurrent()) return;
            run.restart = false;
            if (!target || target.taskId === run.taskId) {
              exhaustedTaskId.current = run.taskId;
              stop();
              return;
            }
            exhaustedTaskId.current = null;
            run.previousTaskId = run.taskId;
            run.taskId = target.taskId;
            run.phase = "navigating";
            run.displayedAt = null;
            const navGen = ++navigationGeneration.current;
            navigationInFlight.current = true;
            let accepted: boolean;
            try {
              accepted = await latest.current.navigate(target);
            } finally {
              if (navigationGeneration.current === navGen) {
                navigationInFlight.current = false;
              }
            }
            if (!isCurrent()) return;
            if (!accepted) {
              stop("切帧未完成，播放已暂停");
              return;
            }
            run.phase = "loading";
            wake();
          } catch (cause) {
            if (isCurrent()) stop(cause instanceof Error ? cause.message : "切帧失败，请重试");
          }
        })();
      }
    }
    return () => cancelLocal();
  }, [
    active,
    taskId,
    sceneId,
    frameState.taskId,
    frameState.status,
    frameState.error,
    rate,
    visible,
    blocker,
    atEnd,
    revision,
    clearWaitIndicatorTimer,
    stop,
    wake,
  ]);

  return { waiting, error, pause };
}
