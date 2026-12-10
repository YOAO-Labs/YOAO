import { useQueryClient } from "@tanstack/react-query";
import { tasksApi } from "@/api/tasks";
import type { RejectPayload } from "./rejectReasonTypes";

export function useQueueDecision() {
  const client = useQueryClient();
  return async (ids: string[], rejection: RejectPayload | null, current: () => boolean) => {
    const succeeded = new Set<string>();
    let firstError = "";
    for (const id of ids) {
      if (!current()) break;
      try {
        const claim = await tasksApi.reviewClaim(id);
        if (!current()) break;
        if (!claim.is_self || claim.task_id !== id) throw new Error("任务已被其他审核员认领");
        if (rejection) await tasksApi.reject(id, rejection);
        else await tasksApi.approve(id);
        succeeded.add(id);
        void client.invalidateQueries({ queryKey: ["task", id] });
      } catch (error) {
        firstError ||= error instanceof Error ? error.message : "审核请求失败";
      }
    }
    if (succeeded.size) {
      void client.invalidateQueries({ queryKey: ["tasks"] });
      void client.invalidateQueries({ queryKey: ["dashboard"] });
    }
    return { succeeded, firstError };
  };
}
