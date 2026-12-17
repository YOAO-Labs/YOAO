import type { ReactNode } from "react";
import { Radio, RadioGroup } from "@ui-sdk/react/radio";
import { AlertCircle, Check, RefreshCw } from "lucide-react";
import { Button } from "@/components/shadcn/ui/button";
import { Badge } from "@/components/ui/Badge";
import { cn } from "@/lib/utils";

export const FORM_LABEL_CLASS = "mb-1.5 block text-xs font-medium text-muted-foreground";
export const FORM_HINT_CLASS = "mt-1.5 text-xs text-muted-foreground";
export const SELECT_CONTROL_CLASS =
  "h-(--sc-ctrl-h-md) w-full min-w-0 rounded-md border border-input bg-card px-(--sc-ctrl-px-md-icon) text-sm leading-none text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive";

const dateTimeFormatter = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

export function formatDateTimeZh(raw: string | null | undefined): string {
  if (!raw) return "—";
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return "—";
  return dateTimeFormatter.format(date);
}

export type SaveBarStatus = "idle" | "dirty" | "saving" | "saved" | "error";

export function SettingsSaveBar({
  status,
  errorMessage,
  onDiscard,
  onSave,
  onRetry,
  saveLabel = "保存更改",
  savingLabel = "保存中…",
  discardLabel = "放弃更改",
}: {
  status: SaveBarStatus;
  errorMessage?: string;
  onDiscard: () => void;
  onSave: () => void;
  onRetry?: () => void;
  saveLabel?: string;
  savingLabel?: string;
  discardLabel?: string;
}) {
  const isDirty = status === "dirty" || status === "error";
  const isSaving = status === "saving";
  const isSticky = isDirty || isSaving;

  return (
    <div
      data-testid="settings-save-bar"
      data-sticky={isSticky ? "true" : "false"}
      className={cn(
        "mt-6 border-t border-border",
        isSticky
          ? "sticky bottom-0 z-base -mx-2 bg-background/95 px-2 py-3 backdrop-blur-xs"
          : "pt-4",
      )}
    >
      {status === "error" && errorMessage && (
        <div
          role="alert"
          className="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-md border border-destructive/40 bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-sm text-status-danger"
        >
          <div className="flex min-w-0 items-start gap-2">
            <AlertCircle aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
            <span className="min-w-0 wrap-anywhere">{errorMessage}</span>
          </div>
          {onRetry && (
            <Button type="button" size="sm" variant="outline" onClick={onRetry}>
              <RefreshCw aria-hidden="true" />
              重试保存
            </Button>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div role="status" aria-live="polite" className="min-h-5 text-xs text-muted-foreground">
          {status === "dirty" && (
            <span className="inline-flex items-center gap-1.5 font-medium text-status-caution">
              <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
              有未保存更改，切换页面前将提醒保存
            </span>
          )}
          {status === "saving" && <span>正在保存更改…</span>}
          {status === "saved" && (
            <span className="inline-flex items-center gap-1 text-status-positive">
              <Check aria-hidden="true" className="size-3.5" />
              已保存更改
            </span>
          )}
          {status === "error" && (
            <span className="text-status-danger">草稿已保留，未覆盖已生效配置</span>
          )}
          {status === "idle" && <span>当前配置与已生效版本一致</span>}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!isDirty || isSaving}
            onClick={onDiscard}
          >
            {discardLabel}
          </Button>
          <Button type="button" size="sm" disabled={!isDirty || isSaving} onClick={onSave}>
            {isSaving ? savingLabel : saveLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}

export function PanelQueryState({
  state,
  loadingText = "正在加载数据…",
  errorTitle,
  errorDetail,
  diagnosticCode,
  onRetry,
  emptyTitle,
  emptyDescription,
  emptyAction,
}: {
  state: "loading" | "error" | "empty";
  loadingText?: string;
  errorTitle?: string;
  errorDetail?: string;
  diagnosticCode?: string;
  onRetry?: () => void;
  emptyTitle?: string;
  emptyDescription?: string;
  emptyAction?: ReactNode;
}) {
  if (state === "loading") {
    return (
      <div
        role="status"
        aria-live="polite"
        className="rounded-xl border border-border bg-card px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center text-sm text-muted-foreground"
      >
        {loadingText}
      </div>
    );
  }

  if (state === "error") {
    return (
      <div
        role="alert"
        className="rounded-xl border border-destructive/40 bg-status-danger-soft px-(--sc-pad-panel) py-(--sc-pad-panel) text-sm"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <p className="font-medium text-status-danger">{errorTitle ?? "数据加载失败"}</p>
            <p className="text-xs text-muted-foreground">
              {errorDetail ?? "请求服务时发生异常，请检查网络或服务状态后重试。"}
            </p>
          </div>
          {onRetry && (
            <Button type="button" size="sm" variant="outline" onClick={onRetry}>
              <RefreshCw aria-hidden="true" />
              重新加载
            </Button>
          )}
        </div>
        {diagnosticCode && (
          <details className="mt-3 text-xs text-muted-foreground">
            <summary className="cursor-pointer font-medium text-foreground">查看诊断信息</summary>
            <pre className="mt-2 overflow-x-auto rounded-md border border-border bg-card p-3 font-mono text-xs text-foreground">
              {diagnosticCode}
            </pre>
          </details>
        )}
      </div>
    );
  }

  return (
    <div className="rounded-xl border border-dashed border-border bg-card/50 px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
      <p className="text-sm font-medium text-foreground">{emptyTitle ?? "暂无数据"}</p>
      {emptyDescription && (
        <p className="mx-auto mt-1 max-w-md text-xs text-muted-foreground">{emptyDescription}</p>
      )}
      {emptyAction && <div className="mt-4 flex justify-center">{emptyAction}</div>}
    </div>
  );
}

export interface SelectableOption {
  id: string;
  title: string;
  description?: string;
  meta?: string;
  disabled?: boolean;
  disabledBadge?: string;
}

export function SelectableOptionList({
  ariaLabel,
  options,
  value,
  onChange,
  disabled = false,
}: {
  ariaLabel: string;
  options: SelectableOption[];
  value: string | null;
  onChange: (next: string) => void;
  disabled?: boolean;
}) {
  return (
    <RadioGroup
      aria-label={ariaLabel}
      value={value ?? ""}
      onValueChange={(next) => {
        if (next) onChange(next);
      }}
      className="divide-y divide-border overflow-hidden rounded-md border border-border bg-card"
    >
      {options.map((opt) => {
        const checked = value === opt.id;
        return (
          <Radio
            key={opt.id}
            value={opt.id}
            disabled={disabled || opt.disabled}
            className={cn(
              "flex w-full cursor-pointer items-start gap-3 px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-start transition-colors hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring data-disabled:cursor-not-allowed data-disabled:opacity-50",
              checked && "bg-selected",
            )}
          >
            <span
              aria-hidden="true"
              className={cn(
                "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border",
                checked
                  ? "border-foreground bg-foreground text-background"
                  : "border-input bg-card",
              )}
            >
              {checked && <span className="size-1.5 rounded-full bg-current" />}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium wrap-anywhere text-foreground">
                  {opt.title}
                </span>
                {opt.disabledBadge && <Badge variant="default">{opt.disabledBadge}</Badge>}
              </div>
              {opt.description && (
                <div className="mt-0.5 text-xs wrap-anywhere text-muted-foreground">
                  {opt.description}
                </div>
              )}
            </div>
            {opt.meta && (
              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                {opt.meta}
              </span>
            )}
          </Radio>
        );
      })}
    </RadioGroup>
  );
}
