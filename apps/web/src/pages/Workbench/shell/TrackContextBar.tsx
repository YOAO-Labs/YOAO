import type { ReactNode } from "react";

import { Button } from "@/components/ui/Button";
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
}: TrackContextBarProps) {
  const hasSecondaryContent = Boolean(secondaryContent);

  return (
    <div
      id={id}
      data-testid={testId}
      className={cn(
        "relative z-local-5 flex min-w-0 shrink-0 border-b border-border bg-background",
        hasSecondaryContent ? "min-h-12" : "min-h-(--sc-ctrl-h-sm)",
      )}
    >
      <div
        data-workbench-track-context
        role="group"
        aria-label={ariaLabel}
        className="flex w-full min-w-0 flex-col justify-center gap-1 px-2.5 py-1 text-xs text-foreground"
        onPointerDown={(event) => event.stopPropagation()}
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex min-w-0 flex-nowrap items-center gap-x-2 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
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
                  {track.sourceLabel && (
                    <span className="whitespace-nowrap">{track.sourceLabel}</span>
                  )}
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
