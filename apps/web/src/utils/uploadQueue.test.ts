import { afterEach, describe, expect, it, vi } from "vitest";

import {
  putWithProgress,
  runUploadQueue,
  UPLOAD_ABORTED_MESSAGE,
  type QueueItem,
} from "./uploadQueue";

describe("uploadQueue", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("aborts in-flight XHR via AbortSignal in putWithProgress", async () => {
    const abortSpy = vi.fn();
    let created = 0;

    class MockXhr {
      status = 0;
      upload = { onprogress: null as ((e: ProgressEvent) => void) | null };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      open = vi.fn();
      setRequestHeader = vi.fn();
      send = vi.fn();
      abort = () => {
        abortSpy();
        this.onabort?.();
      };
      constructor() {
        created += 1;
      }
    }

    vi.stubGlobal("XMLHttpRequest", MockXhr);

    const controller = new AbortController();
    const file = new File(["abc"], "a.jpg", { type: "image/jpeg" });
    const promise = putWithProgress("https://storage.local/put", file, () => {}, controller.signal);

    expect(created).toBe(1);
    controller.abort();

    await expect(promise).rejects.toThrow(UPLOAD_ABORTED_MESSAGE);
    expect(abortSpy).toHaveBeenCalledTimes(1);
  });

  it("rejects immediately when putWithProgress receives an already-aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();
    const file = new File(["abc"], "a.jpg", { type: "image/jpeg" });
    await expect(
      putWithProgress("https://storage.local/put", file, () => {}, controller.signal),
    ).rejects.toThrow(UPLOAD_ABORTED_MESSAGE);
  });

  it("marks running and pending queue items cancelled when AbortSignal fires", async () => {
    const controller = new AbortController();
    const started: string[] = [];
    const items = new Map<string, QueueItem<string>>([
      ["0", { id: "0", status: "pending", progress: 0 }],
      ["1", { id: "1", status: "pending", progress: 0 }],
    ]);

    const tasks = [
      {
        id: "0",
        worker: (signal: AbortSignal) =>
          new Promise<string>((_resolve, reject) => {
            started.push("0");
            signal.addEventListener("abort", () => reject(new Error(UPLOAD_ABORTED_MESSAGE)), {
              once: true,
            });
          }),
      },
      {
        id: "1",
        worker: async () => {
          started.push("1");
          return "done-1";
        },
      },
    ];

    const runPromise = runUploadQueue(tasks, items, {
      concurrency: 1,
      signal: controller.signal,
    });

    await Promise.resolve();
    controller.abort();
    await runPromise;

    expect(started).toEqual(["0"]);
    expect(items.get("0")?.status).toBe("cancelled");
    expect(items.get("1")?.status).toBe("cancelled");
  });
});
