import { isOriginalOwnerCurrent, type OriginalOwner, type OriginalResource } from "@/api/originals";
import { readOriginalImage } from "./originalImageCache";
import { createOriginalImageAddress } from "./originalImageDisplay";

export function loadOriginalImage(resource: OriginalResource, owner: OriginalOwner) {
  const controller = new AbortController();
  const { signal } = controller;
  let address: Awaited<ReturnType<typeof createOriginalImageAddress>> | undefined;
  let image: HTMLImageElement | undefined;

  function dispose() {
    controller.abort();
    if (image) image.src = "";
    image = undefined;
    address?.release();
    address = undefined;
  }

  function ensureCurrent() {
    signal.throwIfAborted();
    if (!isOriginalOwnerCurrent(owner)) throw new DOMException("Image owner retired", "AbortError");
  }

  async function prepare() {
    const download = await readOriginalImage(resource, { owner, signal });
    ensureCurrent();
    if (!download) return null;
    address = await createOriginalImageAddress(download.blob, signal);
    ensureCurrent();
    image = new Image();
    image.src = address.url;
    try {
      await image.decode();
    } catch {
      ensureCurrent();
      throw new Error("浏览器无法解码此图片格式；可以下载已核验原件");
    }
    ensureCurrent();
    return { identity: download.identity, url: address.url, image };
  }

  const ready = prepare().catch((error) => {
    dispose();
    throw error;
  });
  return { ready, dispose };
}
