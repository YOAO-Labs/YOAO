import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Pause,
  Play,
  RotateCcw,
  SkipBack,
  SkipForward,
  TriangleAlert,
} from "lucide-react";

import { Button } from "@/components/shadcn/ui/button";
import { NativeSelect } from "@/components/ui/NativeSelect";
import { Tooltip } from "@/components/ui/Tooltip";
import { useElementStyle } from "@/components/ui/useElementStyle";
import { cn } from "@/lib/utils";

import { frameToTime } from "../stage/frameTimebase";
import { clampWindow, MIN_VISIBLE_SPAN, type TimelineWindow } from "../stage/timelineCoords";
import styles from "./PlaybackDock.module.css";
import { PlaybackTimeline } from "./PlaybackTimeline";
import {
  asFrame,
  formatTimecode,
  isRunning,
  playbackStatusText,
  type PlaybackDockLayout,
  type PlaybackDockModel,
  type PlaybackDockSource,
  type PlaybackError,
  type TimelineTabs,
} from "./playbackDockModel";

const MIN_TIMELINE_HEIGHT = 4 * 28 + 24 + 2;
const MIN_CANVAS_HEIGHT = 320;
const TRANSPORT_ROW_ESTIMATE = 48;
const RESIZE_KEY_STEP = 16;
const FOLLOW_LEAD = 0.1;

export const DEFAULT_PLAYBACK_DOCK_LAYOUT: PlaybackDockLayout = {
  expanded: false,
  height: 244,
};

export function usePlaybackDockConstraints(stageRootRef: RefObject<HTMLElement | null>) {
  const [stageHeight, setStageHeight] = useState(0);

  useEffect(() => {
    const element = stageRootRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const update = () => setStageHeight(element.clientHeight);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [stageRootRef]);

  if (stageHeight === 0) {
    return { maxTimelineHeight: 420, constrainedReason: null as string | null };
  }
  const available = stageHeight - MIN_CANVAS_HEIGHT - TRANSPORT_ROW_ESTIMATE;
  if (available < MIN_TIMELINE_HEIGHT) {
    return {
      maxTimelineHeight: MIN_TIMELINE_HEIGHT,
      constrainedReason: "窗口高度不足，时间轴无法展开",
    };
  }
  return {
    maxTimelineHeight: Math.min(available, 640),
    constrainedReason: null as string | null,
  };
}

interface PlaybackDockProps {
  source: PlaybackDockSource;
  layout: PlaybackDockLayout;
  onLayoutChange(layout: PlaybackDockLayout): void;
  tabs: TimelineTabs;
  onTabsChange(tabs: TimelineTabs): void;
  maxTimelineHeight: number;
  constrainedReason: string | null;
  banner?: ReactNode;
  trailing?: ReactNode;
  timelineWindow?: TimelineWindow;
  onTimelineWindowUserChange?(window: TimelineWindow): void;
  onTimelineWindowChange?(window: TimelineWindow): void;
  testId?: string;
}

export function PlaybackDock({
  source,
  layout,
  onLayoutChange,
  tabs,
  onTabsChange,
  maxTimelineHeight,
  constrainedReason,
  banner,
  trailing,
  timelineWindow: controlledTimelineWindow,
  onTimelineWindowUserChange,
  onTimelineWindowChange,
  testId = "playback-dock",
}: PlaybackDockProps) {
  const statusId = useId();
  const errorId = useId();
  const panelId = useId();
  const hintId = useId();
  const model = source.kind === "ready" ? source.model : null;
  const maxFrame = model ? model.axis.frameCount - 1 : 0;
  const [followingWindow, setFollowingWindow] = useFollowingWindow(maxFrame, model?.frame ?? 0);
  const timelineWindow = controlledTimelineWindow ?? followingWindow;
  const handleTimelineWindowChange = onTimelineWindowUserChange ?? setFollowingWindow;

  useEffect(() => {
    onTimelineWindowChange?.(timelineWindow);
  }, [onTimelineWindowChange, timelineWindow]);

  const expanded = layout.expanded && constrainedReason === null;
  const maxHeight = Math.max(MIN_TIMELINE_HEIGHT, maxTimelineHeight);
  const height = Math.min(Math.max(layout.height, MIN_TIMELINE_HEIGHT), maxHeight);
  const panelRef = useElementStyle<HTMLDivElement>(
    useMemo(() => ({ "--timeline-h": `${height}px` }) as CSSProperties, [height]),
  );

  const error: PlaybackError | null =
    source.kind === "failed"
      ? { message: source.message, stopsPlayback: true, retry: source.retry }
      : (model?.error ?? null);
  const statusText =
    source.kind === "loading" ? "正在加载时间轴" : model ? playbackStatusText(model) : "";

  return (
    <section
      aria-label="播放控制"
      data-testid={testId}
      data-playback-dock=""
      data-expanded={expanded}
      data-window-start={timelineWindow.from}
      data-window-end={timelineWindow.to}
      className="@container relative flex shrink-0 flex-col bg-card text-sm"
    >
      <ResizeHandle
        expanded={expanded}
        height={height}
        maxHeight={maxHeight}
        panelId={panelId}
        disabledHintId={constrainedReason === null ? null : hintId}
        onLayoutChange={onLayoutChange}
      />
      {error && <ErrorStrip id={errorId} error={error} />}
      {banner}
      <div className="flex shrink-0 flex-wrap items-center gap-x-1 border-t border-border px-1.5 @min-[560px]:flex-nowrap @min-[720px]:gap-x-2 @min-[720px]:px-(--sc-pad-box-x)">
        <Transport model={model} describedBy={error?.stopsPlayback ? errorId : statusId} />
        {model ? (
          <FrameField model={model} />
        ) : (
          <span className="font-sans tabular-nums text-muted-foreground">— / —</span>
        )}
        {model && <Scrubber model={model} timelineWindow={expanded ? timelineWindow : null} />}
        <div className="ml-auto flex h-[calc(var(--sc-ctrl-h-sm)-1px)] min-w-0 flex-1 items-center gap-1 overflow-x-auto whitespace-nowrap [scrollbar-width:none] @min-[560px]:flex-initial @min-[720px]:gap-2">
          {model && (
            <NativeSelect
              aria-label="播放速率"
              value={String(model.rate)}
              onChange={(event) => model.commands.setRate(Number(event.currentTarget.value))}
              wrapperClassName="shrink-0"
              className="h-(--sc-ctrl-h-xs) font-sans tabular-nums"
            >
              {model.rates.map((rate) => (
                <option key={rate.value} value={rate.value}>
                  {rate.label}
                </option>
              ))}
            </NativeSelect>
          )}
          <span
            id={statusId}
            role="status"
            title={statusText}
            className="truncate text-xs text-muted-foreground @min-[720px]:w-[7em]"
          >
            {statusText}
          </span>
          {trailing}
          {constrainedReason !== null && (
            <span id={hintId} className="text-xs text-muted-foreground">
              {constrainedReason}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center">
          <Tooltip name={expanded ? "收起时间轴" : "展开时间轴"} side="top">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="时间轴"
              aria-expanded={expanded}
              aria-controls={panelId}
              aria-disabled={constrainedReason !== null || undefined}
              aria-describedby={constrainedReason === null ? undefined : hintId}
              data-testid="playback-dock-toggle"
              className="aria-disabled:opacity-50"
              onClick={() => {
                if (constrainedReason !== null) return;
                onLayoutChange({ expanded: !expanded, height });
              }}
            >
              {expanded ? <ChevronDown aria-hidden="true" /> : <ChevronUp aria-hidden="true" />}
            </Button>
          </Tooltip>
        </div>
      </div>
      <div
        id={panelId}
        ref={panelRef}
        hidden={!expanded}
        data-testid="playback-dock-timeline"
        className="flex h-(--timeline-h) flex-col border-t border-border"
      >
        {expanded &&
          (model ? (
            <PlaybackTimeline
              model={model}
              timelineWindow={timelineWindow}
              onTimelineWindowChange={handleTimelineWindowChange}
              tabs={tabs}
              onTabsChange={onTabsChange}
            />
          ) : (
            <TimelinePlaceholder />
          ))}
      </div>
    </section>
  );
}

function useFollowingWindow(maxFrame: number, frame: number) {
  const [view, setView] = useState(() => ({
    maxFrame,
    frame,
    window: { from: 0, to: maxFrame } as TimelineWindow,
  }));
  let next = view;
  if (view.maxFrame !== maxFrame) {
    next = { maxFrame, frame, window: { from: 0, to: maxFrame } };
  } else if (view.frame !== frame) {
    const { from, to } = view.window;
    const span = to - from;
    next = {
      maxFrame,
      frame,
      window:
        frame < from || frame > to
          ? clampWindow(
              { from: frame - span * FOLLOW_LEAD, to: frame + span * (1 - FOLLOW_LEAD) },
              maxFrame,
              Math.min(MIN_VISIBLE_SPAN, maxFrame),
            )
          : view.window,
    };
  }
  if (next !== view) setView(next);
  const setWindow = (window: TimelineWindow) => setView((current) => ({ ...current, window }));
  return [next.window, setWindow] as const;
}

function Transport({
  model,
  describedBy,
}: {
  model: PlaybackDockModel | null;
  describedBy: string;
}) {
  const running = model !== null && isRunning(model.phase);
  const playBlocked =
    model === null ||
    model.error?.stopsPlayback === true ||
    (!running && model.playBlockedReason !== null);
  const maxFrame = model ? model.axis.frameCount - 1 : 0;

  return (
    <div role="group" aria-label="播放" className="flex items-center gap-0.5">
      <TransportButton
        label="第一帧"
        hotkey="Home"
        disabled={!model}
        onClick={() => model?.commands.seek(asFrame(0))}
      >
        <SkipBack aria-hidden="true" />
      </TransportButton>
      <TransportButton
        label="上一帧"
        hotkey="←"
        disabled={!model}
        onClick={() => model?.commands.step(-1)}
      >
        <ChevronLeft aria-hidden="true" />
      </TransportButton>
      <Tooltip name={running ? "暂停" : "播放"} hotkey="Space" side="top">
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={running ? "暂停" : "播放"}
          aria-keyshortcuts="Space"
          aria-disabled={playBlocked || undefined}
          aria-describedby={playBlocked ? describedBy : undefined}
          data-testid="playback-dock-play"
          className="aria-disabled:opacity-50"
          onClick={() => {
            if (!model) return;
            if (running) model.commands.pause();
            else if (!playBlocked) model.commands.play();
          }}
        >
          {running ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}
        </Button>
      </Tooltip>
      <TransportButton
        label="下一帧"
        hotkey="→"
        disabled={!model}
        onClick={() => model?.commands.step(1)}
      >
        <ChevronRight aria-hidden="true" />
      </TransportButton>
      <TransportButton
        label="最后一帧"
        hotkey="End"
        disabled={!model}
        onClick={() => model?.commands.seek(asFrame(maxFrame))}
      >
        <SkipForward aria-hidden="true" />
      </TransportButton>
    </div>
  );
}

function TransportButton({
  label,
  hotkey,
  disabled,
  onClick,
  children,
}: {
  label: string;
  hotkey: string;
  disabled: boolean;
  onClick(): void;
  children: ReactNode;
}) {
  return (
    <Tooltip name={label} hotkey={hotkey} side="top">
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label={label}
        disabled={disabled}
        onClick={onClick}
      >
        {children}
      </Button>
    </Tooltip>
  );
}

function FrameField({ model }: { model: PlaybackDockModel }) {
  const [draft, setDraft] = useState<string | null>(null);
  const maxFrame = model.axis.frameCount - 1;
  const { timebase } = model.axis;
  const commit = () => {
    if (draft === null) return;
    const value = Number.parseInt(draft, 10);
    if (Number.isFinite(value)) {
      model.commands.seek(asFrame(Math.min(Math.max(value, 0), maxFrame)));
    }
    setDraft(null);
  };

  return (
    <div className="flex items-center gap-1.5 font-sans tabular-nums">
      <input
        aria-label="当前帧"
        data-testid="playback-dock-frame-input"
        inputMode="numeric"
        value={draft ?? String(model.frame)}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => setDraft(event.currentTarget.value.replace(/\D/g, ""))}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit();
          if (event.key === "Escape") setDraft(null);
        }}
        className="h-(--sc-ctrl-h-xs) w-[7ch] rounded-md border border-border bg-background px-1 text-center leading-none text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
      />
      <span className="text-muted-foreground">/ {maxFrame}</span>
      {timebase && (
        <span className="hidden text-xs text-muted-foreground @min-[720px]:inline">
          {formatTimecode(frameToTime(model.frame, timebase))}
        </span>
      )}
    </div>
  );
}

const THUMB_HALF = 6;

function Scrubber({
  model,
  timelineWindow,
}: {
  model: PlaybackDockModel;
  timelineWindow: TimelineWindow | null;
}) {
  const { axis, frame, lanes } = model;
  const maxFrame = axis.frameCount - 1;
  const [hoverFrame, setHoverFrame] = useState<number | null>(null);
  const pct = (value: number) => `${maxFrame > 0 ? (value / maxFrame) * 100 : 0}%`;
  const spanPct = (range: { from: number; to: number }) =>
    `${maxFrame > 0 ? ((range.to - range.from) / maxFrame) * 100 : 0}%`;
  const hoverRef = useElementStyle<HTMLSpanElement>(
    useMemo(
      () =>
        ({
          "--hover-x": `${hoverFrame === null || maxFrame <= 0 ? 0 : (hoverFrame / maxFrame) * 100}%`,
        }) as CSSProperties,
      [hoverFrame, maxFrame],
    ),
  );
  const selectedObject = lanes.find((lane) => lane.kind === "object" && lane.selected);
  const issueMarkers = useMemo(() => {
    const lane = lanes.find(
      (item): item is Extract<(typeof lanes)[number], { kind: "markers" }> =>
        item.kind === "markers" && item.purpose === "issue",
    );
    return lane?.markers ?? [];
  }, [lanes]);
  const densityLane = lanes.find(
    (lane): lane is Extract<(typeof lanes)[number], { kind: "density" }> => lane.kind === "density",
  );
  const densityByFrame = useMemo(() => {
    if (!densityLane?.secondaryLabel) return null;
    const map = new Map<number, { count: number; secondaryCount: number }>();
    for (const bin of densityLane.bins) {
      if (bin.range.from === bin.range.to) {
        map.set(bin.range.from, {
          count: bin.count,
          secondaryCount: bin.secondaryCount ?? 0,
        });
      }
    }
    return map;
  }, [densityLane]);
  const cameraDensityFrames = useMemo(() => {
    if (!densityLane?.secondaryLabel) return [];
    return densityLane.bins
      .filter((bin) => (bin.secondaryCount ?? 0) > 0 && bin.range.from === bin.range.to)
      .map((bin) => bin.range.from);
  }, [densityLane]);
  const hoverDensity =
    hoverFrame !== null && densityByFrame ? (densityByFrame.get(hoverFrame) ?? null) : null;
  const describeFrame = (value: number) =>
    `第 ${value} 帧，共 ${axis.frameCount} 帧${
      axis.timebase ? `，${formatTimecode(frameToTime(value, axis.timebase))}` : ""
    }`;
  const pointerFrame = (event: PointerEvent<HTMLInputElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const ratio = (event.clientX - rect.left - THUMB_HALF) / (rect.width - THUMB_HALF * 2);
    return Math.round(Math.min(Math.max(ratio, 0), 1) * maxFrame);
  };
  const showWindow =
    timelineWindow !== null && (timelineWindow.from > 0 || timelineWindow.to < maxFrame);

  return (
    <div
      data-testid="playback-dock-scrubber"
      className="relative order-last h-(--sc-ctrl-h-sm) min-w-24 basis-full rounded-sm has-[input:focus-visible]:outline-2 has-[input:focus-visible]:-outline-offset-2 has-[input:focus-visible]:outline-ring @min-[560px]:order-none @min-[560px]:h-(--sc-ctrl-h-xs) @min-[560px]:flex-1"
    >
      <svg
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 left-1.5 h-3 w-[calc(100%-12px)] -translate-y-1/2 overflow-visible"
      >
        <rect width="100%" y="4" height="4" rx="2" className="fill-muted" />
        {model.bufferedRanges.map((range) => (
          <rect
            key={`${range.from}-${range.to}`}
            x={pct(range.from)}
            width={spanPct(range)}
            y="4"
            height="4"
            className="fill-muted-foreground/35"
          />
        ))}
        <rect width={pct(frame)} y="4" height="4" rx="2" className="fill-primary" />
        {model.loop && (
          <rect
            x={pct(model.loop.from)}
            width={spanPct(model.loop)}
            y="1"
            height="10"
            rx="2"
            className="fill-status-info/15 stroke-status-info"
            strokeWidth={1.5}
          />
        )}
        {showWindow && (
          <rect
            x={pct(timelineWindow.from)}
            width={spanPct(timelineWindow)}
            y="0"
            height="12"
            rx="2"
            className="fill-foreground/5 stroke-foreground/40"
          />
        )}
        {selectedObject?.kind === "object" &&
          selectedObject.keyframes.map((keyframe) => (
            <svg key={keyframe} x={pct(keyframe)} y="6" overflow="visible">
              <path
                data-testid="playback-dock-track-keyframe"
                d="M0 -4L4 0L0 4L-4 0Z"
                fill={selectedObject.color}
                className="stroke-card"
                strokeWidth={1}
              />
            </svg>
          ))}
        {cameraDensityFrames.map((densityFrame) => (
          <circle
            key={`cam-density-${densityFrame}`}
            data-testid="playback-scrubber-camera-density"
            cx={pct(densityFrame)}
            cy="10"
            r="1.75"
            className="fill-status-info"
          />
        ))}
        <circle cx={pct(frame)} cy="6" r="6" className="fill-primary stroke-card" strokeWidth={2} />
      </svg>
      <input
        type="range"
        aria-label="播放位置"
        aria-valuetext={describeFrame(frame)}
        min={0}
        max={maxFrame}
        step={1}
        value={frame}
        onChange={(event) => model.commands.seek(asFrame(Number(event.currentTarget.value)))}
        onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
          if (event.key !== "PageUp" && event.key !== "PageDown") return;
          event.preventDefault();
          model.commands.step(
            event.key === "PageUp" ? model.largeFrameStep : -model.largeFrameStep,
          );
        }}
        onPointerMove={(event) => setHoverFrame(pointerFrame(event))}
        onPointerLeave={() => setHoverFrame(null)}
        className={cn(
          styles.range,
          "absolute inset-0 size-full cursor-pointer opacity-0 focus-visible:outline-none",
        )}
      />
      {issueMarkers.length > 0 && (
        <span className="pointer-events-none absolute inset-y-0 inset-x-1.5">
          {issueMarkers.map((marker) => (
            <ScrubberIssueMarker
              key={`issue-${marker.frame}`}
              frame={marker.frame}
              left={pct(marker.frame)}
              onActivate={(target) =>
                (model.commands.seekIssueFrame ?? model.commands.seek)(target)
              }
            />
          ))}
        </span>
      )}
      {hoverFrame !== null && (
        <span className="pointer-events-none absolute inset-x-1.5 bottom-full mb-1">
          <span
            ref={hoverRef}
            className="absolute bottom-0 left-(--hover-x) z-tooltip -translate-x-1/2 rounded-sm bg-popover px-1.5 text-xs whitespace-nowrap text-popover-foreground shadow-md font-sans tabular-nums"
          >
            {hoverFrame}
            {axis.timebase && ` · ${formatTimecode(frameToTime(hoverFrame, axis.timebase))}`}
            {densityLane?.secondaryLabel &&
              hoverDensity &&
              ` · 3D: ${hoverDensity.count} · ${densityLane.secondaryLabel}: ${hoverDensity.secondaryCount}`}
          </span>
        </span>
      )}
    </div>
  );
}

function ScrubberIssueMarker({
  frame,
  left,
  onActivate,
}: {
  frame: ReturnType<typeof asFrame>;
  left: string;
  onActivate(frame: ReturnType<typeof asFrame>): void;
}) {
  const ref = useElementStyle<HTMLButtonElement>(
    useMemo(() => ({ "--marker-x": left }) as CSSProperties, [left]),
  );
  const label = `问题 · F ${frame}`;
  return (
    <button
      ref={ref}
      type="button"
      data-testid="video-issue-marker"
      data-workbench-issue-navigation=""
      title={label}
      aria-label={label}
      onPointerDown={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onActivate(frame);
      }}
      className="pointer-events-auto absolute top-1/2 left-(--marker-x) z-local-1 size-3 -translate-x-1/2 -translate-y-1/2 cursor-pointer rounded-full border border-card bg-status-danger focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
    />
  );
}

function ResizeHandle({
  expanded,
  height,
  maxHeight,
  panelId,
  disabledHintId,
  onLayoutChange,
}: {
  expanded: boolean;
  height: number;
  maxHeight: number;
  panelId: string;
  disabledHintId: string | null;
  onLayoutChange(layout: PlaybackDockLayout): void;
}) {
  const drag = useRef<{ startY: number; startHeight: number } | null>(null);
  const disabled = disabledHintId !== null;
  const resize = (next: number) => {
    if (next < MIN_TIMELINE_HEIGHT / 2) {
      onLayoutChange({ expanded: false, height });
      return;
    }
    onLayoutChange({
      expanded: true,
      height: Math.min(Math.max(next, MIN_TIMELINE_HEIGHT), maxHeight),
    });
  };

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-label="时间轴高度"
      aria-orientation="horizontal"
      aria-controls={panelId}
      aria-valuemin={0}
      aria-valuemax={maxHeight}
      aria-valuenow={expanded ? height : 0}
      aria-disabled={disabled || undefined}
      aria-describedby={disabledHintId ?? undefined}
      className="group absolute inset-x-0 -top-1 z-dock-control flex h-2 cursor-row-resize justify-center outline-none focus-visible:bg-ring/30 aria-disabled:cursor-default"
      onKeyDown={(event) => {
        if (disabled) return;
        const current = expanded ? height : 0;
        let next: number | null = null;
        if (event.key === "ArrowUp") next = expanded ? current + RESIZE_KEY_STEP : height;
        else if (event.key === "ArrowDown") next = current - RESIZE_KEY_STEP;
        else if (event.key === "Home") next = 0;
        else if (event.key === "End") next = maxHeight;
        else if (event.key === "Enter") {
          event.preventDefault();
          onLayoutChange({ expanded: !expanded, height });
          return;
        }
        if (next === null) return;
        event.preventDefault();
        resize(next);
      }}
      onPointerDown={(event) => {
        if (disabled || event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { startY: event.clientY, startHeight: expanded ? height : 0 };
      }}
      onPointerMove={(event) => {
        if (!drag.current) return;
        resize(drag.current.startHeight + drag.current.startY - event.clientY);
      }}
      onPointerUp={(event) => {
        drag.current = null;
        event.currentTarget.releasePointerCapture(event.pointerId);
      }}
    >
      <span className="mt-0.5 h-1 w-8 rounded-full bg-border group-hover:bg-muted-foreground group-focus-visible:bg-ring group-aria-disabled:bg-border" />
    </div>
  );
}

function ErrorStrip({ id, error }: { id: string; error: PlaybackError }) {
  return (
    <div
      id={id}
      role={error.stopsPlayback ? "alert" : undefined}
      data-testid="playback-dock-error"
      className="flex min-h-(--sc-ctrl-h-sm) items-center gap-2 border-t border-border bg-status-danger-soft px-(--sc-pad-box-x) text-xs text-status-danger"
    >
      <TriangleAlert aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1">{error.message}</span>
      <Button type="button" variant="outline" size="xs" onClick={error.retry}>
        <RotateCcw aria-hidden="true" />
        重试
      </Button>
    </div>
  );
}

function TimelinePlaceholder() {
  return (
    <div aria-hidden="true" className="flex flex-col gap-2 px-(--sc-pad-box-x) py-2">
      {[0, 1, 2, 3].map((row) => (
        <div key={row} className="flex items-center gap-3">
          <span className="h-3 w-20 rounded-sm bg-muted" />
          <span className="h-3 flex-1 rounded-sm bg-muted" />
        </div>
      ))}
    </div>
  );
}
