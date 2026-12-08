async function readBlob(blob: Blob, signal?: AbortSignal): Promise<ArrayBuffer> {
  signal?.throwIfAborted();
  if (typeof blob.arrayBuffer === "function") {
    const buffer = await blob.arrayBuffer();
    signal?.throwIfAborted();
    return buffer;
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const abort = () => reader.abort();
    const cleanup = () => signal?.removeEventListener("abort", abort);
    reader.onload = () => {
      cleanup();
      if (signal?.aborted) reject(new DOMException("Image read aborted", "AbortError"));
      else resolve(reader.result as ArrayBuffer);
    };
    reader.onerror = () => {
      cleanup();
      reject(new Error("无法读取原件图片，请重试"));
    };
    reader.onabort = () => {
      cleanup();
      reject(new DOMException("Image read aborted", "AbortError"));
    };
    signal?.addEventListener("abort", abort, { once: true });
    reader.readAsArrayBuffer(blob);
  });
}

const FAST_HEADER_BYTES = 32;
const HEADER_BYTES = 128 * 1024;
const imageTypes = new WeakMap<Blob, string | null>();

function sniffBinaryImageType(bytes: Uint8Array): string | null {
  const starts = (...prefix: number[]) => prefix.every((value, index) => bytes[index] === value);
  const ascii = (start: number, end: number) => String.fromCharCode(...bytes.slice(start, end));
  if (starts(137, 80, 78, 71, 13, 10, 26, 10)) return "image/png";
  if (starts(255, 216, 255)) return "image/jpeg";
  if (["GIF87a", "GIF89a"].includes(ascii(0, 6))) return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (ascii(0, 2) === "BM") return "image/bmp";
  if (
    starts(73, 73, 42, 0) ||
    starts(77, 77, 0, 42) ||
    starts(73, 73, 43, 0) ||
    starts(77, 77, 0, 43)
  )
    return "image/tiff";
  return null;
}

function sniffImageType(bytes: Uint8Array): string | null {
  const binary = sniffBinaryImageType(bytes);
  if (binary) return binary;
  const starts = (...prefix: number[]) => prefix.every((value, index) => bytes[index] === value);
  const encoding = starts(255, 254) ? "utf-16le" : starts(254, 255) ? "utf-16be" : "utf-8";
  const text = new TextDecoder(encoding).decode(bytes).replace(/^\uFEFF/, "");
  const root = text
    .replace(/^\s*(?:<\?xml[\s\S]*?\?>\s*)?/, "")
    .replace(/^(?:<!--[\s\S]*?-->\s*)*/, "")
    .replace(/^<!DOCTYPE\s+svg\b(?:[^>[]|\[[\s\S]*?\])*>\s*/i, "");
  return /^<svg(?:\s|>)/i.test(root) ? "image/svg+xml" : null;
}

export async function readOriginalImageBody(response: Response, size: number): Promise<Blob> {
  if (size > HEADER_BYTES) return response.blob();
  const buffer = await response.arrayBuffer();
  const blob = new Blob([buffer], { type: "application/octet-stream" });
  imageTypes.set(
    blob,
    sniffImageType(new Uint8Array(buffer, 0, Math.min(buffer.byteLength, HEADER_BYTES))),
  );
  return blob;
}

export async function typedOriginalImageBlob(blob: Blob, signal?: AbortSignal): Promise<Blob> {
  signal?.throwIfAborted();
  let type = imageTypes.get(blob);
  if (type === undefined) {
    const headBytes = await readBlob(blob.slice(0, FAST_HEADER_BYTES), signal);
    signal?.throwIfAborted();
    type = sniffBinaryImageType(new Uint8Array(headBytes));
    if (!type) {
      const bytes = await readBlob(blob.slice(0, HEADER_BYTES), signal);
      signal?.throwIfAborted();
      type = sniffImageType(new Uint8Array(bytes));
    }
    imageTypes.set(blob, type);
  }
  if (!type) throw new Error("无法识别原件图片格式；可以下载已核验原件");
  return blob.type === type ? blob : blob.slice(0, blob.size, type);
}

export async function createOriginalImageAddress(blob: Blob, signal?: AbortSignal) {
  const typed = await typedOriginalImageBlob(blob, signal);
  signal?.throwIfAborted();
  if (typed.type === "image/svg+xml") {
    const url = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      const abort = () => reader.abort();
      const cleanup = () => signal?.removeEventListener("abort", abort);
      reader.onload = () => {
        cleanup();
        if (signal?.aborted || typeof reader.result !== "string")
          reject(new DOMException("Image read aborted", "AbortError"));
        else resolve(reader.result);
      };
      reader.onerror = () => {
        cleanup();
        reject(new Error("无法读取 SVG 原件，请重试"));
      };
      reader.onabort = () => {
        cleanup();
        reject(new DOMException("Image read aborted", "AbortError"));
      };
      signal?.addEventListener("abort", abort, { once: true });
      reader.readAsDataURL(typed);
    });
    signal?.throwIfAborted();
    return { url, release() {} };
  }
  const url = URL.createObjectURL(typed);
  let released = false;
  return {
    url,
    release() {
      if (!released) URL.revokeObjectURL(url);
      released = true;
    },
  };
}
