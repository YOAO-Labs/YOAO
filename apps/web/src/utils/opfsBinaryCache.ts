import {
  OpfsCacheEngine,
  createMemoryOpfsBackend,
  type OpfsCacheNamespace,
  type OpfsCacheStats,
} from "./opfsCacheEngine";

export type { OpfsCacheNamespace, OpfsCacheStats };

interface PendingCall {
  resolve: (value: WorkerResponse) => void;
  reject: (reason?: unknown) => void;
}

type WorkerResponse =
  | { id: number; ok: true; buffer?: ArrayBuffer | null; saved?: boolean; stats?: OpfsCacheStats }
  | { id: number; ok: false; error: string };

const MEMORY_FALLBACK_MAX_BYTES = 64 * 1024 * 1024;

let workerInstance: Worker | null = null;
let workerFailed = false;
let nextRequestId = 1;
const pendingCalls = new Map<number, PendingCall>();
let memoryFallback: OpfsCacheEngine | null = null;

function getMemoryFallback(): OpfsCacheEngine {
  if (!memoryFallback) {
    memoryFallback = new OpfsCacheEngine(
      createMemoryOpfsBackend(),
      MEMORY_FALLBACK_MAX_BYTES,
      "memory",
    );
  }
  return memoryFallback;
}

export function isOpfsBinaryCacheSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof Worker !== "undefined" &&
    typeof navigator !== "undefined" &&
    typeof navigator.storage?.getDirectory === "function" &&
    !workerFailed
  );
}

function getWorker(): Worker | null {
  if (!isOpfsBinaryCacheSupported()) return null;
  if (workerInstance) return workerInstance;
  try {
    const worker = new Worker(new URL("./opfsCache.worker.ts", import.meta.url), {
      type: "module",
    });
    worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const res = event.data;
      const call = pendingCalls.get(res.id);
      if (!call) return;
      pendingCalls.delete(res.id);
      call.resolve(res);
    };
    worker.onerror = () => {
      workerFailed = true;
      worker.terminate();
      if (workerInstance === worker) workerInstance = null;
      for (const [id, call] of pendingCalls.entries()) {
        pendingCalls.delete(id);
        call.reject(new Error("opfs_worker_error"));
      }
    };
    workerInstance = worker;
    return worker;
  } catch {
    workerFailed = true;
    return null;
  }
}

function sendWorkerRequest(
  payload: Record<string, unknown>,
  transfer: Transferable[] = [],
): Promise<WorkerResponse | null> {
  const worker = getWorker();
  if (!worker) return Promise.resolve(null);
  const id = nextRequestId++;
  return new Promise((resolve) => {
    pendingCalls.set(id, {
      resolve: (res) => resolve(res),
      reject: () => resolve(null),
    });
    try {
      worker.postMessage({ ...payload, id }, transfer);
    } catch {
      pendingCalls.delete(id);
      workerFailed = true;
      resolve(null);
    }
  });
}

export async function readOpfsBinary(
  namespace: OpfsCacheNamespace,
  key: string,
): Promise<Uint8Array | null> {
  if (!key) return null;
  const res = await sendWorkerRequest({ op: "get", namespace, key });
  if (res?.ok) {
    return res.buffer ? new Uint8Array(res.buffer) : null;
  }
  return getMemoryFallback().get(namespace, key);
}

export async function writeOpfsBinary(
  namespace: OpfsCacheNamespace,
  key: string,
  bytes: Uint8Array,
): Promise<boolean> {
  if (!key || bytes.byteLength === 0) return false;
  if (isOpfsBinaryCacheSupported()) {
    const copy = bytes.slice();
    const res = await sendWorkerRequest({ op: "put", namespace, key, buffer: copy.buffer }, [
      copy.buffer,
    ]);
    if (res?.ok) return Boolean(res.saved);
  }
  return getMemoryFallback().put(namespace, key, bytes);
}

export async function deleteOpfsBinary(
  namespace: OpfsCacheNamespace,
  key: string,
): Promise<boolean> {
  if (!key) return false;
  const res = await sendWorkerRequest({ op: "delete", namespace, key });
  if (res?.ok) return Boolean(res.saved);
  return getMemoryFallback().delete(namespace, key);
}

export async function clearOpfsBinaryCache(namespace?: OpfsCacheNamespace): Promise<void> {
  memoryFallback?.clear(namespace);
  await sendWorkerRequest({ op: "clear", namespace });
}

export async function getOpfsBinaryCacheStats(): Promise<OpfsCacheStats> {
  const res = await sendWorkerRequest({ op: "stats" });
  if (res?.ok && res.stats) return res.stats;
  return getMemoryFallback().stats();
}

export function resetOpfsBinaryCacheForTests(): void {
  workerInstance?.terminate();
  workerInstance = null;
  workerFailed = false;
  pendingCalls.clear();
  memoryFallback = null;
}
