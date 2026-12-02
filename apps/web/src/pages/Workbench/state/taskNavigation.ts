export async function runWorkbenchLeaveGuards(
  videoGuard: (isCurrent: () => boolean) => Promise<boolean>,
  maskGuard: () => Promise<boolean>,
  isCurrent: () => boolean,
): Promise<boolean> {
  if (!isCurrent() || !(await videoGuard(isCurrent)) || !isCurrent()) return false;
  return (await maskGuard()) && isCurrent();
}

export async function commitAfterNavigationGuard(
  guard: () => Promise<boolean>,
  signal: AbortSignal | readonly (AbortSignal | undefined)[] | undefined,
  commit: () => void,
): Promise<boolean> {
  const allowed = await guard();
  const aborted = signal
    ? "aborted" in signal
      ? signal.aborted
      : signal.some((candidate) => candidate?.aborted)
    : false;
  if (!allowed || aborted) return false;
  commit();
  return true;
}

type LatestTaskNavigationRun = (signal: AbortSignal) => Promise<boolean>;

interface PendingTaskNavigation {
  taskId: string;
  run: LatestTaskNavigationRun;
  resolve: (allowed: boolean) => void;
}

export type NavigationState =
  | { readonly kind: "settled"; readonly committedTaskId: string | null }
  | {
      readonly kind: "guarding";
      readonly committedTaskId: string | null;
      readonly targetTaskId: string;
    }
  | {
      readonly kind: "settling";
      readonly committedTaskId: string | null;
      readonly pendingTaskId: string;
    };

export type NavigationAction =
  | { readonly type: "BEGIN_GUARD"; readonly targetTaskId: string }
  | { readonly type: "QUEUE_SETTLE"; readonly pendingTaskId: string }
  | { readonly type: "COMMIT_TARGET"; readonly committedTaskId: string }
  | { readonly type: "CANCEL_GUARD" }
  | { readonly type: "SYNC_COMMITTED"; readonly committedTaskId: string | null };

export const INITIAL_NAVIGATION_STATE: NavigationState = {
  kind: "settled",
  committedTaskId: null,
};

export function navigationStateReducer(
  state: NavigationState,
  action: NavigationAction,
): NavigationState {
  switch (action.type) {
    case "BEGIN_GUARD":
      return {
        kind: "guarding",
        committedTaskId: state.committedTaskId,
        targetTaskId: action.targetTaskId,
      };
    case "QUEUE_SETTLE":
      return {
        kind: "settling",
        committedTaskId: state.committedTaskId,
        pendingTaskId: action.pendingTaskId,
      };
    case "COMMIT_TARGET":
      return {
        kind: "settled",
        committedTaskId: action.committedTaskId,
      };
    case "CANCEL_GUARD":
      return state.kind === "settled"
        ? state
        : { kind: "settled", committedTaskId: state.committedTaskId };
    case "SYNC_COMMITTED":
      return {
        kind: "settled",
        committedTaskId: action.committedTaskId,
      };
    default: {
      const _exhaustive: never = action;
      return _exhaustive;
    }
  }
}

export class LatestTaskNavigationScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pending: PendingTaskNavigation | null = null;
  private activeController: AbortController | null = null;
  private disposed = false;
  private navState: NavigationState = INITIAL_NAVIGATION_STATE;

  constructor(private readonly settleMs: number) {}

  get state(): NavigationState {
    return this.navState;
  }

  syncCommittedTask(taskId: string | null): void {
    this.navState = navigationStateReducer(this.navState, {
      type: "SYNC_COMMITTED",
      committedTaskId: taskId,
    });
  }

  activate(): void {
    this.disposed = false;
  }

  schedule(taskId: string, run: LatestTaskNavigationRun): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      if (this.timer === null && this.pending === null && this.activeController === null) {
        this.runNow({ taskId, run, resolve });
        this.armTimer();
        return;
      }
      this.activeController?.abort();
      this.pending?.resolve(false);
      this.pending = { taskId, run, resolve };
      this.navState = navigationStateReducer(this.navState, {
        type: "QUEUE_SETTLE",
        pendingTaskId: taskId,
      });
      this.armTimer();
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.activeController?.abort();
    this.activeController = null;
    this.pending?.resolve(false);
    this.pending = null;
    this.navState = navigationStateReducer(this.navState, { type: "CANCEL_GUARD" });
  }

  private armTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flushPending();
    }, this.settleMs);
  }

  private flushPending(): void {
    if (this.disposed || this.activeController !== null) return;
    const pending = this.pending;
    this.pending = null;
    if (!pending) return;
    this.runNow(pending);
    this.armTimer();
  }

  private runNow(pending: PendingTaskNavigation): void {
    const controller = new AbortController();
    this.activeController = controller;
    this.navState = navigationStateReducer(this.navState, {
      type: "BEGIN_GUARD",
      targetTaskId: pending.taskId,
    });
    void Promise.resolve()
      .then(() => pending.run(controller.signal))
      .then((allowed) => {
        const committed = !controller.signal.aborted && allowed;
        if (this.activeController === controller) {
          this.navState = navigationStateReducer(
            this.navState,
            committed
              ? { type: "COMMIT_TARGET", committedTaskId: pending.taskId }
              : { type: "CANCEL_GUARD" },
          );
        }
        pending.resolve(committed);
      })
      .catch(() => {
        if (this.activeController === controller) {
          this.navState = navigationStateReducer(this.navState, { type: "CANCEL_GUARD" });
        }
        pending.resolve(false);
      })
      .finally(() => {
        if (this.activeController !== controller) return;
        this.activeController = null;
        if (this.pending && this.timer === null) this.flushPending();
      });
  }
}

export const TASK_NAVIGATION_SETTLE_MS = 160;

export interface LocalTaskUrlSyncDecision {
  holdRequestedTask: boolean;
  clearPendingTarget: boolean;
}

export function resolveLocalTaskUrlSync(
  requestedTaskId: string | null,
  pendingLocalTaskId: string | null,
): LocalTaskUrlSyncDecision {
  if (!pendingLocalTaskId) {
    return { holdRequestedTask: false, clearPendingTarget: false };
  }
  if (requestedTaskId === pendingLocalTaskId) {
    return { holdRequestedTask: false, clearPendingTarget: true };
  }
  return { holdRequestedTask: true, clearPendingTarget: false };
}
