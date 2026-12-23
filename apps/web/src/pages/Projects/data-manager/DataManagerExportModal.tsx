import { ExportFormatPicker, ExportFrameMode } from "@/components/ExportFormatPicker";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { SchemaForm, deriveDefaults } from "@/pages/Workbench/components/SchemaForm";
import { ActionError, type DataManagerTaskActionsController } from "./DataManagerTaskActions";

export function DataManagerExportModal({
  controller,
}: {
  controller: DataManagerTaskActionsController;
}) {
  return (
    <Modal
      open={controller.exportOpen}
      onClose={controller.closeExport}
      title="导出已选任务"
      width={640}
      footer={
        <div className="flex justify-end gap-2">
          <Button onClick={controller.closeExport} disabled={controller.busy !== null}>
            取消
          </Button>
          <Button
            variant="primary"
            disabled={
              !controller.selectedExportTargets.length ||
              controller.hasMissingExportOptions ||
              controller.busy !== null
            }
            onClick={() => void controller.runExport()}
          >
            {controller.busy === "export" ? "创建导出…" : "创建导出作业"}
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-4">
        <ActionError message={controller.actionError} />
        <p className="text-sm text-muted-foreground">
          选择导出格式。导出作业只读取这 {controller.selectedCount} 个任务，完成后可在任务铃中下载。
        </p>
        {controller.exportFormatsLoading && (
          <div className="text-xs text-muted-foreground">正在加载导出格式…</div>
        )}
        {controller.exportFormatsError && (
          <div className="text-xs text-status-danger">导出格式列表加载失败，请稍后重试。</div>
        )}
        {!controller.exportFormatsLoading && !controller.exportFormatsError && (
          <ExportFormatPicker
            formats={controller.availableExportFormats}
            targets={controller.selectedExportTargets}
            toggleTarget={controller.toggleExportTarget}
            onBeforeNavigateToPlugins={controller.closeExport}
          />
        )}
        {controller.showFrameMode && (
          <ExportFrameMode
            videoFrameMode={controller.videoFrameMode}
            setVideoFrameMode={controller.setVideoFrameMode}
          />
        )}
        {controller.selectedExportFormatsWithOptions.map(({ format, schema }) => (
          <section
            key={format.format_id}
            data-testid={`dm-export-format-options-${format.format_id}`}
            className="flex flex-col gap-2 border-t border-border pt-3"
          >
            <div className="text-xs font-semibold text-foreground">{format.label} 选项</div>
            <SchemaForm
              schema={schema}
              value={controller.exportFormatOptionsById[format.format_id] ?? deriveDefaults(schema)}
              onChange={(next) => controller.setExportFormatOptions(format.format_id, next)}
              disabled={controller.busy !== null}
              columns={2}
            />
          </section>
        ))}
      </div>
    </Modal>
  );
}
