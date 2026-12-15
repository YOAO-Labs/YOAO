import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { ProjectResponse } from "@/api/projects";
import { usersApi } from "@/api/users";
import { PageSection } from "@/components/layout/PageSection";
import { Button } from "@/components/shadcn/ui/button";
import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { Modal } from "@/components/ui/Modal";
import { useToastStore } from "@/components/ui/Toast";
import { UserAvatar } from "@/components/ui/UserAvatar";
import { useTransferProject } from "@/hooks/useProjects";
import { PanelQueryState, SelectableOptionList } from "./settingsPrimitives";

export function OwnerSection({
  project,
  canTransfer = true,
  className,
}: {
  project: ProjectResponse;
  canTransfer?: boolean;
  className?: string;
}) {
  const pushToast = useToastStore((s) => s.push);
  const [modalOpen, setModalOpen] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState("");
  const transfer = useTransferProject(project.id);

  const candidatesQuery = useQuery({
    queryKey: ["users", "project_admin"],
    queryFn: () => usersApi.list({ role: "project_admin" }),
    enabled: modalOpen,
  });
  const candidates = candidatesQuery.data ?? [];

  const closeModal = () => {
    if (transfer.isPending) return;
    setModalOpen(false);
    setSelected(null);
    setSubmitError("");
  };

  const onConfirm = () => {
    if (!selected) {
      setSubmitError("请先选择一位新的项目负责人。");
      return;
    }
    setSubmitError("");
    transfer.mutate(selected, {
      onSuccess: () => {
        pushToast({ msg: "项目负责人已转移", kind: "success" });
        setModalOpen(false);
        setSelected(null);
      },
      onError: (err) => setSubmitError((err as Error).message),
    });
  };

  return (
    <>
      <PageSection
        title="项目负责人"
        hints={[
          {
            kind: "caution",
            label: "查看负责人转移权限",
            content: canTransfer
              ? "负责人转移仅限超级管理员操作，新负责人须具备项目管理员角色。"
              : "如需转移项目负责人，请联系超级管理员处理。",
          },
        ]}
        className={className}
      >
        <div className="max-w-2xl space-y-4">
          <div className="flex items-center gap-3">
            <UserAvatar
              size="md"
              user={{ name: project.owner_name, avatar_ref: project.owner_avatar_ref }}
            />
            <div className="min-w-0">
              <div className="text-sm font-medium text-foreground wrap-anywhere">
                {project.owner_name ?? "—"}
              </div>
              <div className="mt-0.5 text-xs text-muted-foreground">
                当前负责人 · 拥有此项目的全部管理权限
              </div>
            </div>
          </div>

          {canTransfer && (
            <>
              <p className="border-t border-border pt-4 text-xs leading-relaxed text-muted-foreground">
                转移后，原负责人将不再拥有项目设置与成员管理权限；如未作为成员留在项目中，也会失去对此项目的可见性。
              </p>

              <div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setModalOpen(true)}
                >
                  转移负责人
                </Button>
              </div>
            </>
          )}
        </div>
      </PageSection>

      <Modal
        open={modalOpen}
        onClose={closeModal}
        title="转移项目负责人"
        width={520}
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={transfer.isPending}
              onClick={closeModal}
            >
              取消
            </Button>
            <Button type="button" size="sm" disabled={transfer.isPending} onClick={onConfirm}>
              {transfer.isPending ? "转移中…" : "确认转移"}
            </Button>
          </div>
        }
      >
        <div className="space-y-3">
          <p className="text-xs text-muted-foreground">
            选择新的项目负责人（仅具备项目管理员角色的成员可作为目标）。
          </p>

          {candidatesQuery.isLoading && (
            <PanelQueryState state="loading" loadingText="正在加载候选管理员…" />
          )}

          {!candidatesQuery.isLoading && candidatesQuery.isError && (
            <PanelQueryState
              state="error"
              errorTitle="候选管理员加载失败"
              errorDetail={(candidatesQuery.error as Error)?.message ?? "请检查网络后重试。"}
              onRetry={() => void candidatesQuery.refetch()}
            />
          )}

          {!candidatesQuery.isLoading && !candidatesQuery.isError && candidates.length === 0 && (
            <PanelQueryState
              state="empty"
              emptyTitle="暂无可选的项目管理员"
              emptyDescription="请先在系统管理中为目标用户分配项目管理员角色。"
            />
          )}

          {!candidatesQuery.isLoading && !candidatesQuery.isError && candidates.length > 0 && (
            <ScrollArea className="max-h-80 overflow-y-auto overscroll-contain">
              <SelectableOptionList
                ariaLabel="选择新的项目负责人"
                value={selected}
                disabled={transfer.isPending}
                onChange={(next) => {
                  setSelected(next);
                  setSubmitError("");
                }}
                options={candidates.map((u) => {
                  const isCurrent = u.id === project.owner_id;
                  return {
                    id: u.id,
                    title: u.name,
                    description: u.email,
                    disabled: isCurrent,
                    disabledBadge: isCurrent ? "当前负责人" : undefined,
                  };
                })}
              />
            </ScrollArea>
          )}

          {submitError && (
            <p role="alert" className="text-xs text-status-danger">
              {submitError}
            </p>
          )}
        </div>
      </Modal>
    </>
  );
}
