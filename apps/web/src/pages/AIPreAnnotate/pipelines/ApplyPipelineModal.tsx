import { useEffect, useId, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";

import { projectPipelinesApi, type ProjectPipeline } from "@/api/projectPipelines";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { NativeSelect } from "@/components/ui/NativeSelect";
import { useToastStore } from "@/components/ui/Toast";
import { useAIPreProjectSummary } from "@/hooks/useBulkPreannotateActions";
import { describePipelineError, resolvePipelineModality } from "./pipelinePresentation";

interface ApplyPipelineModalProps {
  pipeline: ProjectPipeline | null;
  onClose: () => void;
}

export function ApplyPipelineModal({ pipeline, onClose }: ApplyPipelineModalProps) {
  const pushToast = useToastStore((s) => s.push);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const selectId = useId();
  const hintId = useId();

  const projectsSummaryQ = useAIPreProjectSummary({ enabled: pipeline != null });
  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [applying, setApplying] = useState(false);

  const eligibleProjects = useMemo(() => {
    const items = projectsSummaryQ.data?.items ?? [];
    if (!pipeline) return items;
    const targetMod = resolvePipelineModality(pipeline);
    return items.filter((proj) => {
      if (!proj.data_type) return true;
      if (targetMod.kind === "video") return proj.data_type === "video";
      return proj.data_type !== "video" && proj.data_type !== "lidar";
    });
  }, [projectsSummaryQ.data?.items, pipeline]);

  useEffect(() => {
    if (!pipeline) return;
    if (!selectedProjectId || !eligibleProjects.some((p) => p.project_id === selectedProjectId)) {
      setSelectedProjectId(eligibleProjects[0]?.project_id ?? "");
    }
  }, [pipeline, selectedProjectId, eligibleProjects]);

  const confirmApply = async (andNavigate: boolean) => {
    if (!pipeline || !selectedProjectId) return;
    setApplying(true);
    try {
      await projectPipelinesApi.apply(selectedProjectId, {
        pipeline_id: pipeline.id,
        set_default: true,
      });
      void queryClient.invalidateQueries({ queryKey: ["project-pipelines"] });
      void queryClient.invalidateQueries({ queryKey: ["project", selectedProjectId] });
      pushToast({
        msg: "已设为目标项目默认编排",
        sub: pipeline.name,
        kind: "success",
      });
      const destId = selectedProjectId;
      onClose();
      if (andNavigate) {
        navigate(`/projects/${encodeURIComponent(destId)}/preannotate/run`);
      }
    } catch (err) {
      pushToast({
        msg: "套用到项目失败",
        sub: describePipelineError(err),
        kind: "warning",
      });
    } finally {
      setApplying(false);
    }
  };

  return (
    <Modal
      open={pipeline != null}
      onClose={() => {
        if (!applying) onClose();
      }}
      width={520}
      title="套用编排到项目"
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button type="button" size="sm" variant="ghost" disabled={applying} onClick={onClose}>
            取消
          </Button>
          <Button
            type="button"
            size="sm"
            variant="default"
            disabled={!selectedProjectId || applying}
            onClick={() => void confirmApply(false)}
          >
            仅设为默认
          </Button>
          <Button
            type="button"
            size="sm"
            variant="primary"
            disabled={!selectedProjectId || applying}
            onClick={() => void confirmApply(true)}
          >
            套用并前往项目预标
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-4">
        {pipeline && (
          <div className="border-b border-border pb-3 text-xs">
            <div className="font-medium text-foreground">
              编排：{pipeline.name}（共 {pipeline.stages.length} 个阶段）
            </div>
            <p className="mt-1 text-muted-foreground">
              套用后会在目标项目生成或更新默认私有编排，项目管理员可在「执行预标」页直接按该方案批量运行。
            </p>
          </div>
        )}

        <div className="flex flex-col gap-1.5">
          <label htmlFor={selectId} className="text-xs font-medium text-foreground">
            目标项目
          </label>
          <NativeSelect
            id={selectId}
            size="sm"
            wrapperClassName="w-full"
            aria-describedby={hintId}
            value={selectedProjectId}
            onChange={(e) => setSelectedProjectId(e.target.value)}
            disabled={eligibleProjects.length === 0 || applying}
          >
            {eligibleProjects.length === 0 ? (
              <option value="" disabled hidden>
                {projectsSummaryQ.isLoading ? "正在加载可用项目…" : "暂无匹配模态的项目"}
              </option>
            ) : (
              eligibleProjects.map((proj) => (
                <option key={proj.project_id} value={proj.project_id}>
                  {proj.project_name}
                </option>
              ))
            )}
          </NativeSelect>
          <span id={hintId} className="text-xs text-muted-foreground">
            目标项目须已启用编排各阶段引用的模型服务；若未启用，提交后会列出缺失的服务标识。
          </span>
        </div>
      </div>
    </Modal>
  );
}
