import type { ReactNode } from "react";

import { Button } from "@/components/ui/Button";
import { Icon, type IconName } from "@/components/ui/Icon";
import { listStyles } from "@/components/ui/listStyles";
import { cn } from "@/lib/utils";

export const QUEUE_SEARCH_WIDTH = 220;
export const QUEUE_FILTER_PANEL_CLASS = "w-72";

export function queueTableSurfaceClass({
  fillHeight,
  itemCount,
}: {
  fillHeight: boolean;
  itemCount: number;
}): string {
  return cn(
    listStyles.surface,
    "flex min-h-0 flex-col",
    fillHeight ? "flex-1" : itemCount > 10 && "max-h-[min(60dvh,36rem)]",
  );
}

export function QueueToolbar({
  title,
  countText,
  meta,
  controls,
}: {
  title: string;
  countText: string;
  meta?: ReactNode;
  controls?: ReactNode;
}) {
  return (
    <div className="flex min-h-(--sc-ctrl-h-sm) shrink-0 flex-wrap items-center justify-between gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h2 className="text-sm font-semibold text-foreground">{title}</h2>
        <span className="text-xs text-muted-foreground tabular-nums">{countText}</span>
        {meta}
      </div>
      {controls && <div className="flex flex-wrap items-center justify-end gap-2">{controls}</div>}
    </div>
  );
}

export function QueueRefreshButton({
  ariaLabel,
  isFetching,
  onClick,
}: {
  ariaLabel: string;
  isFetching: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      aria-label={ariaLabel}
      disabled={isFetching}
      onClick={onClick}
    >
      <Icon
        name="refresh"
        size={14}
        className={isFetching ? "animate-spin motion-reduce:animate-none" : undefined}
      />
      刷新
    </Button>
  );
}

export type QueueState =
  | { kind: "loading"; message: string }
  | {
      kind: "error";
      title: string;
      description: string;
      onRetry?: () => void;
      isRetrying?: boolean;
    }
  | {
      kind: "empty";
      icon?: IconName;
      title: string;
      description: string;
      action?: ReactNode;
    };

export function QueueStateSurface({ state }: { state: QueueState }) {
  switch (state.kind) {
    case "loading":
      return (
        <div
          role="status"
          aria-live="polite"
          className={cn(
            listStyles.surface,
            "px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center text-xs text-muted-foreground",
          )}
        >
          {state.message}
        </div>
      );
    case "error":
      return (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-status-danger/30 bg-status-danger-soft p-(--sc-pad-panel)"
        >
          <div className="min-w-0 space-y-1">
            <p className="text-sm font-medium text-status-danger">{state.title}</p>
            <p className="text-xs text-muted-foreground">{state.description}</p>
          </div>
          {state.onRetry && (
            <Button
              type="button"
              size="sm"
              variant="default"
              disabled={state.isRetrying}
              onClick={state.onRetry}
            >
              重新加载
            </Button>
          )}
        </div>
      );
    case "empty":
      return (
        <div
          className={cn(
            listStyles.surface,
            "flex flex-col items-center justify-center gap-2 px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center",
          )}
        >
          {state.icon && <Icon name={state.icon} size={24} className="text-muted-foreground" />}
          <p className="text-sm font-medium text-foreground">{state.title}</p>
          <p className="max-w-md text-xs text-muted-foreground">{state.description}</p>
          {state.action && <div className="pt-1">{state.action}</div>}
        </div>
      );
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}
