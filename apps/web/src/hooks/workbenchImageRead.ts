import { createContext } from "react";
import { isOriginalOwnerCurrent, type OriginalOwner, type OriginalResource } from "@/api/originals";
import type { TaskResponse } from "@/types";
import { loadOriginalImage } from "@/utils/originalImageLoad";

type ImageLoad = ReturnType<typeof loadOriginalImage>;

export function createWorkbenchImageRead() {
  let claimed: { key: string; taskId: string } | undefined;
  let pending: {
    key: string;
    taskId: string;
    load: ImageLoad;
  } | null = null;

  function cancel() {
    claimed = undefined;
    pending?.load.dispose();
    pending = null;
  }

  return {
    cancel,
    discardUnless(taskId: string | null) {
      if (pending && pending.taskId !== taskId) {
        pending.load.dispose();
        pending = null;
      }
      if (claimed?.taskId !== taskId) claimed = undefined;
    },
    start(task: TaskResponse | undefined, projectId: string, owner: OriginalOwner) {
      if (!isOriginalOwnerCurrent(owner)) return;
      if (
        !task ||
        task.project_id !== projectId ||
        task.file_type !== "image" ||
        task.storage_mode === "reference" ||
        task.image_pyramid ||
        !task.original_identity_path
      ) {
        cancel();
        return;
      }
      const sourceKey = task.dataset_item_id ?? task.id;
      const key = JSON.stringify([task.id, sourceKey, owner.userId, owner.sessionId]);
      if (claimed?.key === key || pending?.key === key) return;
      cancel();

      const load = loadOriginalImage({ kind: "task", taskId: task.id }, owner);
      pending = {
        key,
        taskId: task.id,
        load,
      };
      void load.ready.catch(() => {});
    },
    take(
      resource: OriginalResource,
      sourceKey: string | null | undefined,
      owner: OriginalOwner,
    ): ImageLoad | undefined {
      const entry = pending;
      if (resource.kind !== "task" || !isOriginalOwnerCurrent(owner)) return;
      const key = JSON.stringify([resource.taskId, sourceKey, owner.userId, owner.sessionId]);
      claimed = { key, taskId: resource.taskId };
      if (!entry || entry.taskId !== resource.taskId) return;
      if (entry.key !== key) {
        entry.load.dispose();
        pending = null;
        return;
      }
      pending = null;
      return entry.load;
    },
  };
}

export const WorkbenchImageReadContext = createContext<ReturnType<
  typeof createWorkbenchImageRead
> | null>(null);
