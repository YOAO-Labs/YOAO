import { memo, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { Tooltip } from "@/components/ui/Tooltip";
import { useInspectorDockHost, useInspectorListQuery } from "../shell/inspectorDockHost";
import { WorkbenchPanelVisibleContext } from "../layout/workbenchPanelRegistry";
import { INSPECTOR_CHEVRON_CLASS, InspectorCollapsible } from "../shell/AIInspectorPanel";
import { QueueRow, QueueText } from "../components/QueueRow";
import type { DiffMode } from "../modes/types";
import { displayClassName, getTrackColor } from "./colors";
import {
  deriveTrackNumber,
  resolveTrackAtFrame,
  sortedKeyframes,
  trackKeyframeAt,
} from "./videoStageGeometry";
import { isFrameOutside } from "./videoTrackOutside";
import { VideoTrackColorPicker } from "./VideoTrackColorPicker";
import { VideoTrackComposeDialog, type VideoTrackGapMode } from "./VideoTrackComposeDialog";
import type { VideoFrameEntry, VideoTrackAnnotation } from "./videoStageTypes";
import { visibleInReviewMode } from "./videoFrameViews";
import type { VideoTrackKeyframe } from "@/types";
import type { VideoSelectionCommand } from "../state/videoSelectionCommand";
import {
  firstVisibleTrackFrame,
  frameRange,
  sourceChipText,
  statusChipText,
} from "./videoTrackFormat";

export type TrackFilter = "all" | "current";

interface VideoTrackPanelProps {
  videoTracks: VideoTrackAnnotation[];
  selectedId: string | null;
  selectedTrackIds: Set<string>;
  selectedTrack: VideoTrackAnnotation | null;
  frameIndex: number;
  trackFilter?: TrackFilter;
  readOnly: boolean;
  selectedBboxCount?: number;
  classes?: string[];
  hiddenTrackIds: Set<string>;
  lockedTrackIds: Set<string>;
  onSelect: (id: string, opts?: { toggle?: boolean }) => void;
  onSelectVideoObject?: VideoSelectionCommand;
  onToggleHiddenTrack: (trackId: string) => void;
  onToggleLockedTrack: (trackId: string) => void;
  onSeekFrame?: (frameIndex: number) => void;
  onStartNewTrack?: () => void;
  onChangeUserBoxClass?: (id: string, anchor?: { left: number; top: number }) => void;
  onDeleteTrack?: (annotation: VideoTrackAnnotation) => void;
  onBatchRenameTracks?: (className: string) => void;
  onBatchDeleteTracks?: () => void;
  onBatchTrackTracks?: () => void;
  onAggregateSelectedBboxes?: () => void;
  onMergeSelectedTracks?: () => void;
  canMergeSelectedTracks?: boolean;
  mergeDisabledReason?: string | null;
  onJoinSelectedTracks?: (gapMode: VideoTrackGapMode) => void;
  canJoinSelectedTracks?: boolean;
  joinDisabledReason?: string | null;
  allSelectedTracksHidden?: boolean;
  allSelectedTracksLocked?: boolean;
  onToggleSelectedTracksHidden?: () => void;
  onToggleSelectedTracksLocked?: () => void;
  reviewDisplayMode?: DiffMode;
  trackColorOverrides?: Record<string, string>;
  onSetTrackColor?: (trackId: string, colorToken: string | null) => void;
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
}

function cn(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(" ");
}

function sourceChipClass(source: VideoFrameEntry["source"] | null): string | null {
  if (source === "prediction") return "text-status-info";
  if (source === "interpolated") return "text-status-caution";
  if (source === "manual" || source === "legacy") return "text-status-positive";
  return null;
}

const KeyframeSourceStrip = memo(function KeyframeSourceStrip({
  keyframes,
}: {
  keyframes: readonly VideoTrackKeyframe[];
}) {
  if (keyframes.length === 0 || !keyframes.some((kf) => kf.source === "prediction")) return null;
  const frames = keyframes.map((kf) => kf.frame_index);
  const min = Math.min(...frames);
  const max = Math.max(...frames);
  const span = max - min + 1;
  const BUCKETS = 40;
  const buckets = new Array<number>(BUCKETS).fill(0);
  for (const kf of keyframes) {
    const idx = Math.min(BUCKETS - 1, Math.floor(((kf.frame_index - min) / span) * BUCKETS));
    const weight = kf.source === "prediction" ? 2 : 1;
    if (weight > buckets[idx]) buckets[idx] = weight;
  }
  return (
    <div
      data-testid="track-keyframe-source-strip"
      title="关键帧来源：高亮为 AI 追出，灰色为人工"
      className="absolute inset-x-0 bottom-px flex h-0.5 overflow-hidden rounded-full bg-muted"
    >
      {buckets.map((weight, i) => (
        <div
          key={i}
          className={cn(
            "flex-1",
            weight === 2
              ? "bg-status-info"
              : weight === 1
                ? "bg-muted-foreground"
                : "bg-transparent",
          )}
        />
      ))}
    </div>
  );
});

function TrackRowsView<T>({
  visible,
  tracks,
  children,
  empty,
}: {
  visible: boolean;
  tracks: readonly T[];
  children: (track: T) => ReactNode;
  empty?: ReactNode;
}) {
  return visible ? (
    <div className="grid min-w-0">{tracks.length ? tracks.map(children) : empty}</div>
  ) : null;
}

export const TrackRows = memo(TrackRowsView, (_, next) => !next.visible) as typeof TrackRowsView;

export function VideoTrackPanel({
  videoTracks,
  selectedId,
  selectedTrackIds,
  selectedTrack,
  frameIndex,
  trackFilter = "all",
  readOnly,
  selectedBboxCount = 0,
  classes,
  hiddenTrackIds,
  lockedTrackIds,
  onSelect,
  onSelectVideoObject,
  onToggleHiddenTrack,
  onToggleLockedTrack,
  onSeekFrame,
  onStartNewTrack,
  onChangeUserBoxClass,
  onDeleteTrack,
  onBatchRenameTracks,
  onBatchDeleteTracks,
  onBatchTrackTracks,
  onAggregateSelectedBboxes,
  onMergeSelectedTracks,
  canMergeSelectedTracks = false,
  mergeDisabledReason = null,
  onJoinSelectedTracks,
  canJoinSelectedTracks = false,
  joinDisabledReason = null,
  allSelectedTracksHidden = false,
  allSelectedTracksLocked = false,
  onToggleSelectedTracksHidden,
  onToggleSelectedTracksLocked,
  reviewDisplayMode,
  trackColorOverrides,
  onSetTrackColor,
  collapsed = false,
  onToggleCollapsed,
}: VideoTrackPanelProps) {
  const batchCount = selectedTrackIds.size;
  const batchSelectionDisabled = batchCount <= 1;
  const batchMutationDisabled = readOnly || batchSelectionDisabled;
  const canAggregateBboxes =
    !readOnly && selectedBboxCount > 1 && Boolean(onAggregateSelectedBboxes);
  const showBatchDock = selectedBboxCount > 1 || batchCount > 1;
  const inspectorDockHost = useInspectorDockHost();
  const panelVisible = useContext(WorkbenchPanelVisibleContext);
  const listQuery = useInspectorListQuery();
  const [joinOpen, setJoinOpen] = useState(false);
  const [colorPickerTrackId, setColorPickerTrackId] = useState<string | null>(null);
  const [actionsPinnedId, setActionsPinnedId] = useState<string | null>(null);
  const pinnedActionsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!actionsPinnedId) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (pinnedActionsRef.current && !pinnedActionsRef.current.contains(event.target as Node)) {
        setActionsPinnedId(null);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setActionsPinnedId(null);
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [actionsPinnedId]);
  const canEditColor = !readOnly && Boolean(onSetTrackColor);
  const trackNumbers = useMemo(() => deriveTrackNumber(videoTracks), [videoTracks]);

  const trackClassSignature = useMemo(() => {
    const set = new Set<string>();
    for (const ann of videoTracks) set.add(ann.class_name);
    return Array.from(set).sort().join("\u0000");
  }, [videoTracks]);

  useEffect(() => {
    const register = listQuery.registerExtraClasses;
    if (!register) return;
    register(trackClassSignature ? trackClassSignature.split("\u0000") : []);
    return () => register([]);
  }, [listQuery.registerExtraClasses, trackClassSignature]);

  const matchingTracks = useMemo(() => {
    const q = listQuery.searchQuery.trim().toLowerCase();
    const classSet = listQuery.classFilters.length > 0 ? new Set(listQuery.classFilters) : null;
    const matched = videoTracks.filter((ann) => {
      if (classSet && !classSet.has(ann.class_name)) return false;
      if (q) {
        const clsLabel = displayClassName(ann.class_name).toLowerCase();
        const trackNum = trackNumbers.get(ann.geometry.track_id);
        const hit =
          clsLabel.includes(q) ||
          ann.class_name.toLowerCase().includes(q) ||
          ann.geometry.track_id.toLowerCase().includes(q) ||
          (trackNum != null && `#${trackNum}`.includes(q));
        if (!hit) return false;
      }
      return true;
    });
    if (listQuery.sortMode === "class-asc") {
      return [...matched].sort((a, b) =>
        displayClassName(a.class_name).localeCompare(displayClassName(b.class_name), "zh-CN"),
      );
    }
    if (listQuery.sortMode === "conf-desc") {
      return [...matched].sort((a, b) => (b.confidence ?? -1) - (a.confidence ?? -1));
    }
    if (listQuery.sortMode === "conf-asc") {
      return [...matched].sort((a, b) => (a.confidence ?? 2) - (b.confidence ?? 2));
    }
    return matched;
  }, [
    listQuery.classFilters,
    listQuery.searchQuery,
    listQuery.sortMode,
    trackNumbers,
    videoTracks,
  ]);
  const filteredVideoTracks = useMemo(() => {
    if (!panelVisible || trackFilter === "all") return matchingTracks;
    return matchingTracks.filter((ann) => {
      const source = resolveTrackAtFrame(ann.geometry, frameIndex)?.source;
      return source && visibleInReviewMode(source, reviewDisplayMode);
    });
  }, [panelVisible, trackFilter, matchingTracks, frameIndex, reviewDisplayMode]);
  const hasQueryFilter =
    listQuery.searchQuery.trim().length > 0 || listQuery.classFilters.length > 0;

  const batchDockNode = showBatchDock ? (
    <div
      className={cn(
        "pointer-events-auto grid gap-1.5 rounded-lg border border-strong bg-popover/95 p-2 shadow-lg backdrop-blur-overlay",
        !inspectorDockHost && "sticky bottom-2 z-local-1",
      )}
    >
      {selectedBboxCount > 1 && (
        <Button
          size="sm"
          className="!w-full !justify-center !rounded-lg !py-1 !px-2"
          disabled={!canAggregateBboxes}
          title="把已多选的单帧 video_bbox 聚合为一条 video_track"
          onClick={onAggregateSelectedBboxes}
        >
          <Icon name="link" size={13} />
          聚合 {selectedBboxCount} 个框
        </Button>
      )}
      {batchCount > 1 && trackFilter !== "current" && (
        <div data-testid="video-track-batch-hint" className="text-xs text-muted-foreground">
          已选 {batchCount} 条轨迹 · 切换到「当前帧」可批量操作
        </div>
      )}
      {batchCount > 1 && trackFilter === "current" && (
        <div data-testid="video-track-batch-toolbar" className="grid gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <b className="text-xs font-semibold tabular-nums">已选 {batchCount} 条轨迹</b>
            <select
              aria-label="批量改类"
              value=""
              disabled={batchMutationDisabled || !onBatchRenameTracks || !classes?.length}
              onChange={(e) => {
                if (!e.target.value) return;
                onBatchRenameTracks?.(e.target.value);
                e.target.value = "";
              }}
              className="appearance-none min-w-24 max-w-full border border-border rounded-md bg-background text-foreground text-sm py-1 px-1.5"
            >
              <option value="" disabled hidden>
                改类
              </option>
              {(classes ?? []).map((cls) => (
                <option key={cls} value={cls}>
                  {cls}
                </option>
              ))}
            </select>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-1.5">
            <Button
              variant="ghost"
              size="sm"
              title="批量延展 · 对选中的多条轨迹一次发起，各自回填原轨迹"
              aria-label="批量延展轨迹"
              disabled={batchMutationDisabled || !onBatchTrackTracks}
              onClick={onBatchTrackTracks}
            >
              <Icon name="bot" size={14} />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              title={allSelectedTracksHidden ? "显示" : "隐藏"}
              aria-label={allSelectedTracksHidden ? "显示" : "隐藏"}
              aria-pressed={allSelectedTracksHidden}
              disabled={!onToggleSelectedTracksHidden}
              onClick={onToggleSelectedTracksHidden}
            >
              <Icon name={allSelectedTracksHidden ? "eyeOff" : "eye"} size={14} />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              title={allSelectedTracksLocked ? "解锁" : "锁定"}
              aria-label={allSelectedTracksLocked ? "解锁" : "锁定"}
              aria-pressed={allSelectedTracksLocked}
              disabled={batchSelectionDisabled || !onToggleSelectedTracksLocked}
              onClick={onToggleSelectedTracksLocked}
            >
              <Icon name={allSelectedTracksLocked ? "lock" : "unlock"} size={14} />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              title={
                canMergeSelectedTracks
                  ? "合并两条同类且不重叠的轨迹"
                  : (mergeDisabledReason ?? "只支持合并两条同类轨迹")
              }
              aria-label="合并"
              disabled={batchMutationDisabled || !canMergeSelectedTracks || !onMergeSelectedTracks}
              onClick={onMergeSelectedTracks}
            >
              <Icon name="layers" size={14} />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              title={
                canJoinSelectedTracks
                  ? "跳连两条同类且帧号不重叠的轨迹 (补 gap)"
                  : (joinDisabledReason ?? "只支持跳连两条同类且帧号不重叠的轨迹")
              }
              aria-label="跳连"
              disabled={batchMutationDisabled || !canJoinSelectedTracks || !onJoinSelectedTracks}
              onClick={() => setJoinOpen(true)}
            >
              <Icon name="link" size={14} />
            </Button>
            <Button
              variant="danger"
              size="sm"
              title="批量删除"
              aria-label="批量删除"
              disabled={batchMutationDisabled || !onBatchDeleteTracks}
              onClick={onBatchDeleteTracks}
            >
              <Icon name="trash" size={14} />
            </Button>
          </div>
        </div>
      )}
    </div>
  ) : null;

  return (
    <div className="contents">
      <div
        className={cn(
          "sticky bottom-0 top-[calc(var(--sc-ctrl-h-sm)*2)] z-local-2 flex h-(--sc-ctrl-h-sm) shrink-0 items-center justify-between gap-2 border-y border-border/60 bg-card px-3 text-foreground",
          onToggleCollapsed && "transition-colors duration-150 hover:bg-muted",
        )}
      >
        <button
          type="button"
          onClick={onToggleCollapsed}
          disabled={!onToggleCollapsed}
          aria-expanded={!collapsed}
          title={collapsed ? "展开轨迹" : "折叠轨迹"}
          data-testid="section-header-track"
          className="flex items-center gap-1 min-w-0 appearance-none bg-transparent cursor-pointer text-left disabled:cursor-default"
        >
          {onToggleCollapsed && (
            <Icon
              name="chevRight"
              size={12}
              className={cn(INSPECTOR_CHEVRON_CLASS, !collapsed && "rotate-90")}
            />
          )}
          <span className="text-sm font-semibold">轨迹</span>
        </button>
        <div className="flex items-center gap-1.5">
          <span className="text-xs font-medium tabular-nums text-muted-foreground">
            {trackFilter === "current" || hasQueryFilter
              ? `${filteredVideoTracks.length}/${videoTracks.length}`
              : videoTracks.length}
          </span>
          <Button
            variant="ghost"
            size="sm"
            className="!w-6 !h-6 !p-0 !justify-center !rounded-sm text-muted-foreground hover:text-foreground"
            disabled={readOnly || !onStartNewTrack}
            title="清除当前轨迹选择，下一次画框会新建轨迹"
            aria-label="新建轨迹"
            data-workbench-video-tool-command={onSelectVideoObject ? "" : undefined}
            onClick={onStartNewTrack}
          >
            <Icon name="plus" size={13} />
          </Button>
        </div>
      </div>
      <InspectorCollapsible open={!collapsed} className="pb-2">
        <div className={cn("grid gap-2 py-0.5", selectedTrack && "order-2")}>
          <TrackRows
            visible={panelVisible}
            tracks={filteredVideoTracks}
            empty={
              <div className="px-5 py-1.5 text-xs text-muted-foreground">
                {videoTracks.length === 0
                  ? "暂无轨迹。暂停后画框会创建第一条轨迹。"
                  : hasQueryFilter
                    ? "无匹配轨迹。"
                    : "当前帧暂无轨迹。"}
              </div>
            }
          >
            {(ann) => {
              const track = ann.geometry;
              const color = getTrackColor(track.track_id, ann.class_name, trackColorOverrides);
              const hasColorOverride = Boolean(trackColorOverrides?.[track.track_id]);
              const primarySelected = ann.id === selectedId;
              const selected = selectedTrackIds.has(ann.id) || primarySelected;
              const hidden = hiddenTrackIds.has(track.track_id);
              const locked = lockedTrackIds.has(track.track_id);
              const exact = trackKeyframeAt(track, frameIndex);
              const outside = isFrameOutside(track, frameIndex);
              const currentSource = resolveTrackAtFrame(track, frameIndex)?.source ?? null;
              const sourceLabel = ann.source === "prediction_based" ? "AI 采纳" : "手动";
              const keys = sortedKeyframes(track);
              const frames = keys.length
                ? [keys[0].frame_index, keys[keys.length - 1].frame_index]
                : [];
              return (
                <QueueRow
                  key={ann.render_key ?? ann.id}
                  data-testid="video-track-row"
                  data-annotation-id={ann.id}
                  data-workbench-video-tool-command={onSelectVideoObject ? "" : undefined}
                  aria-selected={selected}
                  selected={selected}
                  onClick={(e) => {
                    const toggle = e.shiftKey || e.metaKey || e.ctrlKey;
                    const targetFrame = toggle ? null : firstVisibleTrackFrame(track);
                    if (onSelectVideoObject) {
                      onSelectVideoObject(ann.id, {
                        shift: toggle,
                        frameIndex: targetFrame ?? undefined,
                      });
                      return;
                    }
                    if (!toggle) {
                      if (targetFrame !== null) onSeekFrame?.(targetFrame);
                    }
                    onSelect(ann.id, { toggle });
                  }}
                  className={cn(
                    "select-none",
                    primarySelected && batchCount > 1 && "before:w-[3px]",
                  )}
                >
                  <div className="relative flex h-full min-w-0 flex-1 items-center gap-1.5">
                    <button
                      type="button"
                      className="relative inline-flex shrink-0 items-center p-0 border-0 bg-transparent cursor-pointer disabled:cursor-default"
                      data-testid="video-track-color-dot"
                      title={canEditColor ? "修改轨迹颜色" : undefined}
                      disabled={!canEditColor}
                      onClick={(e) => {
                        e.stopPropagation();
                        setColorPickerTrackId((prev) =>
                          prev === track.track_id ? null : track.track_id,
                        );
                      }}
                    >
                      <svg
                        className="size-2.5 overflow-visible"
                        aria-hidden="true"
                        viewBox="0 0 10 10"
                      >
                        <circle cx="5" cy="5" r="5" fill={color} />
                      </svg>
                      {colorPickerTrackId === track.track_id && (
                        <div
                          className="absolute top-full left-0 z-local-overlay mt-1"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <VideoTrackColorPicker
                            currentColor={color}
                            hasOverride={hasColorOverride}
                            onPick={(picked) => {
                              onSetTrackColor?.(track.track_id, picked);
                              setColorPickerTrackId(null);
                            }}
                            onReset={() => {
                              onSetTrackColor?.(track.track_id, null);
                              setColorPickerTrackId(null);
                            }}
                            onClose={() => setColorPickerTrackId(null)}
                          />
                        </div>
                      )}
                    </button>
                    <span className="shrink-0 font-mono text-xs text-muted-foreground">
                      #{trackNumbers.get(ann.id) ?? "?"}
                    </span>
                    <QueueText
                      text={displayClassName(ann.class_name)}
                      className={cn(
                        "max-w-1/3 shrink-0 text-sm text-foreground",
                        selected ? "font-semibold" : "font-medium",
                      )}
                    />
                    <QueueText
                      text={`${track.track_id} · ${sourceLabel} · ${track.keyframes.length} 关键帧 · ${frameRange(frames)} · ${statusChipText(exact, outside)}`}
                      className={cn(
                        "flex-1 text-xs text-muted-foreground",
                        outside && "text-status-danger",
                      )}
                    />
                    <span
                      data-testid="video-track-current-source"
                      className={cn(
                        "min-w-0 max-w-1/4 text-xs text-muted-foreground",
                        sourceChipClass(currentSource),
                      )}
                    >
                      <QueueText text={sourceChipText(currentSource)} />
                    </span>
                    <KeyframeSourceStrip keyframes={track.keyframes} />
                  </div>
                  <div className="flex gap-1.5 items-center">
                    <div
                      ref={actionsPinnedId === ann.id ? pinnedActionsRef : undefined}
                      className="relative flex items-center justify-end group/act"
                      onMouseLeave={(event) => {
                        if (actionsPinnedId === ann.id) setActionsPinnedId(null);
                        if (
                          event.currentTarget.contains(document.activeElement) &&
                          document.activeElement instanceof HTMLElement
                        ) {
                          document.activeElement.blur();
                        }
                      }}
                    >
                      <div
                        className={cn(
                          "absolute right-full top-1/2 z-base flex -translate-y-1/2 items-center gap-1 rounded-md border border-border bg-popover p-0.5 shadow-md",
                          "pointer-events-none translate-x-1.5 opacity-0 transition-[opacity,translate] duration-[var(--sc-duration-color)] ease-[var(--sc-ease-out)] motion-reduce:translate-x-0 motion-reduce:transition-opacity",
                          "group-hover/act:pointer-events-auto group-hover/act:translate-x-0 group-hover/act:opacity-100",
                          "group-has-[:focus-visible]/act:pointer-events-auto group-has-[:focus-visible]/act:translate-x-0 group-has-[:focus-visible]/act:opacity-100",
                          actionsPinnedId === ann.id &&
                            "!pointer-events-auto !translate-x-0 !opacity-100",
                        )}
                      >
                        <Tooltip name={hidden ? "显示轨迹" : "隐藏轨迹"} side="top" hotkey="H">
                          <Button
                            size="sm"
                            aria-keyshortcuts="H"
                            aria-label={hidden ? "显示轨迹" : "隐藏轨迹"}
                            aria-pressed={hidden}
                            onClick={(e) => {
                              e.stopPropagation();
                              onToggleHiddenTrack(track.track_id);
                            }}
                            className={cn(
                              "!w-[24px] !h-[24px] !justify-center !p-0 !rounded-md [&_svg]:!size-3",
                              !hidden && "!opacity-55",
                            )}
                          >
                            <Icon name={hidden ? "eyeOff" : "eye"} size={12} />
                          </Button>
                        </Tooltip>
                        <Tooltip name={locked ? "解锁轨迹" : "锁定轨迹"} side="top" hotkey="L">
                          <Button
                            size="sm"
                            aria-keyshortcuts="L"
                            aria-label={locked ? "解锁轨迹" : "锁定轨迹"}
                            aria-pressed={locked}
                            onClick={(e) => {
                              e.stopPropagation();
                              onToggleLockedTrack(track.track_id);
                            }}
                            className={cn(
                              "!w-[24px] !h-[24px] !justify-center !p-0 !rounded-md [&_svg]:!size-3",
                              !locked && "!opacity-55",
                            )}
                          >
                            <Icon name={locked ? "lock" : "unlock"} size={12} />
                          </Button>
                        </Tooltip>
                        <Button
                          size="sm"
                          title="重命名轨迹类别"
                          aria-label="修改类别"
                          disabled={readOnly || !onChangeUserBoxClass}
                          onClick={(e) => {
                            e.stopPropagation();
                            const rect = e.currentTarget.getBoundingClientRect();
                            onChangeUserBoxClass?.(ann.id, {
                              left: rect.left,
                              top: rect.bottom + 6,
                            });
                          }}
                          className="!w-[24px] !h-[24px] !justify-center !p-0 !rounded-md [&_svg]:!size-3"
                        >
                          <Icon name="tag" size={12} />
                        </Button>
                        <Button
                          variant="danger"
                          size="sm"
                          title="删除整条轨迹"
                          aria-label="删除整条轨迹"
                          disabled={readOnly || locked || !onDeleteTrack}
                          onClick={(e) => {
                            e.stopPropagation();
                            onDeleteTrack?.(ann);
                          }}
                          className="!w-[24px] !h-[24px] !justify-center !p-0 !rounded-md [&_svg]:!size-3"
                        >
                          <Icon name="trash" size={12} />
                        </Button>
                      </div>
                      <Button
                        variant="ghost"
                        size="sm"
                        title="更多操作"
                        aria-label="更多操作"
                        aria-expanded={actionsPinnedId === ann.id}
                        onClick={(e) => {
                          e.stopPropagation();
                          setActionsPinnedId((prev) => (prev === ann.id ? null : ann.id));
                        }}
                        className={cn(
                          "!w-[22px] !h-[22px] !justify-center !p-0 !rounded-sm [&_svg]:!size-3.5 text-muted-foreground/60 hover:text-foreground group-hover/row:text-muted-foreground group-focus-within/row:text-foreground",
                          actionsPinnedId === ann.id && "bg-accent text-foreground",
                        )}
                      >
                        <Icon name="more" size={13} />
                      </Button>
                    </div>
                  </div>
                </QueueRow>
              );
            }}
          </TrackRows>
          {batchDockNode &&
            (inspectorDockHost ? createPortal(batchDockNode, inspectorDockHost) : batchDockNode)}
        </div>
      </InspectorCollapsible>
      <VideoTrackComposeDialog
        open={joinOpen}
        onCancel={() => setJoinOpen(false)}
        onSubmit={(gapMode: VideoTrackGapMode) => {
          setJoinOpen(false);
          onJoinSelectedTracks?.(gapMode);
        }}
      />
    </div>
  );
}
