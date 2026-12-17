import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { Modal } from "@/components/ui/Modal";
import { NativeSelect } from "@/components/ui/NativeSelect";
import { UserAvatar } from "@/components/ui/UserAvatar";
import {
  ActionError,
  CLEAR,
  KEEP,
  assignmentChanges,
  reasonLabel,
  type AssignmentChoice,
  type DataManagerTaskActionsController,
} from "./DataManagerTaskActions";

function AssignmentSelect({
  label,
  value,
  members,
  loading,
  onChange,
}: {
  label: string;
  value: AssignmentChoice;
  members: Array<{
    user_id: string;
    user_name: string;
    user_email: string;
    avatar_ref?: string | null;
  }>;
  loading: boolean;
  onChange: (value: AssignmentChoice) => void;
}) {
  return (
    <label className="flex flex-col gap-1.5 text-sm">
      {label}
      <NativeSelect
        size="md"
        wrapperClassName="w-full"
        value={value}
        disabled={loading}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value={KEEP}>保留不变</option>
        <option value={CLEAR}>恢复批次默认（未分批则清空）</option>
        {members.map((member) => (
          <option key={member.user_id} value={member.user_id}>
            {member.user_name} · {member.user_email}
          </option>
        ))}
      </NativeSelect>
      {value !== KEEP && value !== CLEAR && (
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          <UserAvatar
            size="sm"
            user={{
              name: members.find((member) => member.user_id === value)?.user_name,
              email: members.find((member) => member.user_id === value)?.user_email,
              avatar_ref: members.find((member) => member.user_id === value)?.avatar_ref,
            }}
          />
          目标成员将在应用前再次校验
        </span>
      )}
    </label>
  );
}

export function DataManagerAssignModal({
  controller,
}: {
  controller: DataManagerTaskActionsController;
}) {
  const footer = !controller.assignmentPreview ? (
    <div className="flex justify-end gap-2">
      <Button onClick={controller.closeAssignment}>取消</Button>
      <Button
        variant="primary"
        disabled={
          !controller.hasAssignmentChange || !controller.hasSelection || controller.busy !== null
        }
        onClick={controller.previewAssignment}
      >
        {controller.busy === "preview" ? "预览中…" : "预览分派"}
      </Button>
    </div>
  ) : (
    <div className="flex justify-end gap-2">
      <Button onClick={controller.clearAssignmentPreview} disabled={controller.busy !== null}>
        返回修改
      </Button>
      <Button
        variant="primary"
        disabled={!controller.assignmentPreview.eligible_count || controller.busy !== null}
        onClick={controller.applyAssignment}
      >
        {controller.busy === "apply"
          ? "应用中…"
          : `应用 ${controller.assignmentPreview.eligible_count} 个任务`}
      </Button>
    </div>
  );

  return (
    <Modal
      open={controller.assignmentOpen}
      onClose={controller.closeAssignment}
      title={`分派已选任务（${controller.selectedCount}）`}
      footer={footer}
    >
      <div className="flex flex-col gap-4">
        <ActionError message={controller.actionError} />
        {!controller.assignmentPreview ? (
          <div className="flex flex-col gap-4">
            <p className="text-sm text-muted-foreground">
              只会更新这组任务；已完成、锁定或状态不适用的任务会在预览中标出。
            </p>
            <AssignmentSelect
              label="标注员"
              value={controller.annotatorChoice}
              members={controller.annotators}
              loading={controller.membersLoading}
              onChange={controller.setAnnotatorChoice}
            />
            <AssignmentSelect
              label="审核员"
              value={controller.reviewerChoice}
              members={controller.reviewers}
              loading={controller.membersLoading}
              onChange={controller.setReviewerChoice}
            />
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            <div className="flex flex-wrap gap-2 text-sm">
              <Badge>可更新 {controller.assignmentPreview.eligible_count}</Badge>
              <Badge variant="outline">未变化 {controller.assignmentPreview.skipped_count}</Badge>
              <Badge variant={controller.assignmentPreview.failed_count ? "warning" : "outline"}>
                不可用 {controller.assignmentPreview.failed_count}
              </Badge>
            </div>
            <ScrollArea
              as="ul"
              className="max-h-64 overflow-y-auto overscroll-contain rounded-md border border-border bg-muted p-2 text-xs"
            >
              {controller.assignmentPreview.items.map((item, index) => {
                const changes = assignmentChanges(item, controller.memberById);
                return (
                  <li
                    key={item.task_id}
                    className="flex items-start justify-between gap-3 border-b border-border py-2 last:border-b-0"
                  >
                    <span className="flex shrink-0 items-center gap-1">
                      <span className={item.task_display_id ? "font-mono" : undefined}>
                        {item.task_display_id ?? `任务 ${index + 1}`}
                      </span>
                      <CopyValueButton value={item.task_id} kind="id" label="复制分派任务 ID" />
                    </span>
                    <span className="flex flex-col items-end gap-0.5 text-end">
                      <span
                        className={
                          item.will_change ? "text-status-positive" : "text-muted-foreground"
                        }
                      >
                        {item.will_change ? "将更新" : reasonLabel(item.reason)}
                      </span>
                      {changes.map((change) => (
                        <span key={change} className="text-muted-foreground">
                          {change}
                        </span>
                      ))}
                    </span>
                  </li>
                );
              })}
            </ScrollArea>
          </div>
        )}
      </div>
    </Modal>
  );
}
