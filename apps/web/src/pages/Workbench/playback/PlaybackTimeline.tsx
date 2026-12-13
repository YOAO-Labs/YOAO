import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  Bookmark,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Info,
  OctagonX,
  Repeat,
  TriangleAlert,
  X,
  ZoomIn,
  ZoomOut,
  type LucideProps,
} from "lucide-react";

import { Button } from "@/components/shadcn/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/shadcn/ui/tabs";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { useElementStyle } from "@/components/ui/useElementStyle";
import { TASK_STATUS_LABELS } from "@/constants/roles";
import { cn } from "@/lib/utils";
import type { TaskStatus } from "@/types";

import styles from "./PlaybackDock.module.css";

import {
  MIN_VISIBLE_SPAN,
  niceFrameStep,
  panWindow,
  spacedRulerLabels,
  ZOOM_WHEEL_K,
  zoomWindow,
  type TimelineWindow,
} from "../stage/timelineCoords";
import {
  asFrame,
  closeTimelineTab,
  openTimelineTab,
  type DensityBin,
  type FrameIndex,
  type MarkerTone,
  type PlaybackDockModel,
  type SceneFrameStatus,
  type TimelineDetailTab,
  type TimelineLane,
  type TimelineTab,
  type TimelineTabs,
} from "./playbackDockModel";

const LANE_ORDER: Record<TimelineLane["kind"], number> = {
  status: 0,
  density: 1,
  class: 2,
  object: 3,
  range: 4,
  markers: 5,
};
const RANGE_LABELS = { chapter: "章节", segment: "片段", propagation: "传播", review: "待复核" };
const MARKER_LABELS = { bookmark: "书签", issue: "问题", quality: "质检" };
const SNAP_PX = 6;
const RULER_LABEL_PX = 40;

type StatusKey = TaskStatus | "missing" | "unavailable";
const STATUS_STYLE: Record<StatusKey, { label: string; glyph: string; fill: string; ink: string }> =
  {
    completed: {
      label: TASK_STATUS_LABELS.completed,
      glyph: "✓",
      fill: "fill-status-positive-soft",
      ink: "fill-status-positive",
    },
    review: {
      label: TASK_STATUS_LABELS.review,
      glyph: "◐",
      fill: "fill-status-caution-soft",
      ink: "fill-status-caution",
    },
    rejected: {
      label: TASK_STATUS_LABELS.rejected,
      glyph: "↺",
      fill: "fill-status-danger-soft",
      ink: "fill-status-danger",
    },
    in_progress: {
      label: TASK_STATUS_LABELS.in_progress,
      glyph: "▸",
      fill: "fill-status-info-soft",
      ink: "fill-status-info",
    },
    pending: {
      label: TASK_STATUS_LABELS.pending,
      glyph: "·",
      fill: "fill-muted",
      ink: "fill-muted-foreground",
    },
    uploading: {
      label: TASK_STATUS_LABELS.uploading,
      glyph: "↑",
      fill: "fill-muted",
      ink: "fill-muted-foreground",
    },
    missing: { label: "缺失", glyph: "–", fill: "fill-none", ink: "fill-muted-foreground" },
    unavailable: {
      label: "不可访问",
      glyph: "⊘",
      fill: "fill-muted",
      ink: "fill-muted-foreground",
    },
  };
const TONE_INK: Record<MarkerTone, string> = {
  neutral: "text-muted-foreground",
  info: "text-status-info",
  caution: "text-status-caution",
  danger: "text-status-danger",
};

type ObjectLane = Extract<TimelineLane, { kind: "object" }>;
type ClassLane = Extract<TimelineLane, { kind: "class" }>;
type FixedLane = Exclude<TimelineLane, ObjectLane | ClassLane>;

const isObjectLane = (lane: TimelineLane): lane is ObjectLane => lane.kind === "object";
const TAB_LABELS: Record<TimelineTab, string> = {
  overview: "总览",
  annotations: "标注",
  tracks: "轨迹",
};
const TRACK_DENSITY_BINS = 120;

const ROW_HEIGHT = 24;
const OBJECT_OVERSCAN = 8;

interface Row {
  key: string;
  label: ReactNode;
  graphics: ReactNode;
  snap?: readonly number[];
}

interface PlaybackTimelineProps {
  model: PlaybackDockModel;
  timelineWindow: TimelineWindow;
  onTimelineWindowChange(window: TimelineWindow): void;
  tabs: TimelineTabs;
  onTabsChange(tabs: TimelineTabs): void;
}

export function PlaybackTimeline({
  model,
  timelineWindow: win,
  onTimelineWindowChange,
  tabs,
  onTabsChange,
}: PlaybackTimelineProps) {
  const maxFrame = model.axis.frameCount - 1;
  const minSpan = Math.min(MIN_VISIBLE_SPAN, maxFrame);
  const span = win.to - win.from;
  const [objectFilter, setObjectFilter] = useState<"all" | "window">("all");
  const scrollRef = useRef<HTMLDivElement>(null);
  const tracksRef = useRef<HTMLDivElement>(null);
  const trackWidth = useElementWidth(tracksRef, tabs.active);
  const x = (frame: number) => (span > 0 ? ((frame - win.from) / span) * trackWidth : 0);
  const cell = span > 0 ? trackWidth / span : trackWidth;
  const playheadRef = useElementStyle<HTMLSpanElement>(
    useMemo(() => {
      const rawX = span > 0 ? ((model.frame - win.from) / span) * trackWidth : 0;
      const clampedX = Math.min(Math.max(0, rawX), Math.max(0, trackWidth - 1));
      return { "--playhead-x": `${clampedX}px` } as CSSProperties;
    }, [model.frame, win.from, span, trackWidth]),
  );

  const lanes = [...model.lanes].sort((a, b) => LANE_ORDER[a.kind] - LANE_ORDER[b.kind]);
  const fixedLanes = lanes.filter(
    (lane): lane is FixedLane => lane.kind !== "object" && lane.kind !== "class",
  );
  const classLanes = lanes.filter((lane): lane is ClassLane => lane.kind === "class");
  const allObjects = lanes.filter(isObjectLane);
  const objects =
    objectFilter === "all"
      ? allObjects
      : allObjects.filter((lane) =>
          lane.segments.some((segment) => segment.to >= win.from && segment.from <= win.to),
        );
  const statusLane = fixedLanes.find((lane) => lane.kind === "status");
  const densityLane = fixedLanes.find((lane) => lane.kind === "density");
  const anchorRatio = span > 0 ? Math.min(Math.max((model.frame - win.from) / span, 0), 1) : 0.5;
  const zoomedIn = span <= minSpan;
  const fullWindow = win.from <= 0 && win.to >= maxFrame;

  useEffect(() => {
    const scroll = scrollRef.current;
    const tracks = tracksRef.current;
    if (!scroll || !tracks) return;
    const onWheel = (event: WheelEvent) => {
      const rect = tracks.getBoundingClientRect();
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        const anchor = Math.min(Math.max((event.clientX - rect.left) / rect.width, 0), 1);
        onTimelineWindowChange(
          zoomWindow(win, maxFrame, anchor, Math.exp(event.deltaY * ZOOM_WHEEL_K), minSpan),
        );
      } else if (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
        event.preventDefault();
        const delta = event.shiftKey ? event.deltaY : event.deltaX;
        onTimelineWindowChange(panWindow(win, maxFrame, (delta / rect.width) * span, minSpan));
      }
    };
    scroll.addEventListener("wheel", onWheel, { passive: false });
    return () => scroll.removeEventListener("wheel", onWheel);
  }, [win, maxFrame, minSpan, span, onTimelineWindowChange, tabs.active]);

  const frameAt = (event: PointerEvent<HTMLElement>, snapTargets: readonly number[]) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const raw = win.from + ((event.clientX - rect.left) / rect.width) * span;
    const snapped = snapTargets.find((target) => Math.abs(x(target) - x(raw)) <= SNAP_PX);
    return asFrame(Math.min(Math.max(Math.round(snapped ?? raw), 0), maxFrame));
  };
  const laneRowProps = (snapTargets: readonly number[], onSelect?: () => void) => ({
    onPointerDown: (event: PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      model.commands.seek(frameAt(event, snapTargets));
      onSelect?.();
    },
    onPointerMove: (event: PointerEvent<HTMLDivElement>) => {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        model.commands.seek(frameAt(event, []));
      }
    },
  });
  const geometry = { x, cell, win, maxFrame, width: trackWidth };
  const openTab = (tab: TimelineDetailTab) => onTabsChange(openTimelineTab(tabs, tab));

  const annotationRow = (label: ReactNode): Row[] => [
    {
      key: "density",
      label,
      graphics: (
        <DensityBars
          bins={densityLane?.bins ?? []}
          unit="个标注"
          geometry={geometry}
          secondaryLabel={densityLane?.secondaryLabel}
        />
      ),
    },
  ];
  const trackRow = (label: ReactNode): Row[] => [
    {
      key: "track-density",
      label,
      graphics: (
        <DensityBars
          bins={
            allObjects.length > 0
              ? trackDensityBins(allObjects, model.axis.frameCount, densityLane)
              : []
          }
          unit="条轨迹"
          geometry={geometry}
        />
      ),
    },
  ];
  const laneRow = (lane: FixedLane): Row => ({
    key: laneKey(lane),
    label: laneLabel(lane),
    graphics: <LaneGraphics lane={lane} geometry={geometry} />,
    snap: snapTargets(lane),
  });
  const classMax = Math.max(1, ...classLanes.flatMap((lane) => lane.bins.map((bin) => bin.count)));

  let rows: Row[];
  switch (tabs.active) {
    case "overview":
      rows = [
        ...(statusLane ? [laneRow(statusLane)] : []),
        ...annotationRow(
          <OpenTabLabel onOpen={() => openTab("annotations")}>
            <span className="inline-flex min-w-0 items-center gap-1">
              <span className="truncate">标注密度</span>
              {densityLane?.secondaryLabel && (
                <span
                  aria-hidden="true"
                  title={`含 ${densityLane.secondaryLabel} 2D 密度`}
                  className="size-1.5 shrink-0 rounded-full bg-status-info"
                />
              )}
            </span>
          </OpenTabLabel>,
        ),
        ...trackRow(<OpenTabLabel onOpen={() => openTab("tracks")}>轨迹密度</OpenTabLabel>),
        ...fixedLanes
          .filter((lane) => lane.kind === "range" || lane.kind === "markers")
          .map(laneRow),
      ];
      break;
    case "annotations":
      rows = [
        ...annotationRow("全部类别"),
        ...(classLanes.length > 0
          ? classLanes.map((lane) => ({
              key: `class:${lane.classId}`,
              label: <ClassLabel lane={lane} />,
              graphics: (
                <DensityBars
                  bins={lane.bins}
                  unit={`个${lane.label}标注`}
                  geometry={geometry}
                  max={classMax}
                  color={lane.color}
                />
              ),
            }))
          : [{ key: "class:empty", label: "暂无类别", graphics: null }]),
      ];
      break;
    case "tracks":
      rows = trackRow("轨迹密度");
      break;
  }
  const showObjects = tabs.active === "tracks";
  const objectVirtualizer = useVirtualizer({
    count: showObjects ? objects.length : 0,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: OBJECT_OVERSCAN,
  });
  const virtualObjectItems = objectVirtualizer.getVirtualItems();
  const visibleObjects =
    virtualObjectItems.length > 0
      ? virtualObjectItems.map((item) => objects[item.index])
      : objects.slice(0, 40);
  const topSpacerHeight = virtualObjectItems[0]?.start ?? 0;
  const bottomSpacerHeight =
    virtualObjectItems.length > 0
      ? Math.max(
          0,
          objectVirtualizer.getTotalSize() - virtualObjectItems[virtualObjectItems.length - 1].end,
        )
      : 0;
  const objectSpacerStyle = useMemo(
    () =>
      ({
        "--obj-pad-top": `${topSpacerHeight}px`,
        "--obj-pad-bottom": `${bottomSpacerHeight}px`,
      }) as CSSProperties,
    [bottomSpacerHeight, topSpacerHeight],
  );
  const labelSpacerRef = useElementStyle<HTMLDivElement>(objectSpacerStyle);
  const trackSpacerRef = useElementStyle<HTMLDivElement>(objectSpacerStyle);

  return (
    <Tabs
      value={tabs.active}
      onValueChange={(next: TimelineTab) => onTabsChange({ ...tabs, active: next })}
      className="min-h-0 flex-1 gap-0"
    >
      <div className={styles.tabStrip}>
        <TabsList aria-label="时间轴视图" className={cn(styles.tabList, "border-0")}>
          {(["overview", ...tabs.open] as const).map((tab) => (
            <TabsTrigger
              key={tab}
              value={tab}
              data-tab={tab}
              aria-keyshortcuts={tab === "overview" ? undefined : "Delete"}
              onKeyDown={(event) => {
                if (tab === "overview" || (event.key !== "Delete" && event.key !== "Backspace")) {
                  return;
                }
                event.preventDefault();
                const next = closeTimelineTab(tabs, tab);
                const list = event.currentTarget.closest('[role="tablist"]');
                onTabsChange(next);
                requestAnimationFrame(() =>
                  list?.querySelector<HTMLElement>(`[data-tab="${next.active}"]`)?.focus(),
                );
              }}
              className={styles.tab}
            >
              <span className="truncate">{TAB_LABELS[tab]}</span>
              {tab !== "overview" && (
                <span
                  aria-hidden="true"
                  title={`关闭${TAB_LABELS[tab]}`}
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    onTabsChange(closeTimelineTab(tabs, tab));
                  }}
                  className={styles.tabClose}
                >
                  <X className="size-3" />
                </span>
              )}
            </TabsTrigger>
          ))}
        </TabsList>
      </div>
      <div className="flex h-(--sc-ctrl-h-sm) shrink-0 items-center gap-3 overflow-x-auto whitespace-nowrap px-(--sc-pad-box-x) [scrollbar-width:none]">
        <div role="group" aria-label="缩放" className="flex items-center gap-0.5">
          <HeaderIconButton
            label="缩小"
            testId="playback-dock-zoom-out"
            blocked={fullWindow}
            onClick={() =>
              onTimelineWindowChange(zoomWindow(win, maxFrame, anchorRatio, 2, minSpan))
            }
          >
            <ZoomOut aria-hidden="true" />
          </HeaderIconButton>
          <HeaderIconButton
            label="放大"
            testId="playback-dock-zoom-in"
            blocked={zoomedIn}
            onClick={() =>
              onTimelineWindowChange(zoomWindow(win, maxFrame, anchorRatio, 0.5, minSpan))
            }
          >
            <ZoomIn aria-hidden="true" />
          </HeaderIconButton>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="playback-dock-zoom-reset"
            aria-disabled={fullWindow || undefined}
            className="aria-disabled:opacity-50"
            onClick={() => !fullWindow && onTimelineWindowChange({ from: 0, to: maxFrame })}
          >
            适应
          </Button>
          <span className="ml-1 text-xs text-muted-foreground font-sans tabular-nums">
            帧 {Math.round(win.from)}–{Math.round(win.to)}
          </span>
        </div>
        {model.commands.setLoop && <LoopControls model={model} setLoop={model.commands.setLoop} />}
        {showObjects && (
          <SegmentedControl
            aria-label="对象范围"
            value={objectFilter}
            onValueChange={(next) => setObjectFilter(next as "all" | "window")}
            className="ml-auto"
          >
            <SegmentedControlItem value="all">全部 {allObjects.length}</SegmentedControlItem>
            <SegmentedControlItem value="window">当前窗口</SegmentedControlItem>
          </SegmentedControl>
        )}
      </div>
      {tabs.active === "overview" && statusLane && (
        <ul
          aria-label="任务状态图例"
          className="flex h-(--sc-ctrl-h-sm) shrink-0 items-center gap-3 overflow-x-auto whitespace-nowrap px-(--sc-pad-box-x) text-xs text-muted-foreground [scrollbar-width:none]"
        >
          {(
            [
              "completed",
              "review",
              "rejected",
              "in_progress",
              "pending",
              "missing",
              "unavailable",
            ] as const
          ).map((key) => (
            <li key={key} className="flex items-center gap-1">
              <svg aria-hidden="true" viewBox="0 0 12 12" className="size-3">
                <text
                  x={6}
                  y={10}
                  textAnchor="middle"
                  className={cn("text-xs", STATUS_STYLE[key].ink)}
                >
                  {STATUS_STYLE[key].glyph}
                </text>
              </svg>
              {STATUS_STYLE[key].label}
            </li>
          ))}
        </ul>
      )}
      <TabsContent value={tabs.active} className="flex min-h-0 flex-col">
        <div
          ref={scrollRef}
          className="relative min-h-0 flex-1 overflow-x-hidden overflow-y-auto border-t border-border"
        >
          <div className="sticky top-0 z-base flex h-(--sc-ctrl-h-sm) border-b border-border bg-card">
            <span className="flex w-28 shrink-0 items-center px-(--sc-pad-box-x) text-xs text-muted-foreground">
              帧
            </span>
            <div className="relative min-w-0 flex-1" {...laneRowProps([])}>
              <Ruler geometry={geometry} frame={model.frame} loop={model.loop} />
            </div>
          </div>
          <div className="flex">
            <div className="w-28 shrink-0">
              {rows.map((row) =>
                typeof row.label === "string" ? (
                  <LaneLabel key={row.key}>{row.label}</LaneLabel>
                ) : (
                  <div key={row.key}>{row.label}</div>
                ),
              )}
              {showObjects && (
                <div ref={labelSpacerRef} className="pt-(--obj-pad-top) pb-(--obj-pad-bottom)">
                  <ObjectLabels
                    objects={visibleObjects}
                    emptyText={allObjects.length === 0 ? "暂无轨迹" : "当前窗口内没有对象"}
                    onSelect={model.commands.selectObject}
                  />
                </div>
              )}
            </div>
            <div ref={tracksRef} className="relative min-w-0 flex-1 cursor-pointer overflow-hidden">
              {trackWidth > 0 && (
                <>
                  {rows.map((row) => (
                    <LaneTrack
                      key={row.key}
                      testId={`playback-dock-lane-${row.key}`}
                      {...laneRowProps(row.snap ?? [])}
                    >
                      {row.graphics}
                    </LaneTrack>
                  ))}
                  {showObjects && objects.length === 0 && <LaneTrack />}
                  {showObjects && objects.length > 0 && (
                    <div ref={trackSpacerRef} className="pt-(--obj-pad-top) pb-(--obj-pad-bottom)">
                      {visibleObjects.map((lane) => (
                        <LaneTrack
                          key={laneKey(lane)}
                          selected={lane.selected}
                          {...laneRowProps(snapTargets(lane), () =>
                            model.commands.selectObject?.(lane.trackId),
                          )}
                        >
                          <LaneGraphics lane={lane} geometry={geometry} />
                        </LaneTrack>
                      ))}
                    </div>
                  )}
                </>
              )}
              {model.frame >= win.from && model.frame <= win.to && (
                <span
                  ref={playheadRef}
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-y-0 left-(--playhead-x) w-px bg-primary"
                />
              )}
            </div>
          </div>
        </div>
      </TabsContent>
    </Tabs>
  );
}

function useElementWidth(ref: RefObject<HTMLElement | null>, remountKey: unknown) {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const update = (next: number) => {
      const rounded = Math.floor(next);
      setWidth((current) => (current === rounded ? current : rounded));
    };
    update(element.clientWidth);
    const observer = new ResizeObserver(([entry]) => {
      if (entry) update(entry.contentRect.width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, remountKey]);
  return width;
}

function trackDensityBins(
  tracks: readonly ObjectLane[],
  frameCount: number,
  densityLane: Extract<TimelineLane, { kind: "density" }> | undefined,
): DensityBin[] {
  const first = densityLane?.bins[0]?.range;
  const binSize = first ? first.to - first.from + 1 : Math.ceil(frameCount / TRACK_DENSITY_BINS);
  return Array.from({ length: Math.ceil(frameCount / binSize) }, (_, index) => {
    const from = index * binSize;
    const to = Math.min(frameCount - 1, from + binSize - 1);
    return {
      range: { from: asFrame(from), to: asFrame(to) },
      count: tracks.filter((track) =>
        track.segments.some((segment) => segment.to >= from && segment.from <= to),
      ).length,
    };
  });
}

function laneKey(lane: TimelineLane): string {
  switch (lane.kind) {
    case "object":
      return `object:${lane.trackId}`;
    case "class":
      return `class:${lane.classId}`;
    case "range":
    case "markers":
      return `${lane.kind}:${lane.purpose}`;
    default:
      return lane.kind;
  }
}

function laneLabel(lane: FixedLane): string {
  switch (lane.kind) {
    case "status":
      return "任务状态";
    case "density":
      return "标注密度";
    case "range":
      return RANGE_LABELS[lane.purpose];
    case "markers":
      return MARKER_LABELS[lane.purpose];
  }
}

function snapTargets(lane: TimelineLane): readonly number[] {
  if (lane.kind === "markers") return lane.markers.map((marker) => marker.frame);
  if (lane.kind === "object") return lane.keyframes;
  return [];
}

function OpenTabLabel({ onOpen, children }: { onOpen(): void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex h-6 w-full items-center justify-between gap-1 border-b border-border/60 px-(--sc-pad-box-x) text-left text-xs text-foreground hover:bg-muted/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
    >
      <span className="truncate">{children}</span>
      <ChevronRight aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
    </button>
  );
}

function ClassLabel({ lane }: { lane: ClassLane }) {
  const total = lane.bins.reduce((sum, bin) => sum + bin.count, 0);
  return (
    <div className="flex h-6 items-center gap-1.5 border-b border-border/60 px-(--sc-pad-box-x) text-xs">
      <svg aria-hidden="true" viewBox="0 0 8 8" className="size-2 shrink-0">
        <circle cx="4" cy="4" r="4" fill={lane.color} />
      </svg>
      <span className="truncate text-foreground">{lane.label}</span>
      <span className="ml-auto text-muted-foreground font-sans tabular-nums">{total}</span>
    </div>
  );
}

function HeaderIconButton({
  label,
  testId,
  blocked,
  onClick,
  children,
}: {
  label: string;
  testId?: string;
  blocked: boolean;
  onClick(): void;
  children: ReactNode;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-label={label}
      title={label}
      data-testid={testId}
      aria-disabled={blocked || undefined}
      className="aria-disabled:opacity-50"
      onClick={() => !blocked && onClick()}
    >
      {children}
    </Button>
  );
}

function LoopControls({
  model,
  setLoop,
}: {
  model: PlaybackDockModel;
  setLoop: NonNullable<PlaybackDockModel["commands"]["setLoop"]>;
}) {
  const { frame, loop } = model;
  const maxFrame = model.axis.frameCount - 1;
  return (
    <div role="group" aria-label="循环" className="flex items-center gap-0.5">
      <Repeat aria-hidden="true" className="mr-1 size-3.5 text-muted-foreground" />
      <Button
        type="button"
        variant="ghost"
        size="xs"
        onClick={() => setLoop({ from: frame, to: asFrame(Math.max(frame, loop?.to ?? maxFrame)) })}
      >
        设为起点
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        onClick={() => setLoop({ from: asFrame(Math.min(frame, loop?.from ?? 0)), to: frame })}
      >
        设为终点
      </Button>
      {loop && (
        <>
          <span className="ml-1 text-xs text-muted-foreground font-sans tabular-nums">
            循环 {loop.from}–{loop.to}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="清除循环"
            title="清除循环"
            aria-keyshortcuts="Alt+L"
            onClick={() => setLoop(null)}
          >
            <X aria-hidden="true" />
          </Button>
        </>
      )}
    </div>
  );
}

function LaneLabel({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-6 items-center truncate border-b border-border/60 px-(--sc-pad-box-x) text-xs text-muted-foreground">
      {children}
    </div>
  );
}

function LaneTrack({
  selected = false,
  testId,
  children,
  ...handlers
}: {
  selected?: boolean;
  testId?: string;
  children?: ReactNode;
  onPointerDown?(event: PointerEvent<HTMLDivElement>): void;
  onPointerMove?(event: PointerEvent<HTMLDivElement>): void;
}) {
  return (
    <div
      data-testid={testId}
      className={cn("relative h-6 border-b border-border/60", selected && "bg-accent")}
      {...handlers}
    >
      {children}
    </div>
  );
}

function ObjectLabels({
  objects,
  emptyText,
  onSelect,
}: {
  objects: readonly ObjectLane[];
  emptyText: string;
  onSelect?(trackId: string): void;
}) {
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const tabStopId =
    objects.find((lane) => lane.trackId === focusedId)?.trackId ??
    objects.find((lane) => lane.selected)?.trackId ??
    objects[0]?.trackId;
  if (objects.length === 0) return <LaneLabel>{emptyText}</LaneLabel>;

  return (
    <div
      role="toolbar"
      aria-label="对象"
      aria-orientation="vertical"
      onKeyDown={(event) => {
        const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        const next =
          event.key === "ArrowDown"
            ? index + 1
            : event.key === "ArrowUp"
              ? index - 1
              : event.key === "Home"
                ? 0
                : event.key === "End"
                  ? buttons.length - 1
                  : null;
        if (next === null || index < 0) return;
        event.preventDefault();
        buttons[Math.min(Math.max(next, 0), buttons.length - 1)]?.focus();
      }}
    >
      {objects.map((lane) => (
        <button
          key={lane.trackId}
          type="button"
          tabIndex={lane.trackId === tabStopId ? 0 : -1}
          aria-pressed={lane.selected}
          onFocus={() => setFocusedId(lane.trackId)}
          onClick={() => onSelect?.(lane.trackId)}
          className={cn(
            "flex h-6 w-full items-center gap-1.5 border-b border-border/60 px-(--sc-pad-box-x) text-left text-xs text-foreground hover:bg-muted/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
            lane.selected && "bg-accent",
          )}
        >
          <svg aria-hidden="true" viewBox="0 0 8 8" className="size-2 shrink-0">
            <circle cx="4" cy="4" r="4" fill={lane.color} />
          </svg>
          <span className="truncate">{lane.label}</span>
        </button>
      ))}
    </div>
  );
}

interface LaneGeometry {
  x(frame: number): number;
  cell: number;
  win: TimelineWindow;
  maxFrame: number;
  width: number;
}

function visible(geometry: LaneGeometry, from: number, to: number) {
  return to >= geometry.win.from - 1 && from <= geometry.win.to + 1;
}

function LaneGraphics({ lane, geometry }: { lane: TimelineLane; geometry: LaneGeometry }) {
  const { x, cell } = geometry;
  const half = cell / 2;
  switch (lane.kind) {
    case "status":
      return (
        <LaneSvg>
          {statusRuns(lane.frames, geometry).map((run) => {
            const x0 = x(run.from) - half;
            const w = x(run.to) + half - x0;
            const style = run.key === null ? null : STATUS_STYLE[run.key];
            return (
              <g key={run.from}>
                <title>{`帧 ${run.from}–${run.to} · ${style?.label ?? "摘要加载中"}`}</title>
                {style ? (
                  <rect
                    x={x0 + 0.5}
                    y={5}
                    width={Math.max(w - 1, 1)}
                    height={14}
                    rx={2}
                    className={cn(style.fill, run.key === "missing" && "stroke-muted-foreground")}
                    strokeDasharray={run.key === "missing" ? "3 2" : undefined}
                  />
                ) : (
                  <line
                    x1={x0}
                    x2={x0 + w}
                    y1={12}
                    y2={12}
                    className="stroke-muted-foreground/40"
                    strokeDasharray="1 3"
                  />
                )}
                {style && w >= 12 && (
                  <text
                    x={x0 + w / 2}
                    y={16}
                    textAnchor="middle"
                    className={cn("text-xs", style.ink)}
                  >
                    {style.glyph}
                  </text>
                )}
              </g>
            );
          })}
        </LaneSvg>
      );
    case "density":
      return (
        <DensityBars
          bins={lane.bins}
          unit="个标注"
          geometry={geometry}
          secondaryLabel={lane.secondaryLabel}
        />
      );
    case "class":
      return (
        <DensityBars
          bins={lane.bins}
          unit={`个${lane.label}标注`}
          geometry={geometry}
          color={lane.color}
        />
      );
    case "object":
      return (
        <LaneSvg>
          {lane.segments
            .filter((segment) => visible(geometry, segment.from, segment.to))
            .map((segment) => (
              <g key={segment.from}>
                <title>{`${lane.label} · 帧 ${segment.from}–${segment.to}`}</title>
                <rect
                  x={x(segment.from)}
                  y={9}
                  width={Math.max(x(segment.to) - x(segment.from), 1)}
                  height={6}
                  rx={3}
                  fill={lane.color}
                  fillOpacity={0.55}
                />
                <circle cx={x(segment.from)} cy={12} r={3.5} fill={lane.color} />
                <circle cx={x(segment.to)} cy={12} r={3.5} fill={lane.color} />
              </g>
            ))}
          {lane.keyframes
            .filter((keyframe) => visible(geometry, keyframe, keyframe))
            .map((keyframe) => (
              <path
                key={keyframe}
                data-testid="playback-dock-track-keyframe"
                d={`M${x(keyframe)} 7L${x(keyframe) + 5} 12L${x(keyframe)} 17L${x(keyframe) - 5} 12Z`}
                fill={lane.color}
                className="stroke-card"
                strokeWidth={1.5}
              >
                <title>{`关键帧 ${keyframe}`}</title>
              </path>
            ))}
        </LaneSvg>
      );
    case "range":
      return (
        <LaneSvg>
          {lane.ranges
            .filter((item) => visible(geometry, item.range.from, item.range.to))
            .map((item) => {
              const x0 = x(item.range.from) - half;
              const w = Math.max(x(item.range.to) + half - x0, 2);
              return (
                <g key={item.range.from}>
                  <title>{`${item.label} · 帧 ${item.range.from}–${item.range.to}`}</title>
                  <rect
                    x={x0}
                    y={4}
                    width={w}
                    height={16}
                    rx={2}
                    fill={item.color}
                    fillOpacity={0.28}
                    stroke={item.color}
                  />
                  {w >= item.label.length * 13 + 12 && (
                    <text x={x0 + 6} y={16} className="fill-foreground text-xs">
                      {item.label}
                    </text>
                  )}
                </g>
              );
            })}
        </LaneSvg>
      );
    case "markers":
      return (
        <LaneSvg>
          {lane.markers
            .filter((marker) => visible(geometry, marker.frame, marker.frame))
            .map((marker) => {
              const MarkerIcon = markerIcon(lane.purpose, marker.tone);
              return (
                <g
                  key={`${marker.frame}-${marker.label}`}
                  data-testid={
                    lane.purpose === "quality" ? `playback-dock-quality-${marker.frame}` : undefined
                  }
                  className={TONE_INK[marker.tone]}
                >
                  <title>{`帧 ${marker.frame} · ${marker.label}`}</title>
                  <rect
                    x={x(marker.frame) - 7}
                    y={5}
                    width={14}
                    height={14}
                    className="fill-card"
                  />
                  <MarkerIcon x={x(marker.frame) - 6} y={6} width={12} height={12} />
                </g>
              );
            })}
        </LaneSvg>
      );
  }
}

function DensityBars({
  bins,
  unit,
  geometry,
  max = Math.max(1, ...bins.map((bin) => bin.count)),
  color,
  secondaryLabel,
}: {
  bins: readonly DensityBin[];
  unit: string;
  geometry: LaneGeometry;
  max?: number;
  color?: string;
  secondaryLabel?: string;
}) {
  const { x, cell } = geometry;
  const half = cell / 2;
  const secondaryMax = secondaryLabel
    ? Math.max(1, ...bins.map((bin) => bin.secondaryCount ?? 0))
    : 1;
  return (
    <LaneSvg>
      {bins
        .filter(
          (bin) =>
            (bin.count > 0 || (bin.secondaryCount ?? 0) > 0) &&
            visible(geometry, bin.range.from, bin.range.to),
        )
        .map((bin) => {
          const x0 = x(bin.range.from) - half;
          const totalWidth = Math.max(x(bin.range.to) + half - x0 - 1, 1);
          const secondaryCount = bin.secondaryCount ?? 0;
          const hasPrimary = bin.count > 0;
          const hasSecondary = Boolean(secondaryLabel) && secondaryCount > 0;
          const h = hasPrimary ? Math.max(1, (bin.count / max) * 18) : 0;
          const secondaryH = hasSecondary ? Math.max(2, (secondaryCount / secondaryMax) * 15) : 0;
          const frameLabel =
            bin.range.from === bin.range.to
              ? `帧 ${bin.range.from}`
              : `帧 ${bin.range.from}–${bin.range.to}`;
          const titleText = secondaryLabel
            ? `${frameLabel} · 3D: ${bin.count} · ${secondaryLabel}: ${secondaryCount}`
            : `帧 ${bin.range.from}–${bin.range.to} · ${bin.count} ${unit}`;

          if (!secondaryLabel) {
            return (
              <rect
                key={bin.range.from}
                x={x0 + 0.5}
                y={21 - h}
                width={totalWidth}
                height={h}
                fill={color}
                fillOpacity={color ? 0.7 : undefined}
                className={color ? undefined : "fill-muted-foreground/45"}
              >
                <title>{titleText}</title>
              </rect>
            );
          }

          const splitBars = hasPrimary && hasSecondary && totalWidth >= 4;
          const primaryWidth = splitBars ? Math.max(1, totalWidth * 0.52) : totalWidth;
          const secondaryX = splitBars ? x0 + 0.5 + primaryWidth : x0 + 0.5;
          const secondaryWidth = splitBars ? Math.max(1.5, totalWidth - primaryWidth) : totalWidth;

          return (
            <g
              key={bin.range.from}
              data-testid="playback-dock-density-bin"
              data-frame={bin.range.from}
            >
              <title>{titleText}</title>
              {hasPrimary && (
                <rect
                  x={x0 + 0.5}
                  y={21 - h}
                  width={primaryWidth}
                  height={h}
                  fill={color}
                  fillOpacity={color ? 0.7 : undefined}
                  className={color ? undefined : "fill-muted-foreground/45"}
                />
              )}
              {hasSecondary && (
                <rect
                  data-testid="playback-dock-camera-density"
                  data-frame={bin.range.from}
                  x={secondaryX}
                  y={splitBars || !hasPrimary ? 21 - secondaryH : 18}
                  width={secondaryWidth}
                  height={splitBars || !hasPrimary ? secondaryH : 3}
                  rx={0.5}
                  className="fill-status-info"
                />
              )}
            </g>
          );
        })}
    </LaneSvg>
  );
}

function LaneSvg({ children }: { children: ReactNode }) {
  return (
    <svg aria-hidden="true" className="absolute inset-0 size-full">
      {children}
    </svg>
  );
}

function markerIcon(
  purpose: Extract<TimelineLane, { kind: "markers" }>["purpose"],
  tone: MarkerTone,
): ComponentType<LucideProps> {
  if (purpose === "bookmark") return Bookmark;
  if (purpose === "issue") return tone === "neutral" ? CircleCheck : CircleAlert;
  if (tone === "danger") return OctagonX;
  if (tone === "caution") return TriangleAlert;
  return Info;
}

function statusRuns(
  frames: ReadonlyMap<FrameIndex, SceneFrameStatus>,
  { win, maxFrame }: LaneGeometry,
) {
  const runs: { from: number; to: number; key: StatusKey | null }[] = [];
  const first = Math.max(0, Math.floor(win.from));
  const last = Math.min(maxFrame, Math.ceil(win.to));
  for (let frame = first; frame <= last; frame += 1) {
    const status = frames.get(asFrame(frame));
    const key = !status ? null : status.kind === "task" ? status.status : status.kind;
    const previous = runs[runs.length - 1];
    if (previous && previous.key === key && previous.to === frame - 1) previous.to = frame;
    else runs.push({ from: frame, to: frame, key });
  }
  return runs;
}

function Ruler({
  geometry,
  frame,
  loop,
}: {
  geometry: LaneGeometry;
  frame: number;
  loop: PlaybackDockModel["loop"];
}) {
  const { x, win, width } = geometry;
  const step = niceFrameStep(win.to - win.from);
  const ticks: number[] = [];
  for (let tick = Math.ceil(win.from / step) * step; tick <= win.to; tick += step) ticks.push(tick);
  const labels = new Set(spacedRulerLabels(ticks, win, width, RULER_LABEL_PX));
  const minorStep = step % 5 === 0 && (step / 5) * geometry.cell >= 6 ? step / 5 : null;
  const minorTicks: number[] = [];
  if (minorStep) {
    for (
      let tick = Math.ceil(win.from / minorStep) * minorStep;
      tick <= win.to;
      tick += minorStep
    ) {
      if (tick % step !== 0) minorTicks.push(tick);
    }
  }
  if (width <= 0) return null;

  return (
    <svg aria-hidden="true" className="absolute inset-0 size-full">
      {loop && visible(geometry, loop.from, loop.to) && (
        <rect
          x={x(loop.from)}
          y={0}
          width={Math.max(x(loop.to) - x(loop.from), 1)}
          height="100%"
          className="fill-status-info/15 stroke-status-info"
        />
      )}
      {minorTicks.map((tick) => (
        <line key={tick} x1={x(tick)} x2={x(tick)} y1="80%" y2="100%" className="stroke-border" />
      ))}
      {ticks.map((tick) => (
        <g key={tick}>
          <line
            x1={x(tick)}
            x2={x(tick)}
            y1="60%"
            y2="100%"
            className="stroke-muted-foreground/60"
          />
          {labels.has(tick) && (
            <text
              x={x(tick) + 3}
              y="48%"
              className="fill-muted-foreground text-2xs font-sans tabular-nums"
            >
              {tick}
            </text>
          )}
        </g>
      ))}
      {frame >= win.from && frame <= win.to && (
        <path
          d={`M${x(frame) - 5} 16L${x(frame) + 5} 16L${x(frame)} 24Z`}
          className="fill-primary"
        />
      )}
    </svg>
  );
}
