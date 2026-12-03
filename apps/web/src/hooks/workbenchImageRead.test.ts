import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { captureOriginalOwner } from "@/api/originals";
import { useAuthStore } from "@/stores/authStore";
import type { TaskResponse } from "@/types";
import { readOriginalImage } from "@/utils/originalImageCache";
import { createWorkbenchImageRead } from "./workbenchImageRead";

vi.mock("@/utils/originalImageCache", () => ({ readOriginalImage: vi.fn() }));

const task = {
  id: "photo",
  project_id: "project",
  file_type: "image",
  dataset_item_id: "item",
  original_identity_path: "/api/v1/files/tasks/photo/original-identity",
} as TaskResponse;
const target = { kind: "task" as const, taskId: task.id };
const user = { id: "reader" } as NonNullable<ReturnType<typeof useAuthStore.getState>["user"]>;
beforeEach(() => {
  useAuthStore.getState().setAuth("token", user);
  vi.mocked(readOriginalImage).mockReset().mockResolvedValue(null);
});
afterEach(() => useAuthStore.getState().logout());

it("hands off one in-flight request and forwards cancellation only to its owner", async () => {
  const owner = captureOriginalOwner()!;
  const read = createWorkbenchImageRead();
  let resolve!: () => void;
  vi.mocked(readOriginalImage).mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = () => done(null);
      }),
  );
  read.start(task, "project", owner);
  await vi.waitFor(() => expect(readOriginalImage).toHaveBeenCalledOnce());
  const signal = vi.mocked(readOriginalImage).mock.calls[0][1].signal;
  const taken = read.take(target, "item", owner);
  expect(taken).toBeDefined();
  expect(read.take(target, "item", owner)).toBeUndefined();
  read.cancel();
  expect(signal.aborted).toBe(false);
  taken!.dispose();
  expect(signal.aborted).toBe(true);
  resolve();
  await expect(taken!.ready).rejects.toMatchObject({ name: "AbortError" });
});

it("discards an unclaimed read when its binding or session changes", async () => {
  const read = createWorkbenchImageRead();
  const owner = captureOriginalOwner()!;
  read.start(task, "project", owner);
  await vi.waitFor(() => expect(readOriginalImage).toHaveBeenCalledOnce());
  expect(read.take(target, "replaced-item", owner)).toBeUndefined();
  expect(vi.mocked(readOriginalImage).mock.calls[0][1].signal.aborted).toBe(true);
  read.start(task, "project", owner);
  useAuthStore.getState().setAuth("other-session", user);
  expect(read.take(target, "item", captureOriginalOwner()!)).toBeUndefined();
});

it("leaves foreign, reference and pyramidal tasks to their normal loaders", async () => {
  const read = createWorkbenchImageRead();
  const owner = captureOriginalOwner()!;
  read.start(task, "other-project", owner);
  read.start({ ...task, storage_mode: "reference" }, "project", owner);
  read.start({ ...task, image_pyramid: { required: true } } as TaskResponse, "project", owner);
  await Promise.resolve();
  expect(readOriginalImage).not.toHaveBeenCalled();
});

it("keeps a single read when the route and the mounted image resolve in either order", () => {
  const owner = captureOriginalOwner()!;
  const read = createWorkbenchImageRead();
  read.start(task, "project", owner);
  read.start(task, "project", owner);
  const taken = read.take(target, "item", owner);
  read.discardUnless(task.id);
  read.start(task, "project", owner);
  expect(readOriginalImage).toHaveBeenCalledTimes(1);
  taken?.dispose();

  read.discardUnless("next");
  expect(read.take(target, "item", owner)).toBeUndefined();
  read.start(task, "project", owner);
  expect(readOriginalImage).toHaveBeenCalledTimes(1);
});
