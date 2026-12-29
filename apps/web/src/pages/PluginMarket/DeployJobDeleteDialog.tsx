import { useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";

import {
  adminPluginDeploymentsApi,
  type PluginDeployJobOut,
  type PluginDeployJobsPruneIn,
} from "@/api/adminPluginDeployments";
import { ApiError } from "@/api/client";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { useToastStore } from "@/components/ui/Toast";

import { deployJobKey, refreshDeployJobs } from "./deployJobActions";

export type DeployJobDeleteTarget =
  | Pick<PluginDeployJobOut, "id" | "deployment">
  | { job_ids: [string, ...string[]]; statuses: NonNullable<PluginDeployJobsPruneIn["statuses"]> };

export function DeployJobDeleteDialog({
  target,
  onClose,
  onDeleted,
}: {
  target: DeployJobDeleteTarget;
  onClose: () => void;
  onDeleted: () => void;
}): ReactNode {
  const client = useQueryClient();
  const pushToast = useToastStore((s) => s.push);
  const [deleting, setDeleting] = useState(false);
  const single = "id" in target;

  const remove = async () => {
    if (deleting) return;
    setDeleting(true);
    try {
      if (single) {
        const { deleted } = await adminPluginDeploymentsApi.deleteJob(target.id);
        pushToast({
          msg: deleted
            ? `已删除任务记录 ${target.id.slice(0, 8)}`
            : "任务记录未删除，请查看最新状态。",
          kind: deleted ? "success" : "warning",
        });
        if (deleted) onDeleted();
        else void client.invalidateQueries({ queryKey: deployJobKey(target.id) });
      } else {
        const result = await adminPluginDeploymentsApi.pruneJobs(target);
        pushToast({
          msg: `已删除 ${result.deleted_count} 条历史任务记录，跳过 ${result.skipped_count} 条。`,
          kind: result.skipped_count ? "warning" : "success",
        });
        onDeleted();
      }
    } catch (err) {
      pushToast({
        msg:
          err instanceof ApiError && err.status === 409
            ? "任务状态已变化，请查看最新记录后再操作。"
            : err instanceof Error
              ? err.message
              : "删除任务记录失败",
        kind: "error",
      });
      if (single) void client.invalidateQueries({ queryKey: deployJobKey(target.id) });
    } finally {
      void refreshDeployJobs(client);
      onClose();
    }
  };

  return (
    <Modal
      open
      onClose={() => {
        if (!deleting) onClose();
      }}
      stopEscapePropagation
      title={single ? "删除部署任务记录" : `清理 ${target.job_ids.length} 条历史任务记录`}
      width={480}
    >
      <div className="flex flex-col gap-4 text-sm">
        <p className="m-0 text-muted-foreground">
          {single
            ? `删除节点 ${target.deployment} 上任务 ${target.id.slice(0, 8)} 的历史记录？`
            : `删除当前页已选中的 ${target.job_ids.length} 条已结束任务记录？未选中、其他页、进行中或待核查的记录不受影响。`}
          仅删除任务记录，不停止正在运行的服务。
        </p>
        <div className="flex justify-end gap-2">
          <Button type="button" size="sm" variant="default" disabled={deleting} onClick={onClose}>
            取消
          </Button>
          <Button
            type="button"
            size="sm"
            variant="danger"
            disabled={deleting}
            onClick={() => void remove()}
          >
            {deleting ? "删除中…" : single ? "删除任务记录" : "确认删除记录"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
