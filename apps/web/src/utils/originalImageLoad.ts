import { isOriginalOwnerCurrent, type OriginalOwner, type OriginalResource } from "@/api/originals";
import { readOriginalImage } from "./originalImageCache";
import { createOriginalImageAddress } from "./originalImageDisplay";
import { getDecodedOriginalImage, putDecodedOriginalImage } from "./verifiedAssetCache";

interface DecodedLoadResult {
  identity: Awaited<ReturnType<typeof readOriginalImage>> extends infer R
    ? R extends { identity: infer I }
      ? I
      : never
    : never;
  url: string;
  image: HTMLImageElement;
}

interface InflightDecodedLoad {
  owner: OriginalOwner;
  controller: AbortController;
  consumers: number;
  settled: boolean;
  promise: Promise<DecodedLoadResult | null>;
}

const inflightDecodedLoads = new Map<string, InflightDecodedLoad>();

function inflightKey(owner: OriginalOwner, resourcePath: string): string {
  return JSON.stringify([owner.userId, owner.sessionId, resourcePath]);
}

function resourceCacheKey(resource: OriginalResource): string {
  return JSON.stringify(resource);
}

export function loadOriginalImage(
  resource: OriginalResource,
  owner: OriginalOwner,
  priority: "active" | "prefetch" = "active",
) {
  const resourcePath = resourceCacheKey(resource);
  const cached = getDecodedOriginalImage(owner, resourcePath);
  if (cached) {
    return {
      ready: Promise.resolve({
        identity: cached.identity,
        url: cached.url,
        image: cached.image,
      }),
      dispose() {
        return;
      },
    };
  }

  const key = inflightKey(owner, resourcePath);
  let entry = inflightDecodedLoads.get(key);
  if (!entry || entry.controller.signal.aborted || !isOriginalOwnerCurrent(entry.owner)) {
    const controller = new AbortController();
    const { signal } = controller;
    let address: Awaited<ReturnType<typeof createOriginalImageAddress>> | undefined;
    let image: HTMLImageElement | undefined;
    let pooled = false;

    const cleanupLocal = () => {
      if (pooled) return;
      if (image) image.src = "";
      image = undefined;
      address?.release();
      address = undefined;
    };

    const ensureCurrent = () => {
      signal.throwIfAborted();
      if (!isOriginalOwnerCurrent(owner))
        throw new DOMException("Image owner retired", "AbortError");
    };

    const prepare = async (): Promise<DecodedLoadResult | null> => {
      const download = await readOriginalImage(resource, { owner, signal, priority });
      ensureCurrent();
      if (!download) return null;
      const hitAfterRead = getDecodedOriginalImage(owner, resourcePath);
      if (hitAfterRead && hitAfterRead.identity.sha256 === download.identity.sha256) {
        pooled = true;
        return {
          identity: hitAfterRead.identity,
          url: hitAfterRead.url,
          image: hitAfterRead.image,
        };
      }
      address = await createOriginalImageAddress(download.blob, signal);
      ensureCurrent();
      image = new Image();
      image.decoding = "async";
      image.src = address.url;
      try {
        await image.decode();
      } catch {
        ensureCurrent();
        throw new Error("浏览器无法解码此图片格式；可以下载已核验原件");
      }
      ensureCurrent();
      const stored = putDecodedOriginalImage(owner, resourcePath, {
        identity: download.identity,
        url: address.url,
        image,
      });
      pooled = true;
      return { identity: stored.identity, url: stored.url, image: stored.image };
    };

    const created: InflightDecodedLoad = {
      owner,
      controller,
      consumers: 0,
      settled: false,
      promise: null!,
    };
    created.promise = prepare()
      .catch((error) => {
        cleanupLocal();
        throw error;
      })
      .finally(() => {
        created.settled = true;
        if (inflightDecodedLoads.get(key) === created) {
          inflightDecodedLoads.delete(key);
        }
      });
    inflightDecodedLoads.set(key, created);
    entry = created;
  }

  const shared = entry;
  shared.consumers += 1;
  let disposed = false;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    shared.consumers = Math.max(0, shared.consumers - 1);
    if (shared.consumers === 0) {
      shared.controller.abort();
      if (inflightDecodedLoads.get(key) === shared) {
        inflightDecodedLoads.delete(key);
      }
    }
  };

  return { ready: shared.promise, dispose };
}

export function prefetchDecodedOriginalImage(
  resource: OriginalResource,
  owner: OriginalOwner,
  signal: AbortSignal,
): Promise<void> {
  const load = loadOriginalImage(resource, owner, "prefetch");
  const onAbort = () => load.dispose();
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) {
    load.dispose();
    return Promise.resolve();
  }
  return load.ready
    .then(() => undefined)
    .catch(() => undefined)
    .finally(() => signal.removeEventListener("abort", onAbort));
}
