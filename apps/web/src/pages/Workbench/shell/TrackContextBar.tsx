import type { ReactNode } from "react";
import { ChevronDown } from "lucide-react";

import { Button } from "@/components/ui/Button";
import { DropdownMenu, type DropdownItem } from "@/components/ui/DropdownMenu";
import { Icon } from "@/components/ui/Icon";
import { cn } from "@/lib/utils";

export type TrackContextTone = "emerald" | "info" | "amber" | "rose" | "muted";

export interface TrackContextAction {
  id: string;
  label: string;
  onClick: () => void;
  shortcut?: string;
  disabled?: boolean;
  active?: boolean;
}

export interface TrackContextNavTarget {
  label: string;
  frame: number | null;
  onJump: (frame: number) => void;
}

export interface TrackContextTrackInfo {
  numberLabel?: string | null;
  trackBadge?: { label: string; tone?: TrackContextTone; testId?: string } | null;
  className: string;
  shortId?: string | null;
  color: string;
  stateLabel?: string | null;
  stateDataAttr?: string;
  stateTone?: TrackContextTone;
  stateTestId?: string;
  sourceLabel?: string | null;
  sourceDetail?: string | null;
  sourceTestId?: string;
  occluded?: boolean;
  locked?: boolean;
  hidden?: boolean;
  readOnly?: boolean;
}

export interface TrackContextBarProps {
  id?: string;
  testId?: string;
  ariaLabel?: string;
  frameLabel: string;
  frameTestId?: string;
  frameBadge?: { label: string; tone?: TrackContextTone } | null;
  track: TrackContextTrackInfo | null;
  emptySummary?: string;
  previousTarget?: TrackContextNavTarget | null;
  nextTarget?: TrackContextNavTarget | null;
  actions?: readonly TrackContextAction[];
  shortcuts?: ReadonlyArray<{ key: string; label: string }>;
  secondaryContent?: ReactNode;
  inline?: boolean;
}

const TONE_CLASSES: Record<TrackContextTone, string> = {
  emerald: "text-chart-emerald",
  info: "text-status-info",
  amber: "text-chart-amber",
  rose: "text-chart-rose",
  muted: "text-muted-foreground",
};

const BUTTON_CLASS = "shrink-0 whitespace-nowrap hover:translate-y-0 transition-none";
const KEY_CLASS =
  "inline-flex items-center rounded border border-border bg-muted px-1 py-0.5 font-mono text-xs leading-none text-muted-foreground";

export function TrackContextBar({
  id,
  testId = "track-context-bar",
  ariaLabel = "当前轨迹上下文",
  frameLabel,
  frameTestId,
  frameBadge = null,
  track,
  emptySummary = "选择轨迹查看当前帧状态",
  previousTarget = null,
  nextTarget = null,
  actions = [],
  shortcuts = [],
  secondaryContent,
  inline = false,
}: TrackContextBarProps) {
  const trackSummary = track ? (
    <>
      <span
        className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap"
        title={track.shortId ? `${track.className} · ${track.shortId}` : track.className}
      >
        <svg className="size-2 shrink-0" aria-hidden="true" viewBox="0 0 10 10">
          <circle cx="5" cy="5" r="5" fill={track.color} />
        </svg>
        {track.numberLabel && (
          <span className="shrink-0 font-mono text-xs leading-none font-medium text-foreground">
            {track.numberLabel}
          </span>
        )}
        {track.trackBadge && (
          <span
            data-testid={track.trackBadge.testId}
            className={cn(
              "shrink-0 whitespace-nowrap rounded bg-muted px-1.5 py-0.5 font-sans text-xs leading-none font-medium",
              TONE_CLASSES[track.trackBadge.tone ?? "muted"],
            )}
          >
            {track.trackBadge.label}
          </span>
        )}
        <span className="max-w-32 truncate text-xs font-medium">{track.className}</span>
      </span>
      {track.shortId && !track.numberLabel && (
        <span className="shrink-0 whitespace-nowrap font-mono text-muted-foreground">
          {track.shortId}
        </span>
      )}
      {track.stateLabel && (
        <span
          data-testid={track.stateTestId}
          data-state={track.stateDataAttr}
          className={cn(
            "shrink-0 whitespace-nowrap rounded bg-muted px-1.5 py-0.5 leading-none font-medium",
            TONE_CLASSES[track.stateTone ?? "muted"],
          )}
        >
          {track.stateLabel}
        </span>
      )}
      {(track.sourceLabel || track.sourceDetail) && (
        <span
          data-testid={track.sourceTestId}
          className="inline-flex shrink-0 items-center gap-x-1.5 whitespace-nowrap text-muted-foreground"
        >
          {track.sourceLabel && <span className="whitespace-nowrap">{track.sourceLabel}</span>}
          {track.sourceDetail && (
            <span className="whitespace-nowrap tabular-nums">{track.sourceDetail}</span>
          )}
        </span>
      )}
      {track.occluded && (
        <span className="shrink-0 whitespace-nowrap text-status-caution">遮挡</span>
      )}
      {track.locked && (
        <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-muted-foreground">
          <Icon name="lock" size={12} />
          已锁定
        </span>
      )}
      {track.hidden && (
        <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-muted-foreground">
          <Icon name="eyeOff" size={12} />
          已隐藏
        </span>
      )}
      {track.readOnly && (
        <span className="shrink-0 whitespace-nowrap text-muted-foreground">只读</span>
      )}
    </>
  ) : null;

  if (inline) {
    const inlineMenuItems: DropdownItem[] = [];
    if (track) {
      if (previousTarget) {
        inlineMenuItems.push({
          id: "previous-target",
          icon: "chevLeft",
          label:
            previousTarget.frame !== null
              ? `${previousTarget.label} F${previousTarget.frame}`
              : previousTarget.label,
          disabled: previousTarget.frame === null,
          onSelect: () => {
            if (previousTarget.frame !== null) previousTarget.onJump(previousTarget.frame);
          },
        });
      }
      if (nextTarget) {
        inlineMenuItems.push({
          id: "next-target",
          icon: "chevRight",
          label:
            nextTarget.frame !== null
              ? `${nextTarget.label} F${nextTarget.frame}`
              : nextTarget.label,
          disabled: nextTarget.frame === null,
          onSelect: () => {
            if (nextTarget.frame !== null) nextTarget.onJump(nextTarget.frame);
          },
        });
      }
      if (inlineMenuItems.length > 0 && actions.length > 0) {
        inlineMenuItems.push({ id: "divider-actions", label: "", divider: true });
      }
      for (const action of actions) {
        inlineMenuItems.push({
          id: action.id,
          label: action.label,
          kbd: action.shortcut,
          active: action.active,
          disabled: action.disabled,
          onSelect: action.onClick,
        });
      }
    }
    const hasActiveAction = actions.some((action) => action.active);

    return (
      <div
        id={id}
        data-testid={testId}
        data-workbench-track-context
        role="group"
        aria-label={ariaLabel}
        className="flex h-full min-w-0 flex-1 flex-nowrap items-center gap-x-1.5 overflow-x-clip text-xs leading-none text-foreground"
        onPointerDown={(event) => event.stopPropagation()}
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
      >
        <span
          data-testid={frameTestId}
          className="shrink-0 whitespace-nowrap font-sans font-medium tabular-nums"
        >
          {frameLabel}
        </span>
        {frameBadge && (
          <span
            className={cn(
              "shrink-0 whitespace-nowrap rounded bg-muted px-1.5 py-0.5 leading-none font-medium",
              TONE_CLASSES[frameBadge.tone ?? "muted"],
            )}
          >
            {frameBadge.label}
          </span>
        )}
        {track && inlineMenuItems.length > 0 ? (
          <DropdownMenu
            align="start"
            panelAriaLabel={ariaLabel}
            items={inlineMenuItems}
            trigger={(trigger) => (
              <button
                {...trigger}
                type="button"
                data-testid={`${testId}-actions-trigger`}
                title="展开轨迹跳转与跨帧操作"
                className={cn(
                  "inline-flex h-(--sc-ctrl-h-xs) min-w-0 max-w-full shrink items-center gap-1.5 overflow-hidden rounded-sm px-1.5 text-xs leading-none text-foreground transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
                  hasActiveAction && "bg-accent",
                )}
              >
                <span className="flex min-w-0 items-center gap-1.5 overflow-hidden">
                  {trackSummary}
                </span>
                <ChevronDown className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
              </button>
            )}
          />
        ) : track ? (
          <button
            type="button"
            disabled
            data-testid={`${testId}-actions-trigger`}
            aria-label={`${track.className}（当前无可用轨迹操作）`}
            className="inline-flex h-(--sc-ctrl-h-xs) min-w-0 max-w-full shrink items-center gap-1.5 overflow-hidden rounded-sm px-1.5 text-xs leading-none text-foreground disabled:cursor-not-allowed disabled:opacity-55"
          >
            <span className="flex min-w-0 items-center gap-1.5 overflow-hidden">
              {trackSummary}
            </span>
            <ChevronDown className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
          </button>
        ) : (
          <button
            type="button"
            disabled
            data-testid={`${testId}-actions-trigger`}
            aria-label="轨迹操作（未选择轨迹）"
            className="inline-flex h-(--sc-ctrl-h-xs) min-w-0 shrink-0 items-center gap-1 rounded-sm px-1.5 text-xs leading-none font-medium text-muted-foreground disabled:cursor-not-allowed disabled:opacity-45"
          >
            <span className="whitespace-nowrap">轨迹操作</span>
            <ChevronDown className="size-3 shrink-0" aria-hidden="true" />
          </button>
        )}
      </div>
    );
  }

  return (
    <div id={id} data-testid={testId} className="relative z-local-5 min-w-0 shrink-0 bg-background">
      <div
        data-workbench-track-context
        role="group"
        aria-label={ariaLabel}
        className="flex w-full min-w-0 flex-col text-xs text-foreground"
        onPointerDown={(event) => event.stopPropagation()}
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex h-(--sc-ctrl-h-sm) min-w-0 flex-nowrap items-center gap-x-2 overflow-x-auto border-b border-border px-2.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <span
            data-testid={frameTestId}
            className="shrink-0 whitespace-nowrap font-sans font-medium tabular-nums"
          >
            {frameLabel}
          </span>
          {frameBadge && (
            <span
              className={cn(
                "shrink-0 whitespace-nowrap rounded bg-muted px-1.5 py-0.5 leading-none font-medium",
                TONE_CLASSES[frameBadge.tone ?? "muted"],
              )}
            >
              {frameBadge.label}
            </span>
          )}
          {track ? (
            trackSummary
          ) : (
            <span className="truncate whitespace-nowrap text-xs text-muted-foreground">
              {emptySummary}
            </span>
          )}
          {track && (previousTarget || nextTarget || actions.length > 0) && (
            <div className="flex shrink-0 flex-nowrap items-center gap-1">
              {previousTarget && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  aria-label={previousTarget.label}
                  title={
                    previousTarget.frame !== null
                      ? `${previousTarget.label} (F${previousTarget.frame})`
                      : previousTarget.label
                  }
                  disabled={previousTarget.frame === null}
                  onClick={() =>
                    previousTarget.frame !== null && previousTarget.onJump(previousTarget.frame)
                  }
                  className={BUTTON_CLASS}
                >
                  <Icon name="chevLeft" size={12} />
                  {previousTarget.label}
                  {previousTarget.frame !== null && (
                    <span className="font-sans tabular-nums">F{previousTarget.frame}</span>
                  )}
                </Button>
              )}
              {nextTarget && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  aria-label={nextTarget.label}
                  title={
                    nextTarget.frame !== null
                      ? `${nextTarget.label} (F${nextTarget.frame})`
                      : nextTarget.label
                  }
                  disabled={nextTarget.frame === null}
                  onClick={() => nextTarget.frame !== null && nextTarget.onJump(nextTarget.frame)}
                  className={BUTTON_CLASS}
                >
                  {nextTarget.label}
                  {nextTarget.frame !== null && (
                    <span className="font-sans tabular-nums">F{nextTarget.frame}</span>
                  )}
                  <Icon name="chevRight" size={12} />
                </Button>
              )}
              {actions.map((action) => (
                <Button
                  key={action.id}
                  type="button"
                  size="xs"
                  variant={action.active ? "primary" : "default"}
                  aria-label={action.label}
                  aria-pressed={action.active}
                  title={action.shortcut ? `${action.label} (${action.shortcut})` : action.label}
                  disabled={action.disabled}
                  onClick={action.onClick}
                  className={BUTTON_CLASS}
                >
                  {action.label}
                </Button>
              ))}
            </div>
          )}
          {shortcuts.length > 0 && (
            <div className="ml-auto flex shrink-0 flex-nowrap items-center gap-x-2 text-xs text-muted-foreground">
              {shortcuts.slice(0, 5).map((shortcut) => (
                <span
                  key={`${shortcut.key}:${shortcut.label}`}
                  className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap"
                >
                  <kbd className={KEY_CLASS}>{shortcut.key}</kbd>
                  <span>{shortcut.label}</span>
                </span>
              ))}
            </div>
          )}
        </div>
        {secondaryContent}
      </div>
    </div>
  );
}
