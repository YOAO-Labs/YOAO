import { useEffect, useMemo } from "react";
import { Layers, Repeat } from "lucide-react";

import { Icon } from "@/components/ui/Icon";
import { cn } from "@/lib/utils";
import { QueueRow, QueueText } from "../components/QueueRow";
import type { SceneTimelineSnapshot } from "../playback/sceneTrackContext";
import { displayClassName, getTrackColor } from "../stage/colors";
import type { TrackFilter } from "../stage/VideoTrackPanel";
import { shortTrackId } from "../stage/videoStageGeometry";
import { INSPECTOR_CHEVRON_CLASS, InspectorCollapsible } from "./AIInspectorPanel";
import { useInspectorListQuery } from "./inspectorDockHost";

export interface SceneTracksSectionProps {
  snapshot: SceneTimelineSnapshot;
  trackNumbers: ReadonlyMap<string, number>;
  selectedTrackId: string | null;
  frameFilter: TrackFilter;
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  readOnly?: boolean;
  onOpenTrackOps?: (trackId: string) => void;
  onPlayObjectLoop?: (trackId: string) => void;
  activeLoopTrackId?: string | null;
}

function trackBounds(
  spans: ReadonlyArray<{ start_frame: number; end_frame: number }> | undefined,
): { start: number; end: number; frameCount: number } | null {
  if (!spans || spans.length === 0) return null;
  let start = Infinity;
  let end = -Infinity;
  let frameCount = 0;
  for (const span of spans) {
    if (span.start_frame < start) start = span.start_frame;
    if (span.end_frame > end) end = span.end_frame;
    frameCount += Math.max(0, span.end_frame - span.start_frame + 1);
  }
  return Number.isFinite(start) && Number.isFinite(end) ? { start, end, frameCount } : null;
}

function isTrackOnFrame(
  spans: ReadonlyArray<{ start_frame: number; end_frame: number }> | undefined,
  frame: number,
): boolean {
  if (!spans || spans.length === 0) return false;
  return spans.some((span) => frame >= span.start_frame && frame <= span.end_frame);
}

export function SceneTracksSection({
  snapshot,
  trackNumbers,
  selectedTrackId,
  frameFilter,
  collapsed = false,
  onToggleCollapsed,
  readOnly = false,
  onOpenTrackOps,
  onPlayObjectLoop,
  activeLoopTrackId = null,
}: SceneTracksSectionProps) {
  const listQuery = useInspectorListQuery();
  const trackClassSignature = useMemo(() => {
    const classes = new Set<string>();
    for (const track of snapshot.tracks) {
      if (track.class_name) classes.add(track.class_name);
    }
    return Array.from(classes).sort().join("\u0000");
  }, [snapshot.tracks]);

  useEffect(() => {
    const register = listQuery.registerExtraClasses;
    if (!register) return;
    register(trackClassSignature ? trackClassSignature.split("\u0000") : []);
    return () => register([]);
  }, [listQuery.registerExtraClasses, trackClassSignature]);

  const filteredTracks = useMemo(() => {
    const q = listQuery.searchQuery.trim().toLowerCase();
    const classSet = listQuery.classFilters.length > 0 ? new Set(listQuery.classFilters) : null;
    const matched = snapshot.tracks.filter((track) => {
      if (frameFilter === "current" && !isTrackOnFrame(track.spans, snapshot.currentFrame)) {
        return false;
      }
      if (classSet && !classSet.has(track.class_name)) return false;
      if (q) {
        const clsLabel = displayClassName(track.class_name).toLowerCase();
        const num = trackNumbers.get(track.track_id);
        const hit =
          clsLabel.includes(q) ||
          track.class_name.toLowerCase().includes(q) ||
          track.track_id.toLowerCase().includes(q) ||
          (num != null && `#${num}`.includes(q));
        if (!hit) return false;
      }
      return true;
    });
    if (listQuery.sortMode === "class-asc") {
      return [...matched].sort((a, b) =>
        displayClassName(a.class_name).localeCompare(displayClassName(b.class_name), "zh-CN"),
      );
    }
    return [...matched].sort((a, b) => {
      const na = trackNumbers.get(a.track_id) ?? Number.MAX_SAFE_INTEGER;
      const nb = trackNumbers.get(b.track_id) ?? Number.MAX_SAFE_INTEGER;
      return na - nb || a.track_id.localeCompare(b.track_id);
    });
  }, [
    frameFilter,
    listQuery.classFilters,
    listQuery.searchQuery,
    listQuery.sortMode,
    snapshot.currentFrame,
    snapshot.tracks,
    trackNumbers,
  ]);

  const hasQueryFilter =
    listQuery.searchQuery.trim().length > 0 || listQuery.classFilters.length > 0;

  return (
    <div data-testid="scene-tracks-section" className="contents">
      <div
        className={cn(
          "sticky bottom-0 top-[calc(var(--ai-header-h,32px)+var(--manual-header-h,32px))] z-local-2 flex h-8 flex-wrap items-center justify-between gap-2 border-y border-border/60 bg-card px-3 text-foreground",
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
          className="flex min-w-0 cursor-pointer appearance-none items-center gap-1 bg-transparent text-left disabled:cursor-default"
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
        <span className="font-sans text-xs font-medium tabular-nums text-muted-foreground">
          {frameFilter === "current" || hasQueryFilter
            ? `${filteredTracks.length}/${snapshot.tracks.length}`
            : snapshot.tracks.length}
        </span>
      </div>
      <InspectorCollapsible open={!collapsed} className="pb-2">
        {filteredTracks.length === 0 ? (
          <div className="px-3 py-2 text-xs text-muted-foreground">
            {snapshot.tracks.length === 0
              ? "当前场景暂无跨帧轨迹"
              : frameFilter === "current"
                ? "当前帧无匹配轨迹（切到「全部」查看整场景）"
                : "无匹配轨迹"}
          </div>
        ) : (
          <div className="grid min-w-0 py-0.5">
            {filteredTracks.map((track) => {
              const num = trackNumbers.get(track.track_id);
              const bounds = trackBounds(track.spans);
              const onCurrentFrame = isTrackOnFrame(track.spans, snapshot.currentFrame);
              const selected = track.track_id === selectedTrackId;
              const color = getTrackColor(track.track_id, track.class_name);
              const rangeLabel = bounds
                ? bounds.start === bounds.end
                  ? `F${bounds.start}`
                  : `F${bounds.start}–F${bounds.end}`
                : "—";
              const canPlayLoop = Boolean(onPlayObjectLoop && bounds && bounds.end > bounds.start);
              const looping = activeLoopTrackId === track.track_id;

              return (
                <QueueRow
                  key={track.track_id}
                  data-testid="scene-track-row"
                  data-track-id={track.track_id}
                  aria-selected={selected}
                  selected={selected}
                  onClick={() => snapshot.selectTrack(track.track_id)}
                  className="select-none"
                >
                  <svg className="size-2 shrink-0" viewBox="0 0 10 10" aria-hidden="true">
                    <circle cx="5" cy="5" r="5" fill={color} />
                  </svg>
                  <div
                    className="flex min-w-0 flex-1 items-baseline gap-1.5"
                    title={`${num != null ? `#${num} ` : ""}${displayClassName(track.class_name)} · ${shortTrackId(track.track_id)} · ${rangeLabel}`}
                  >
                    {num != null && (
                      <span className="shrink-0 font-mono text-xs leading-none font-medium text-muted-foreground">
                        #{num}
                      </span>
                    )}
                    <QueueText
                      text={displayClassName(track.class_name)}
                      className={cn(
                        "min-w-0 flex-1 text-sm text-foreground",
                        selected ? "font-semibold" : "font-medium",
                      )}
                    />
                    <span className="shrink-0 font-sans text-xs tabular-nums text-muted-foreground">
                      {rangeLabel}
                    </span>
                  </div>
                  {onCurrentFrame && (
                    <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-xs leading-none text-status-info">
                      本帧
                    </span>
                  )}
                  {(canPlayLoop || (!readOnly && onOpenTrackOps)) && (
                    <div className="flex shrink-0 items-center gap-0.5">
                      {canPlayLoop && onPlayObjectLoop && (
                        <button
                          type="button"
                          title={looping ? "停止循环播放该目标" : "循环播放该目标"}
                          aria-label={looping ? "停止循环播放该目标" : "循环播放该目标"}
                          aria-pressed={looping}
                          onClick={(event) => {
                            event.stopPropagation();
                            onPlayObjectLoop(track.track_id);
                          }}
                          className={cn(
                            "inline-flex size-6 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground",
                            looping && "bg-selected text-foreground",
                          )}
                        >
                          <Repeat className="size-3" aria-hidden="true" />
                        </button>
                      )}
                      {!readOnly && onOpenTrackOps && (
                        <button
                          type="button"
                          title="轨迹操作（拆分 / 合并 / 缺席 / 终止）"
                          aria-label="轨迹操作"
                          onClick={(event) => {
                            event.stopPropagation();
                            onOpenTrackOps(track.track_id);
                          }}
                          className="inline-flex size-6 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground"
                        >
                          <Layers className="size-3" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  )}
                </QueueRow>
              );
            })}
          </div>
        )}
      </InspectorCollapsible>
    </div>
  );
}
