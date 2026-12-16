export type QueueItemStatus = "pending" | "running" | "done" | "error" | "cancelled";

export interface QueueItem<T = unknown> {
  id: string;
  status: QueueItemStatus;
  progress: number;
  error?: string;
  result?: T;
}

export type QueueWorker<T> = (signal: AbortSignal, onProgress: (pct: number) => void) => Promise<T>;

export interface QueueTask<T> {
  id: string;
  worker: QueueWorker<T>;
}

interface RunOptions {
  concurrency?: number;
  signal?: AbortSignal;
  onUpdate?: () => void;
}

export const UPLOAD_ABORTED_MESSAGE = "上传已取消";

export async function runUploadQueue<T>(
  tasks: QueueTask<T>[],
  items: Map<string, QueueItem<T>>,
  opts: RunOptions = {},
): Promise<void> {
  const concurrency = Math.max(1, opts.concurrency ?? 3);
  const signal = opts.signal ?? new AbortController().signal;
  const notify = () => opts.onUpdate?.();
  let cursor = 0;

  const markRemainingCancelled = () => {
    let changed = false;
    for (const item of items.values()) {
      if (item.status === "pending") {
        item.status = "cancelled";
        item.error = UPLOAD_ABORTED_MESSAGE;
        changed = true;
      }
    }
    if (changed) notify();
  };

  if (signal.aborted) {
    markRemainingCancelled();
    return;
  }

  const runOne = async (): Promise<void> => {
    while (cursor < tasks.length) {
      if (signal.aborted) {
        markRemainingCancelled();
        return;
      }
      const idx = cursor++;
      const task = tasks[idx];
      const it = items.get(task.id);
      if (!it) continue;
      if (signal.aborted) {
        it.status = "cancelled";
        it.error = UPLOAD_ABORTED_MESSAGE;
        notify();
        return;
      }
      it.status = "running";
      it.progress = 0;
      it.error = undefined;
      notify();
      try {
        const result = await task.worker(signal, (pct) => {
          if (signal.aborted) return;
          it.progress = Math.max(0, Math.min(100, pct));
          notify();
        });
        if (signal.aborted) {
          it.status = "cancelled";
          it.error = UPLOAD_ABORTED_MESSAGE;
        } else {
          it.status = "done";
          it.progress = 100;
          it.result = result;
        }
      } catch (err) {
        if (signal.aborted) {
          it.status = "cancelled";
          it.error = UPLOAD_ABORTED_MESSAGE;
        } else {
          it.status = "error";
          it.error = err instanceof Error ? err.message : String(err);
        }
      }
      notify();
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => runOne()));
  if (signal.aborted) {
    markRemainingCancelled();
  }
}

export function putWithProgress(
  url: string,
  file: Blob,
  contentType: string,
  onProgress: (pct: number) => void,
  signal?: AbortSignal,
  checksum?: string,
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error(UPLOAD_ABORTED_MESSAGE));
  }
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const cleanup = () => {
      signal?.removeEventListener?.("abort", handleAbort);
    };
    const handleAbort = () => {
      xhr.abort();
    };
    signal?.addEventListener?.("abort", handleAbort, { once: true });

    xhr.open("PUT", url);
    if (checksum) xhr.setRequestHeader("x-amz-checksum-sha256", checksum);
    else xhr.setRequestHeader("Content-Type", contentType);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress((e.loaded / e.total) * 100);
    };
    xhr.onload = () => {
      cleanup();
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(new Error(`上传失败 (HTTP ${xhr.status})`));
    };
    xhr.onerror = () => {
      cleanup();
      reject(new Error("网络错误，请检查 MinIO/CORS 配置"));
    };
    xhr.onabort = () => {
      cleanup();
      reject(new Error(UPLOAD_ABORTED_MESSAGE));
    };
    xhr.send(file);
  });
}
