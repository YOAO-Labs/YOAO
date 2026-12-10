import { useState } from "react";
import { Plus, RefreshCw, UserMinus } from "lucide-react";
import type { ProjectMemberResponse, ProjectResponse } from "@/api/projects";
import { AssignMemberModal } from "@/components/projects/AssignMemberModal";
import { MemberRoleChangeModal } from "@/components/projects/MemberRoleChangeModal";
import { Button } from "@/components/shadcn/ui/button";
import { Badge } from "@/components/ui/Badge";
import { Modal } from "@/components/ui/Modal";
import { useToastStore } from "@/components/ui/Toast";
import { UserAvatar } from "@/components/ui/UserAvatar";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import { listStyles } from "@/components/ui/listStyles";
import { PROJECT_ROLE_LABELS, ROLE_LABELS } from "@/constants/roles";
import { useProjectMembers, useRemoveProjectMember } from "@/hooks/useProjects";
import { cn } from "@/lib/utils";
import type { PlatformRole, ProjectRole } from "@/types";
import { PanelQueryState } from "./settingsPrimitives";

const dateFormatter = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function MembersSection({ project }: { project: ProjectResponse }) {
  const pushToast = useToastStore((s) => s.push);
  const { data: members = [], isLoading, isError, error, refetch } = useProjectMembers(project.id);
  const remove = useRemoveProjectMember(project.id);
  const [assignOpen, setAssignOpen] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState<ProjectMemberResponse | null>(null);
  const [removeError, setRemoveError] = useState("");
  const [roleChangeMember, setRoleChangeMember] = useState<ProjectMemberResponse | null>(null);

  const onRemove = (m: ProjectMemberResponse) => {
    setRemoveError("");
    remove.mutate(m.id, {
      onSuccess: () => {
        pushToast({ msg: "已移除成员", kind: "success" });
        setConfirmRemove(null);
      },
      onError: (err) => setRemoveError((err as Error).message),
    });
  };

  return (
    <>
      <div className={listStyles.pane}>
        <div className="mb-3 flex shrink-0 flex-wrap items-center justify-between gap-3">
          <p className="text-xs text-muted-foreground tabular-nums">共 {members.length} 名成员</p>
          <Button type="button" size="sm" onClick={() => setAssignOpen(true)}>
            <Plus aria-hidden="true" />
            添加成员
          </Button>
        </div>

        {isLoading && <PanelQueryState state="loading" loadingText="正在加载项目成员…" />}

        {!isLoading && isError && (
          <PanelQueryState
            state="error"
            errorTitle="项目成员加载失败"
            errorDetail={(error as Error)?.message ?? "请求成员列表时发生错误，请重试。"}
            onRetry={() => void refetch()}
          />
        )}

        {!isLoading && !isError && members.length === 0 && (
          <PanelQueryState
            state="empty"
            emptyTitle="暂无项目成员"
            emptyDescription="添加标注员或审核员后，即可在批次管理中分派标注与审核任务。"
            emptyAction={
              <Button type="button" size="sm" onClick={() => setAssignOpen(true)}>
                <Plus aria-hidden="true" />
                添加成员
              </Button>
            }
          />
        )}

        {!isLoading && !isError && members.length > 0 && (
          <div className={cn(listStyles.surface, "flex min-h-0 flex-1 flex-col")}>
            <VirtualTableViewport
              items={members}
              getItemKey={(m) => m.id}
              columnCount={4}
              estimateSize={60}
              tableAriaLabel="项目成员"
              className={listStyles.viewport}
              tableClassName={cn(listStyles.table, "min-w-[600px]")}
              header={
                <tr>
                  <th className="ps-4">成员</th>
                  <th>角色</th>
                  <th>加入时间</th>
                  <th className="pe-4 text-end">操作</th>
                </tr>
              }
              renderRow={(m) => (
                <tr key={m.id}>
                  <td className="w-[42%] ps-4">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <UserAvatar
                        size="sm"
                        user={{
                          name: m.user_name,
                          email: m.user_email,
                          avatar_ref: m.avatar_ref,
                        }}
                      />
                      <div className="min-w-0">
                        <div className="text-sm font-medium text-foreground wrap-anywhere">
                          {m.user_name}
                        </div>
                        <div className="text-xs text-muted-foreground wrap-anywhere">
                          {m.user_email}
                        </div>
                      </div>
                    </div>
                  </td>
                  <td className="whitespace-nowrap">
                    <Badge
                      variant={
                        m.role === "annotator"
                          ? "accent"
                          : m.role === "reviewer"
                            ? "warning"
                            : "outline"
                      }
                    >
                      {PROJECT_ROLE_LABELS[m.role as ProjectRole] ?? m.role}
                    </Badge>
                    <span className="mt-1 block text-xs text-muted-foreground">
                      {ROLE_LABELS[m.platform_role as PlatformRole] ?? m.platform_role}
                    </span>
                  </td>
                  <td className="whitespace-nowrap text-muted-foreground tabular-nums">
                    {dateFormatter.format(new Date(m.assigned_at))}
                  </td>
                  <td className="pe-4 text-end whitespace-nowrap">
                    <div className="inline-flex items-center gap-1">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => setRoleChangeMember(m)}
                      >
                        <RefreshCw aria-hidden="true" />
                        更改职责
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setRemoveError("");
                          setConfirmRemove(m);
                        }}
                        className="text-muted-foreground hover:bg-status-danger-soft hover:text-status-danger"
                      >
                        <UserMinus aria-hidden="true" />
                        移除
                      </Button>
                    </div>
                  </td>
                </tr>
              )}
            />
          </div>
        )}
      </div>

      {assignOpen && (
        <AssignMemberModal
          open
          projectId={project.id}
          existing={members}
          onClose={() => setAssignOpen(false)}
        />
      )}

      <MemberRoleChangeModal
        open={!!roleChangeMember}
        projectId={project.id}
        member={roleChangeMember}
        members={members}
        onClose={() => setRoleChangeMember(null)}
      />

      <Modal
        open={!!confirmRemove}
        onClose={remove.isPending ? () => {} : () => setConfirmRemove(null)}
        title="移除成员"
        width={440}
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={remove.isPending}
              onClick={() => setConfirmRemove(null)}
            >
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={remove.isPending}
              onClick={() => confirmRemove && onRemove(confirmRemove)}
            >
              {remove.isPending ? "移除中…" : "确认移除"}
            </Button>
          </div>
        }
      >
        <p className="text-sm text-muted-foreground wrap-anywhere">
          确认将 <strong className="text-foreground">{confirmRemove?.user_name}</strong>{" "}
          从本项目移除？该用户将不再看到此项目，已完成的标注与审核记录保留。
        </p>
        {removeError && (
          <p role="alert" className="mt-3 text-xs text-status-danger">
            移除失败：{removeError}
          </p>
        )}
      </Modal>
    </>
  );
}
