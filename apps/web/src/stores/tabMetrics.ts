import { useAuthStore, type AuthSession } from "./authStore";

const WINDOW_MS = 60_000;

interface TaskSample {
  taskId: string;
  annotationCount: number;
  sampledAt: number;
}

interface ApiTiming {
  completedAt: number;
  duration: number;
}

export class TabMetrics {
  private readonly apiTimings: ApiTiming[] = [];
  private nextPrune = 0;
  reconnects = 0;
  lastTask: TaskSample | null = null;

  constructor(
    readonly generation: number,
    readonly sessionId: string,
    readonly userId: string,
    readonly role: string,
  ) {}

  recordApiRequest(startedAt: number) {
    const now = performance.now();
    if (now >= this.nextPrune) this.prune(now);
    this.apiTimings.push({ completedAt: now, duration: now - startedAt });
  }

  apiP95Ms(): number | null {
    this.prune(performance.now());
    if (!this.apiTimings.length) return null;
    const durations = this.apiTimings.map((entry) => entry.duration).sort((a, b) => a - b);
    return Math.round(durations[Math.ceil(durations.length * 0.95) - 1]);
  }

  private prune(now: number) {
    const cutoff = now - WINDOW_MS;
    let expired = 0;
    while (expired < this.apiTimings.length && this.apiTimings[expired].completedAt <= cutoff) {
      expired++;
    }
    if (expired) this.apiTimings.splice(0, expired);
    this.nextPrune = now + WINDOW_MS;
  }
}

let generation = 0;
let current: TabMetrics | null = null;
let bound = false;

function syncOwner({ session }: { session: AuthSession }) {
  if (
    session.status !== "authenticated" ||
    session.loggingOut ||
    (session.user.role !== "super_admin" && session.user.role !== "project_admin")
  ) {
    current = null;
  } else if (
    current?.sessionId !== session.sessionId ||
    current.userId !== session.user.id ||
    current.role !== session.user.role
  ) {
    current = new TabMetrics(++generation, session.sessionId, session.user.id, session.user.role);
  }
  return current;
}

export function getTabMetrics(): TabMetrics | null {
  if (!bound) {
    useAuthStore.subscribe(syncOwner);
    bound = true;
  }
  return syncOwner(useAuthStore.getState());
}
