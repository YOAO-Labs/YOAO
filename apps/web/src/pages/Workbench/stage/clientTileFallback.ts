import { originalOwnerKey } from "@/api/originals";
import { readOpfsBinary, writeOpfsBinary } from "@/utils/opfsBinaryCache";
import type { ImagePyramidManifestV1 } from "./imagePyramid";
import type { DecodedImageTile } from "./imageTileScheduler";

type WorkerResponse =
  | { id: number; ok: true; op: "probe"; manifest: ImagePyramidManifestV1 }
  | { id: number; ok: true; op: "decodeTile"; bitmap: ImageBitmap; width: number; height: number }
  | { id: number; ok: true; op: "ack" }
  | { id: number; ok: false; error: string };

interface PendingCall {
  resolve: (res: WorkerResponse | null) => void;
  cancelled: boolean;
}

let workerRef: Worker | null = null;
let workerFailed = false;
let nextId = 1;
const pending = new Map<number, PendingCall>();

function ensureWorker(): Worker | null {
  if (workerFailed || typeof window === "undefined" || typeof Worker === "undefined") return null;
  if (workerRef) return workerRef;
  try {
    const worker = new Worker(new URL("./clientTileFallback.worker.ts", import.meta.url), {
      type: "module",
    });
    worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const res = event.data;
      const call = pending.get(res.id);
      if (!call) {
        if (res.ok && res.op === "decodeTile") res.bitmap.close();
        return;
      }
      pending.delete(res.id);
      if (call.cancelled) {
        if (res.ok && res.op === "decodeTile") res.bitmap.close();
        call.resolve(null);
        return;
      }
      call.resolve(res);
    };
    worker.onerror = () => {
      workerFailed = true;
      worker.terminate();
      if (workerRef === worker) workerRef = null;
      for (const [id, call] of pending.entries()) {
        pending.delete(id);
        call.resolve(null);
      }
    };
    workerRef = worker;
    return worker;
  } catch {
    workerFailed = true;
    return null;
  }
}

function sendWorker(
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<WorkerResponse | null> {
  if (signal?.aborted) return Promise.resolve(null);
  const worker = ensureWorker();
  if (!worker) return Promise.resolve(null);
  const id = nextId++;
  return new Promise((resolve) => {
    const call: PendingCall = { resolve, cancelled: false };
    pending.set(id, call);
    const onAbort = () => {
      call.cancelled = true;
      resolve(null);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const orig = call.resolve;
    call.resolve = (res) => {
      signal?.removeEventListener("abort", onAbort);
      orig(res);
    };
    try {
      worker.postMessage({ ...payload, id });
    } catch {
      pending.delete(id);
      signal?.removeEventListener("abort", onAbort);
      resolve(null);
    }
  });
}

export function isClientTiffCandidateUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  return /\.(?:tif|tiff)(?:$|[?#])/i.test(url);
}

export async function probeClientTiffManifest(
  url: string,
  sourceFingerprint: string,
  signal?: AbortSignal,
): Promise<ImagePyramidManifestV1 | null> {
  const res = await sendWorker({ op: "probe", url, sourceFingerprint }, signal);
  if (!res || !res.ok || res.op !== "probe") return null;
  return res.manifest;
}

export async function decodeClientTiffTile(args: {
  url: string;
  sourceFingerprint: string;
  level: number;
  x: number;
  y: number;
  signal?: AbortSignal;
}): Promise<DecodedImageTile | null> {
  const opfsKey = `${originalOwnerKey()}|client-tiff|${args.sourceFingerprint}|${args.level}/${args.x}/${args.y}`;
  const cached = await readOpfsBinary("image-tiles-v1", opfsKey);
  if (cached && !args.signal?.aborted && typeof createImageBitmap === "function") {
    try {
      const copy = new Uint8Array(cached.byteLength);
      copy.set(cached);
      const bitmap = await createImageBitmap(new Blob([copy.buffer], { type: "image/webp" }));
      return {
        image: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        kind: "bitmap",
        hasObjectUrl: false,
        release: () => bitmap.close(),
      };
    } catch {
      void 0;
    }
  }

  const res = await sendWorker(
    { op: "decodeTile", url: args.url, level: args.level, x: args.x, y: args.y },
    args.signal,
  );
  if (!res || !res.ok || res.op !== "decodeTile") return null;

  if (typeof OffscreenCanvas !== "undefined") {
    try {
      const canvas = new OffscreenCanvas(res.width, res.height);
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.drawImage(res.bitmap, 0, 0);
        const blob = await canvas.convertToBlob({ type: "image/webp", quality: 0.9 });
        const buf = await blob.arrayBuffer();
        void writeOpfsBinary("image-tiles-v1", opfsKey, new Uint8Array(buf)).catch(() => undefined);
      }
    } catch {
      void 0;
    }
  }

  return {
    image: res.bitmap,
    width: res.width,
    height: res.height,
    kind: "bitmap",
    hasObjectUrl: false,
    release: () => res.bitmap.close(),
  };
}
