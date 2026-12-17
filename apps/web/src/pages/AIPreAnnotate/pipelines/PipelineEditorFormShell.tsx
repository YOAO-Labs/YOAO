import { useId, type ReactNode, type RefObject } from "react";

import type { ProjectPipelineScope } from "@/api/projectPipelines";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/shadcn/ui/dropdown-menu";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon, type IconName } from "@/components/ui/Icon";
import { NativeSelect } from "@/components/ui/NativeSelect";
import { PIPELINE_SCOPE_LABELS, formatDraftSavedAt } from "./pipelinePresentation";

export interface PipelineValidationIssue {
  id: string;
  message: string;
  sid?: string;
}

export interface PipelineEditorOverflowAction {
  id: string;
  label: string;
  icon: IconName;
  danger?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

export interface PipelineEditorFormShellProps {
  restoredDraftAt: number | null;
  draftStaleNotice?: boolean;
  onDiscardDraft?: () => void;
  readOnly?: boolean;
  readOnlyNotice?: string;
  name: string;
  onNameChange: (value: string) => void;
  nameError?: string | null;
  nameInputRef?: RefObject<HTMLInputElement | null>;
  scope: ProjectPipelineScope;
  allowedScopes: readonly ProjectPipelineScope[];
  onScopeChange: (scope: ProjectPipelineScope) => void;
  extraMetaControl?: ReactNode;
  validationIssues?: readonly PipelineValidationIssue[];
  onFocusStage?: (sid: string) => void;
  warnings?: readonly string[];
  children: ReactNode;
}

export function PipelineEditorFormShell({
  restoredDraftAt,
  draftStaleNotice = false,
  onDiscardDraft,
  readOnly = false,
  readOnlyNotice,
  name,
  onNameChange,
  nameError,
  nameInputRef,
  scope,
  allowedScopes,
  onScopeChange,
  extraMetaControl,
  validationIssues = [],
  onFocusStage,
  warnings = [],
  children,
}: PipelineEditorFormShellProps) {
  const nameId = useId();
  const nameErrorId = useId();
  const scopeId = useId();

  return (
    <div className="flex flex-col gap-4">
      {restoredDraftAt != null && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-muted px-3 py-2 text-xs text-foreground"
        >
          <span className="inline-flex items-center gap-1.5">
            <Icon name="clock" size={14} className="shrink-0 text-muted-foreground" />
            <span>
              已恢复上次未保存的草稿（保存于 {formatDraftSavedAt(restoredDraftAt)}）
              {draftStaleNotice ? "；原编排在别处已有更新，可重置以载入最新版本" : ""}
            </span>
          </span>
          {onDiscardDraft && (
            <Button type="button" size="xs" variant="ghost" onClick={onDiscardDraft}>
              放弃草稿并重置
            </Button>
          )}
        </div>
      )}

      {readOnly && readOnlyNotice && (
        <div
          role="status"
          className="flex items-start gap-2 rounded-md bg-status-caution-soft px-3 py-2 text-xs text-status-caution"
        >
          <Icon name="info" size={14} className="mt-0.5 shrink-0" />
          <span>{readOnlyNotice}</span>
        </div>
      )}

      <div className="flex flex-wrap items-start gap-4 border-b border-border pb-4">
        <div className="flex min-w-60 flex-1 flex-col gap-1 sm:max-w-md">
          <label htmlFor={nameId} className="text-xs font-medium text-muted-foreground">
            编排名称
          </label>
          <input
            ref={nameInputRef}
            id={nameId}
            type="text"
            value={name}
            onChange={(e) => onNameChange(e.target.value)}
            placeholder="例如 道路目标检测 → 车辆属性识别"
            aria-invalid={Boolean(nameError) || undefined}
            aria-describedby={nameError ? nameErrorId : undefined}
            className={`h-(--sc-ctrl-h-sm) w-full rounded-md border bg-background px-(--sc-ctrl-px-sm) text-sm leading-none text-foreground placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring ${
              nameError ? "border-status-danger" : "border-input"
            }`}
          />
          {nameError && (
            <p id={nameErrorId} role="alert" className="text-xs text-status-danger">
              {nameError}
            </p>
          )}
        </div>

        <div className="flex flex-col gap-1">
          <label htmlFor={scopeId} className="text-xs font-medium text-muted-foreground">
            可见范围
          </label>
          {allowedScopes.length > 1 && !readOnly ? (
            <NativeSelect
              id={scopeId}
              size="sm"
              wrapperClassName="min-w-36"
              value={scope}
              onChange={(e) => onScopeChange(e.target.value as ProjectPipelineScope)}
            >
              {allowedScopes.map((s) => (
                <option key={s} value={s}>
                  {PIPELINE_SCOPE_LABELS[s]}
                </option>
              ))}
            </NativeSelect>
          ) : (
            <div
              id={scopeId}
              className="inline-flex h-(--sc-ctrl-h-sm) items-center rounded-md bg-muted px-3 text-sm text-foreground"
            >
              {PIPELINE_SCOPE_LABELS[scope]}
            </div>
          )}
        </div>

        {extraMetaControl && <div className="flex flex-col gap-1">{extraMetaControl}</div>}
      </div>

      {validationIssues.length > 0 && (
        <div
          role="alert"
          className="flex flex-col gap-1.5 rounded-md bg-status-danger-soft px-3 py-2.5 text-xs text-status-danger"
        >
          <div className="flex items-center gap-1.5 font-medium">
            <Icon name="warning" size={14} className="shrink-0" />
            <span>请先完善以下配置后再保存：</span>
          </div>
          <ul className="flex flex-col gap-1 ps-5">
            {validationIssues.map((issue) => (
              <li key={issue.id} className="list-disc">
                <span>{issue.message}</span>
                {issue.sid && onFocusStage && (
                  <button
                    type="button"
                    onClick={() => onFocusStage(issue.sid!)}
                    className="ms-2 font-medium underline underline-offset-2 hover:opacity-80"
                  >
                    定位该阶段
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {warnings.map((w, idx) => (
        <div
          key={idx}
          role="alert"
          className="flex items-start gap-2 rounded-md bg-status-caution-soft px-3 py-2 text-xs text-status-caution"
        >
          <Icon name="alert-triangle" size={14} className="mt-0.5 shrink-0" />
          <span>{w}</span>
        </div>
      ))}

      {children}
    </div>
  );
}

export interface PipelineEditorModalFooterProps {
  isDirty: boolean;
  hasStoredDraft: boolean;
  onBackToView?: () => void;
  onDiscardDraft?: () => void;
  overflowActions?: readonly PipelineEditorOverflowAction[];
  onClose: () => void;
  secondaryAction?: {
    label: string;
    loading?: boolean;
    disabled?: boolean;
    onClick: () => void;
  };
  primaryActionLabel: string;
  primaryActionLoading?: boolean;
  primaryActionDisabled?: boolean;
  onPrimaryAction: () => void;
}

export function PipelineEditorModalFooter({
  isDirty,
  hasStoredDraft,
  onBackToView,
  onDiscardDraft,
  overflowActions = [],
  onClose,
  secondaryAction,
  primaryActionLabel,
  primaryActionLoading = false,
  primaryActionDisabled = false,
  onPrimaryAction,
}: PipelineEditorModalFooterProps) {
  const normalActions = overflowActions.filter((a) => !a.danger);
  const dangerActions = overflowActions.filter((a) => a.danger);

  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-center gap-2">
        {onBackToView && (
          <Button type="button" size="sm" variant="ghost" onClick={onBackToView}>
            <Icon name="arrowLeft" size={14} className="rtl:rotate-180" />
            返回详情
          </Button>
        )}

        {(isDirty || hasStoredDraft) && onDiscardDraft && (
          <Button type="button" size="sm" variant="ghost" onClick={onDiscardDraft}>
            放弃草稿
          </Button>
        )}

        {overflowActions.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button type="button" size="sm" variant="ghost" aria-label="编排更多操作">
                  <Icon name="more" size={14} />
                  更多
                </Button>
              }
            />
            <DropdownMenuContent align="start">
              {normalActions.map((act) => (
                <DropdownMenuItem key={act.id} disabled={act.disabled} onClick={act.onSelect}>
                  <Icon name={act.icon} size={14} />
                  {act.label}
                </DropdownMenuItem>
              ))}
              {normalActions.length > 0 && dangerActions.length > 0 && <DropdownMenuSeparator />}
              {dangerActions.map((act) => (
                <DropdownMenuItem
                  key={act.id}
                  disabled={act.disabled}
                  className="text-status-danger focus:bg-status-danger-soft focus:text-status-danger data-highlighted:bg-status-danger-soft data-highlighted:text-status-danger"
                  onClick={act.onSelect}
                >
                  <Icon name={act.icon} size={14} />
                  {act.label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}

        {isDirty && (
          <span className="hidden text-xs text-muted-foreground sm:inline">
            关闭时会自动暂存草稿，下次可继续编辑
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={onClose}>
          {isDirty ? "暂存并关闭" : "取消"}
        </Button>

        {secondaryAction && (
          <Button
            type="button"
            size="sm"
            variant="default"
            disabled={secondaryAction.disabled || secondaryAction.loading}
            onClick={secondaryAction.onClick}
          >
            {secondaryAction.label}
          </Button>
        )}

        <Button
          type="button"
          size="sm"
          variant="primary"
          disabled={primaryActionDisabled || primaryActionLoading}
          onClick={onPrimaryAction}
        >
          <Icon name="save" size={14} />
          {primaryActionLoading ? "保存中…" : primaryActionLabel}
        </Button>
      </div>
    </div>
  );
}

export function PipelineModalTitle({
  title,
  modeBadge,
  extraBadges,
  isDirty,
}: {
  title: string;
  modeBadge: string;
  extraBadges?: ReactNode;
  isDirty?: boolean;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span>{title}</span>
      <Badge variant="outline">{modeBadge}</Badge>
      {extraBadges}
      {isDirty && <Badge variant="warning">未保存</Badge>}
    </div>
  );
}
