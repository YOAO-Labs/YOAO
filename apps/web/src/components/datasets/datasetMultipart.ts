import { ApiError } from "@/api/client";
import { datasetsApi } from "@/api/datasets";
import { putWithProgress } from "@/utils/uploadQueue";

const PART_SIZE = 8 * 1024 * 1024;
export const MULTIPART_THRESHOLD = 4 * PART_SIZE;

interface Checkpoint {
  itemId: string;
  uploadId: string;
  completeKey: string;
}

function readCheckpoint(key: string): Checkpoint | null {
  const raw = localStorage.getItem(key);
  if (!raw) return null;
  const saved = JSON.parse(raw);
  if (
    typeof saved?.itemId === "string" &&
    /^[0-9a-f-]{36}$/i.test(saved.itemId) &&
    typeof saved.uploadId === "string" &&
    typeof saved.completeKey === "string"
  ) {
    return saved;
  }
  return null;
}

async function digest(data: ArrayBuffer) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return {
    hex: Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(""),
    checksum: btoa(String.fromCharCode(...bytes)),
  };
}

interface Transfer {
  datasetId: string;
  actorId: string | null;
  file: File;
  signal: AbortSignal;
  init: () => ReturnType<typeof datasetsApi.uploadInit>;
  submit: <T>(send: () => Promise<T>) => Promise<T>;
  progress: (percent: number) => void;
  checkActive: () => void;
  concurrency: number;
}

export async function uploadMultipart({
  datasetId,
  actorId,
  file,
  signal,
  init,
  submit,
  progress,
  checkActive,
  concurrency,
}: Transfer) {
  if (file.size > 5 * 1024 ** 3) throw new Error("单文件不能超过 5 GiB");
  if (!actorId) throw new Error("请登录后再上传大文件");
  if (!crypto.subtle) throw new Error("大文件校验需要使用 HTTPS 或 localhost");
  const parts: { body: Blob; hex: string; checksum: string }[] = [];
  for (let start = 0; start < file.size; start += PART_SIZE) {
    checkActive();
    const body = file.slice(start, start + PART_SIZE);
    parts.push({ body, ...(await digest(await body.arrayBuffer())) });
  }
  const manifest = { size_bytes: file.size, sha256: parts.map((part) => part.hex) };
  const identity = JSON.stringify([actorId, datasetId, file.name, file.type, manifest]);
  const key =
    "yoao:dataset-upload:" + (await digest(new TextEncoder().encode(identity).buffer)).hex;
  checkActive();
  let saved: Checkpoint | null;
  try {
    saved = readCheckpoint(key);
  } catch {
    throw new Error("无法读取续传记录，请检查浏览器的本地存储设置");
  }
  const itemId = saved?.itemId ?? (await init()).item_id;
  const completeKey = saved?.completeKey ?? crypto.randomUUID();
  const clearCheckpoint = () => {
    if (readCheckpoint(key)?.itemId === itemId) localStorage.removeItem(key);
  };
  const prepared = await submit(() =>
    datasetsApi.uploadParts(datasetId, itemId, {
      ...manifest,
      action: "prepare",
      upload_id: saved?.uploadId,
    }),
  ).catch((error) => {
    if (error instanceof ApiError && error.code === "upload_parts_expired") clearCheckpoint();
    throw error;
  });
  checkActive();
  if (!saved) {
    try {
      localStorage.setItem(
        key,
        JSON.stringify({ itemId, completeKey, uploadId: prepared.upload_id }),
      );
    } catch {
      await submit(() =>
        datasetsApi.uploadParts(datasetId, itemId, {
          ...manifest,
          action: "abort",
          upload_id: prepared.upload_id,
        }),
      );
      throw new Error("无法保存续传记录，请检查浏览器的本地存储空间");
    }
  }
  if (!prepared.ready) {
    const loaded = parts.map(({ body }) => body.size);
    for (const part of prepared.parts) loaded[part.number - 1] = 0;
    const report = () => progress((100 * loaded.reduce((a, b) => a + b, 0)) / file.size);
    report();
    let cursor = 0;
    let failed = false;
    async function transfer() {
      while (!failed && cursor < prepared.parts.length) {
        checkActive();
        const { number, url } = prepared.parts[cursor++];
        const { body, checksum } = parts[number - 1];
        try {
          await putWithProgress(
            url,
            body,
            "",
            (pct) => {
              loaded[number - 1] = (body.size * pct) / 100;
              report();
            },
            signal,
            checksum,
          );
          loaded[number - 1] = body.size;
          report();
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    }
    const results = await Promise.allSettled(Array.from({ length: concurrency }, transfer));
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
    await submit(() =>
      datasetsApi.uploadParts(datasetId, itemId, {
        ...manifest,
        action: "finish",
        upload_id: prepared.upload_id,
      }),
    );
  }
  progress(100);
  return { itemId, completeKey, clearCheckpoint };
}
