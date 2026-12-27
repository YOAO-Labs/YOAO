import { useId, useState } from "react";
import { useNavigate } from "react-router-dom";
import type { ProjectResponse } from "@/api/projects";
import { PageSection } from "@/components/layout/PageSection";
import { Button } from "@/components/shadcn/ui/button";
import { Input } from "@/components/shadcn/ui/input";
import { Modal } from "@/components/ui/Modal";
import { useToastStore } from "@/components/ui/Toast";
import { usePermissions } from "@/hooks/usePermissions";
import { useDeleteProject } from "@/hooks/useProjects";
import { FORM_HINT_CLASS, FORM_LABEL_CLASS } from "./settingsPrimitives";

export function DangerSection({
  project,
  className,
}: {
  project: ProjectResponse;
  className?: string;
}) {
  const { isPersonal } = usePermissions();
  const inputId = useId();
  const hintId = useId();
  const pushToast = useToastStore((s) => s.push);
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [confirmText, setConfirmText] = useState("");
  const [deleteError, setDeleteError] = useState("");
  const remove = useDeleteProject();

  const closeModal = () => {
    if (remove.isPending) return;
    setOpen(false);
    setConfirmText("");
    setDeleteError("");
  };

  const onDelete = () => {
    if (confirmText !== project.name) return;
    setDeleteError("");
    remove.mutate(project.id, {
      onSuccess: () => {
        pushToast({ msg: "项目已删除", kind: "success" });
        navigate("/dashboard");
      },
      onError: (err) => setDeleteError((err as Error).message),
    });
  };

  return (
    <>
      <PageSection
        title="危险操作"
        description={
          isPersonal
            ? "永久移除本项目及关联任务、标注与 AI 预测，此操作不可撤销。"
            : "永久移除本项目及关联任务、标注、AI 预测和成员关系，此操作不可撤销。"
        }
        hints={[
          {
            kind: "caution",
            label: "查看删除影响范围",
            content: isPersonal
              ? "不会删除已注册的数据集本体与原始文件，但本项目内产生的所有标注成果和批次记录将被永久清空。"
              : "不会删除已注册的数据集本体与原始文件，但本项目内产生的所有标注成果、批次记录和质检反馈将被永久清空。",
          },
        ]}
        className={className}
      >
        <div>
          <Button type="button" size="sm" variant="destructive" onClick={() => setOpen(true)}>
            删除此项目
          </Button>
        </div>
      </PageSection>

      <Modal
        open={open}
        onClose={closeModal}
        title="确认删除项目"
        width={460}
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={remove.isPending}
              onClick={closeModal}
            >
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={confirmText !== project.name || remove.isPending}
              onClick={onDelete}
            >
              {remove.isPending ? "删除中…" : "永久删除"}
            </Button>
          </div>
        }
      >
        <div className="space-y-3">
          <p className="text-sm leading-relaxed text-muted-foreground wrap-anywhere">
            此操作将永久删除项目 <strong className="text-foreground">{project.name}</strong>{" "}
            下的全部任务、标注与预测记录，且无法恢复。
          </p>

          <div>
            <label htmlFor={inputId} className={FORM_LABEL_CLASS}>
              项目名称确认
            </label>
            <Input
              id={inputId}
              aria-describedby={hintId}
              value={confirmText}
              disabled={remove.isPending}
              onChange={(e) => setConfirmText(e.target.value)}
              placeholder={project.name}
              autoFocus
            />
            <p id={hintId} className={`${FORM_HINT_CLASS} wrap-anywhere`}>
              请输入完整项目名称 <strong className="text-foreground">{project.name}</strong>{" "}
              以启用删除按钮。
            </p>
          </div>

          {deleteError && (
            <p role="alert" className="text-xs text-status-danger">
              删除失败：{deleteError}
            </p>
          )}
        </div>
      </Modal>
    </>
  );
}
