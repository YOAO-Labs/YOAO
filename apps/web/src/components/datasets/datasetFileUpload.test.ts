import { webcrypto, createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ApiError } from "@/api/client";
import { datasetsApi } from "@/api/datasets";
import * as queue from "@/utils/uploadQueue";
import { datasetFileTasks } from "./datasetFileUpload";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function start(count: number) {
  const controller = new AbortController();
  const current = vi.fn(() => true);
  const files = Array.from({ length: count }, (_, i) => new File(["video"], i + ".mp4"));
  const tasks = datasetFileTasks("dataset", files, current, "actor");
  const items = new Map<string, queue.QueueItem<string>>();
  for (const { id } of tasks) items.set(id, { id, progress: 0, status: "pending" });
  const finished = queue.runUploadQueue(tasks, items, {
    concurrency: 3,
    signal: controller.signal,
  });
  return { items: [...items.values()], finished, controller, current };
}

function mockUpload() {
  const init = vi.spyOn(datasetsApi, "uploadInit").mockImplementation(async (_, file) => ({
    item_id: file.file_name,
    upload_url: "signed/" + file.file_name,
    expires_in: 900,
  }));
  const put = vi.spyOn(queue, "putWithProgress").mockResolvedValue(undefined);
  const complete = vi
    .spyOn(datasetsApi, "uploadComplete")
    .mockImplementation(async (_, item_id) => ({
      status: "ok",
      linked_tasks: 0,
      item_id,
    }));
  return { init, put, complete };
}

const busy = new ApiError(409, "Conflict", { reason: "dataset_busy" });

it("serializes both kinds of dataset writes together while three PUTs can overlap", async () => {
  const { init, put, complete } = mockUpload();
  let writing = false;
  let transfers = 0;
  let peak = 0;
  const write = async () => {
    if (writing) throw busy;
    writing = true;
    await new Promise((resolve) => setTimeout(resolve, 10));
    writing = false;
  };
  init.mockImplementation(async (_, { file_name }) => {
    await write();
    return { item_id: file_name, upload_url: "signed/" + file_name, expires_in: 900 };
  });
  put.mockImplementation(async () => {
    peak = Math.max(peak, ++transfers);
    await new Promise((resolve) => setTimeout(resolve, 50));
    transfers--;
  });
  complete.mockImplementation(async (_, item_id) => {
    await write();
    return { status: "ok", item_id, linked_tasks: 0 };
  });
  const { items, finished } = start(6);
  await vi.runAllTimersAsync();
  await finished;
  expect(peak).toBe(3);
  expect(init).toHaveBeenCalledTimes(6);
  expect(complete).toHaveBeenCalledTimes(6);
  expect(items.map((item) => item.result)).toEqual([
    "0.mp4",
    "1.mp4",
    "2.mp4",
    "3.mp4",
    "4.mp4",
    "5.mp4",
  ]);
});

it("reuses the same per-stage keys and item on busy without resending the file", async () => {
  const { init, put, complete } = mockUpload();
  init.mockRejectedValueOnce(busy);
  complete.mockRejectedValueOnce(busy);
  const { items, finished } = start(1);
  await vi.runAllTimersAsync();
  await finished;
  expect(items[0].status).toBe("done");
  expect(put).toHaveBeenCalledTimes(1);
  expect(init.mock.calls[1]).toEqual(init.mock.calls[0]);
  expect(complete.mock.calls[1]).toEqual(complete.mock.calls[0]);
  expect(complete.mock.calls[0][2]?.idempotencyKey).not.toBe(init.mock.calls[0][2]?.idempotencyKey);
});

it("bounds busy retries, reports a duplicate without retrying and releases the queue", async () => {
  const { init, put, complete } = mockUpload();
  init.mockImplementation(async (_, { file_name }) => {
    if (file_name === "0.mp4") throw busy;
    return { item_id: file_name, upload_url: "signed/" + file_name, expires_in: 900 };
  });
  complete.mockRejectedValueOnce(new ApiError(409, "Conflict", { duplicate_of: "prior" }));
  const { items, finished } = start(3);
  await vi.runAllTimersAsync();
  await finished;
  expect(items.map((item) => item.status)).toEqual(["error", "error", "done"]);
  expect(items[0].error).toContain("繁忙");
  expect(items[1].error).toContain("相同");
  expect(put).toHaveBeenCalledTimes(2);
  expect(complete).toHaveBeenCalledTimes(2);
});

it.each(["cancel", "session change"])(
  "stops retrying and skips queued work after %s",
  async (mode) => {
    const { init, put } = mockUpload();
    init.mockRejectedValueOnce(busy);
    const { controller, current, finished } = start(4);
    await vi.advanceTimersByTimeAsync(0);
    expect(init).toHaveBeenCalledTimes(1);
    if (mode === "cancel") controller.abort();
    else current.mockReturnValue(false);
    await vi.runAllTimersAsync();
    await finished;
    expect(init).toHaveBeenCalledTimes(1);
    expect(put).not.toHaveBeenCalled();
  },
);

function largeUpload() {
  vi.stubGlobal("crypto", webcrypto);
  const mocks = mockUpload();
  const itemId = crypto.randomUUID();
  mocks.init.mockResolvedValue({ item_id: itemId, upload_url: "unused", expires_in: 900 });
  const file = new File([], "travel.mp4");
  const size = 8 * 1024 ** 2;
  Object.defineProperty(file, "size", { value: size * 4 });
  vi.spyOn(file, "slice").mockImplementation((start) => {
    const blob = new Blob();
    Object.defineProperty(blob, "size", { value: size });
    blob.arrayBuffer = async () => Uint8Array.of((start ?? 0) / size).buffer;
    return blob;
  });
  const parts = vi.spyOn(datasetsApi, "uploadParts");
  const run = (actorId = "account") =>
    datasetFileTasks("dataset", [file], () => true, actorId)[0].worker(
      new AbortController().signal,
      vi.fn(),
    );
  return { ...mocks, parts, run, itemId };
}

function planned(...numbers: number[]) {
  return {
    upload_id: "token",
    ready: false,
    parts: numbers.map((number) => ({ number, url: "part-" + number })),
  };
}

it("resumes missing chunks only and reuses the completion UUID after a lost reply", async () => {
  const { init, parts, put, complete, run, itemId } = largeUpload();
  parts
    .mockResolvedValueOnce(planned(1, 2, 3, 4))
    .mockResolvedValueOnce(planned(2, 4))
    .mockResolvedValue({ ...planned(), ready: true });
  put.mockRejectedValueOnce(new Error("offline"));
  await expect(run()).rejects.toThrow("offline");
  expect(complete).not.toHaveBeenCalled();
  expect(put).toHaveBeenCalledTimes(3);
  put.mockClear();
  complete.mockRejectedValueOnce(new Error("lost reply"));
  await expect(run()).rejects.toThrow("lost reply");
  expect(put.mock.calls.map(([url]) => url)).toEqual(["part-2", "part-4"]);
  expect(put.mock.calls[0][5]).toBe(createHash("sha256").update(Uint8Array.of(1)).digest("base64"));
  expect(parts.mock.calls[1][2]).toMatchObject({ action: "prepare", upload_id: "token" });
  expect(parts.mock.calls[2][2]).toMatchObject({ action: "finish", upload_id: "token" });
  expect(await run()).toBe(itemId);
  expect(init).toHaveBeenCalledTimes(1);
  expect(put).toHaveBeenCalledTimes(2);
  expect(complete.mock.calls[1]).toEqual(complete.mock.calls[0]);
  expect(localStorage.length).toBe(0);
});

it("isolates checkpoints by actor and drops expired and duplicate transfers", async () => {
  const { init, parts, run, put, complete } = largeUpload();
  parts
    .mockResolvedValueOnce(planned(1))
    .mockResolvedValueOnce(planned(1))
    .mockRejectedValueOnce(new ApiError(410, "expired", { code: "upload_parts_expired" }))
    .mockResolvedValue({ ...planned(), ready: true });
  put.mockRejectedValue(new Error("offline"));
  await expect(run()).rejects.toThrow("offline");
  await expect(run("other")).rejects.toThrow("offline");
  expect(init).toHaveBeenCalledTimes(2);
  expect(localStorage.length).toBe(2);
  await expect(run()).rejects.toThrow("expired");
  expect(localStorage.length).toBe(1);
  complete.mockRejectedValueOnce(new ApiError(409, "duplicate", { duplicate_of: "prior" }));
  await expect(run("other")).rejects.toThrow("相同");
  expect(localStorage.length).toBe(0);
});
