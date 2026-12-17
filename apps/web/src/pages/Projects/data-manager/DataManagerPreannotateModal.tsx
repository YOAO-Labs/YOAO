import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { PreannotateConfigForm } from "@/pages/AIPreAnnotate/components/PreannotateConfigForm";
import { usePreannotateConfig } from "@/pages/AIPreAnnotate/components/usePreannotateConfig";
import { ActionError, type DataManagerTaskActionsController } from "./DataManagerTaskActions";

function PreannotateModalDialog({ controller }: { controller: DataManagerTaskActionsController }) {
  const cfg = usePreannotateConfig({
    projectId: controller.projectId,
    backendId: controller.selectedBackendId,
    executionUnit: controller.dataType === "video" ? "video" : undefined,
  });

  return (
    <Modal
      open={controller.preannotateOpen}
      onClose={controller.closePreannotate}
      title={`预标注已选任务（${controller.selectedCount}）`}
      width={760}
      footer={
        <div className="flex justify-end gap-2">
          <Button onClick={controller.closePreannotate} disabled={controller.busy !== null}>
            取消
          </Button>
          <Button
            variant="primary"
            disabled={
              !controller.hasSelection ||
              !cfg.configReady ||
              !!cfg.sourceBatchableWarning ||
              controller.busy !== null
            }
            onClick={() => {
              const configured = cfg.buildArgs("skip_predicted");
              if (configured) void controller.runPreannotate(configured);
            }}
          >
            {controller.busy === "preannotate" ? "创建预标…" : "创建预标作业"}
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-4">
        <ActionError message={controller.actionError} />
        <p className="text-sm text-muted-foreground">
          使用项目当前启用的模型服务和预标注配置；运行范围固定为当前选择。
        </p>
        <PreannotateConfigForm
          cfg={cfg}
          backends={controller.backends}
          selectedBackendId={controller.selectedBackendId}
          onSelectBackend={controller.setSelectedBackendId}
          projectMlBackendId={controller.projectMlBackendId}
          layout="workspace"
        />
      </div>
    </Modal>
  );
}

export function DataManagerPreannotateModal({
  controller,
}: {
  controller: DataManagerTaskActionsController;
}) {
  if (!controller.preannotateOpen) return null;
  return <PreannotateModalDialog controller={controller} />;
}
