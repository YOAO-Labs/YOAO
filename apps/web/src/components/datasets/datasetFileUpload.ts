import { ApiError } from "@/api/client";
import { datasetsApi } from "@/api/datasets";
import { putWithProgress, UPLOAD_ABORTED_MESSAGE, type QueueTask } from "@/utils/uploadQueue";
import { MULTIPART_THRESHOLD, uploadMultipart } from "./datasetMultipart";

const BUSY_DELAYS_MS = [250, 500, 1000, 2000, 4000];

function waitForDataset(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(new Error(UPLOAD_ABORTED_MESSAGE));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}

export function datasetFileTasks(
  datasetId: string,
  files: File[],
  current: () => boolean,
  actorId: string | null,
): QueueTask<string>[] {
  function checkActive(signal: AbortSignal) {
    if (signal.aborted) throw new Error(UPLOAD_ABORTED_MESSAGE);
    if (!current()) throw new Error("导入会话已结束");
  }

  let tail = Promise.resolve();
  function submit<T>(signal: AbortSignal, send: () => Promise<T>): Promise<T> {
    const result = tail.then(async () => {
      for (let attempt = 0; ; attempt++) {
        checkActive(signal);
        try {
          return await send();
        } catch (error) {
          if (!(error instanceof ApiError) || error.status !== 409) throw error;
          if (error.reason !== "dataset_busy") throw error;
          const delay = BUSY_DELAYS_MS[attempt];
          if (delay === undefined) throw new Error("数据集仍然繁忙，请稍后重试此文件");
          await waitForDataset(delay, signal);
        }
      }
    });
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  return files.map((file, index) => ({
    id: String(index),
    worker: async (signal, onProgress) => {
      const contentType = file.type || "application/octet-stream";
      const initKey = crypto.randomUUID();
      const init = () =>
        submit(signal, () =>
          datasetsApi.uploadInit(
            datasetId,
            { file_name: file.name, content_type: contentType },
            { idempotencyKey: initKey },
          ),
        );
      const progress = (pct: number) => {
        if (current() && !signal.aborted) onProgress(pct);
      };
      let itemId: string;
      let completeKey: string;
      let clearCheckpoint: (() => void) | undefined;
      if (file.size >= MULTIPART_THRESHOLD) {
        const upload = await uploadMultipart({
          datasetId,
          actorId,
          file,
          signal,
          init,
          progress,
          checkActive: () => checkActive(signal),
          submit: (send) => submit(signal, send),
          concurrency: files.length === 1 ? 3 : 1,
        });
        ({ itemId, completeKey, clearCheckpoint } = upload);
      } else {
        const upload = await init();
        checkActive(signal);
        await putWithProgress(upload.upload_url, file, contentType, progress, signal);
        itemId = upload.item_id;
        completeKey = crypto.randomUUID();
      }
      try {
        await submit(signal, () =>
          datasetsApi.uploadComplete(datasetId, itemId, { idempotencyKey: completeKey }),
        );
      } catch (error) {
        const detail = error instanceof ApiError && error.status === 409 && error.detailRaw;
        if (detail && typeof detail === "object" && "duplicate_of" in detail) {
          clearCheckpoint?.();
          throw new Error("数据集中已存在内容相同的文件");
        }
        throw error;
      }
      clearCheckpoint?.();
      return itemId;
    },
  }));
}
