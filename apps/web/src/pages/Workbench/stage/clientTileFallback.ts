import { syncWorkerAssetAuthorization } from "@/api/desktopAssetBootstrap";
import { originalOwnerKey } from "@/api/originals";
import { readOpfsBinary, writeOpfsBinary } from "@/utils/opfsBinaryCache";
import type { DecodedImageTile } from "./imageTileScheduler";
import {
  CLIENT_TIFF_CACHE_VERSION,
  type ClientTiffDisplay,
  type ClientTiffOperation,
  type ClientTiffWorkerRequest,
  type ClientTiffWorkerResponse,
} from "./clientTileFallback.protocol";

let workerRef: Worker | null = null;
let stopWorkerAuthSync: (() => void) | null = null;
let workerFailed = false;
let nextId = 1;
const pending = new Map<number, (response: ClientTiffWorkerResponse | null) => void>();

function ensureWorker(): Worker | null {
  if (workerFailed || typeof window === "undefined" || typeof Worker === "undefined") return null;
  if (workerRef) return workerRef;
  let worker: Worker | null = null;
  try {
    worker = new Worker(new URL("./clientTileFallback.worker.ts", import.meta.url), {
      type: "module",
    });
    stopWorkerAuthSync?.();
    stopWorkerAuthSync = null;
    stopWorkerAuthSync = syncWorkerAssetAuthorization(worker);
    worker.onmessage = (event: MessageEvent<ClientTiffWorkerResponse>) => {
      const response = event.data;
      const finish = pending.get(response.id);
      if (finish) finish(response);
      else if (response.ok && response.op === "decodeTile") response.bitmap.close();
    };
    worker.onerror = () => {
      workerFailed = true;
      stopWorkerAuthSync?.();
      stopWorkerAuthSync = null;
      worker?.terminate();
      workerRef = null;
      for (const finish of pending.values()) finish(null);
    };
    workerRef = worker;
    return worker;
  } catch {
    stopWorkerAuthSync?.();
    stopWorkerAuthSync = null;
    worker?.terminate();
    workerFailed = true;
    return null;
  }
}

function sendWorker(
  operation: ClientTiffOperation,
  signal?: AbortSignal,
): Promise<ClientTiffWorkerResponse | null> {
  if (signal?.aborted) return Promise.resolve(null);
  const worker = ensureWorker();
  if (!worker) return Promise.resolve(null);
  const id = nextId++;
  return new Promise((resolve) => {
    const onAbort = () => {
      finish(null);
      const cancel: ClientTiffWorkerRequest = { id, op: "cancel" };
      worker.postMessage(cancel);
    };
    const finish = (response: ClientTiffWorkerResponse | null) => {
      pending.delete(id);
      signal?.removeEventListener("abort", onAbort);
      resolve(response);
    };
    pending.set(id, finish);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const request: ClientTiffWorkerRequest = { ...operation, id };
      worker.postMessage(request);
    } catch {
      finish(null);
    }
  });
}

export function isClientTiffCandidateUrl(url: string | null | undefined): boolean {
  return !!url && /\.(?:tif|tiff)(?:$|[?#])/i.test(url);
}

export async function probeClientTiffManifest(
  url: string,
  sourceFingerprint: string,
  signal?: AbortSignal,
) {
  const response = await sendWorker({ op: "probe", url, sourceFingerprint }, signal);
  return response?.ok && response.op === "probe" ? response.probe : null;
}

export async function readClientTiffOverview(url: string, signal: AbortSignal) {
  const response = await sendWorker({ op: "readOverview", url }, signal);
  return response?.ok && response.op === "readOverview" ? response.samples : null;
}

function decodedBitmap(bitmap: ImageBitmap): DecodedImageTile {
  return {
    image: bitmap,
    width: bitmap.width,
    height: bitmap.height,
    kind: "bitmap",
    hasObjectUrl: false,
    release: () => bitmap.close(),
  };
}

async function cacheBitmap(bitmap: ImageBitmap, key: string) {
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.drawImage(bitmap, 0, 0);
  const blob = await canvas.convertToBlob({ type: "image/webp", quality: 0.9 });
  await writeOpfsBinary("image-tiles-v1", key, new Uint8Array(await blob.arrayBuffer()));
}

export async function decodeClientTiffTile(args: {
  url: string;
  sourceFingerprint: string;
  level: number;
  x: number;
  y: number;
  width: number;
  height: number;
  display?: ClientTiffDisplay;
  signal?: AbortSignal;
}): Promise<DecodedImageTile | null> {
  if (args.signal?.aborted) return null;
  const opfsKey = args.display
    ? null
    : `${originalOwnerKey()}|${CLIENT_TIFF_CACHE_VERSION}|${args.sourceFingerprint}|${args.level}/${args.x}/${args.y}`;
  if (opfsKey && typeof createImageBitmap === "function") {
    const cached = await readOpfsBinary("image-tiles-v1", opfsKey);
    if (args.signal?.aborted) return null;
    if (cached) {
      let bitmap: ImageBitmap | null;
      try {
        const copy = Uint8Array.from(cached);
        bitmap = await createImageBitmap(new Blob([copy], { type: "image/webp" }));
      } catch {
        bitmap = null;
      }
      if (
        bitmap &&
        !args.signal?.aborted &&
        bitmap.width === args.width &&
        bitmap.height === args.height
      ) {
        return decodedBitmap(bitmap);
      }
      bitmap?.close();
    }
  }

  const { url, level, x, y, display, signal } = args;
  const response = await sendWorker({ op: "decodeTile", url, level, x, y, display }, signal);
  if (!response?.ok || response.op !== "decodeTile") return null;
  const { bitmap } = response;
  if (signal?.aborted || bitmap.width !== args.width || bitmap.height !== args.height) {
    bitmap.close();
    return null;
  }
  if (opfsKey && typeof OffscreenCanvas !== "undefined") {
    void cacheBitmap(bitmap, opfsKey).catch(() => undefined);
  }
  return decodedBitmap(bitmap);
}
