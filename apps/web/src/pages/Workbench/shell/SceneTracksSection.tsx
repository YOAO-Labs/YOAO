import { useEffect, useMemo, useState } from "react";
import { Layers, Repeat } from "lucide-react";

import type { AttributeSchema } from "@/api/projects";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { Tooltip } from "@/components/ui/Tooltip";
import { cn } from "@/lib/utils";
import type { AnnotationResponse } from "@/types";
import { QueueRow, QueueText } from "../components/QueueRow";
import type { SceneTimelineSnapshot } from "../playback/sceneTrackContext";
import { displayClassName, getTrackColor } from "../stage/colors";
import type { TrackFilter } from "../stage/VideoTrackPanel";
import { shortTrackId } from "../stage/videoStageGeometry";
import { useViewportVisibleIds } from "../state/viewportFrustumStore";
import { INSPECTOR_CHEVRON_CLASS, InspectorCollapsible } from "./AIInspectorPanel";
import { AttributeForm, getMissingRequired } from "./AttributeForm";
import { useInspectorListQuery } from "./inspectorDockHost";

export interface SceneTracksSectionProps {
  snapshot: SceneTimelineSnapshot;
  trackNumbers: ReadonlyMap<string, number>;
  selectedTrackId: string | null;
  selectedId?: string | null;
  selectedIds?: readonly string[];
  currentFrameAnnotations?: readonly AnnotationResponse[];
  frameFilter: TrackFilter;
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  readOnly?: boolean;
  attributeSchema?: AttributeSchema;
  onSelectAnnotation?: (id: string, opts?: { shift?: boolean }) => void;
  onToggleFlag?: (id: string, flag: "is_locked" | "is_hidden") => void;
  onChangeClass?: (id: string) => void;
  onDeleteAnnotation?: (id: string) => void;
  onUpdateAttributes?: (annotationId: string, next: Record<string, unknown>) => void;
  onOpenTrackOps?: (trackId: string) => void;
  onPlayObjectLoop?: (trackId: string) => void;
  activeLoopTrackId?: string | null;
  modality?: "3d" | "2d";
  cameras?: ReadonlyArray<{ role: string; name: string }>;
  onOpenCamera2D?: (role: string, annotationId?: string | null) => void;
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

function currentFrameRoleBadge(
  currentAnn: AnnotationResponse | null,
  onCurrentFrame: boolean,
): { label: string; toneClass: string } | null {
  if (currentAnn?.temporal_role === "keyframe") {
    return { label: "关键帧", toneClass: "text-chart-emerald" };
  }
  if (currentAnn?.temporal_role === "derived") {
    return { label: "派生", toneClass: "text-status-info" };
  }
  if (onCurrentFrame) {
    return { label: "本帧", toneClass: "text-status-info" };
  }
  return null;
}

const TRAY_ICON_BTN_CLASS = "size-(--sc-ctrl-h-xs) justify-center px-0 rounded-md [&_svg]:size-3";

export function SceneTracksSection({
  snapshot,
  trackNumbers,
  selectedTrackId,
  selectedId = null,
  selectedIds,
  currentFrameAnnotations,
  frameFilter,
  collapsed = false,
  onToggleCollapsed,
  readOnly = false,
  attributeSchema,
  onSelectAnnotation,
  onToggleFlag,
  onChangeClass,
  onDeleteAnnotation,
  onUpdateAttributes,
  onOpenTrackOps,
  onPlayObjectLoop,
  activeLoopTrackId = null,
  modality,
  cameras,
  onOpenCamera2D,
}: SceneTracksSectionProps) {
  const listQuery = useInspectorListQuery();
  const viewportVisibleIds = useViewportVisibleIds();
  const [pinnedTrackId, setPinnedTrackId] = useState<string | null>(null);

  useEffect(() => {
    if (!pinnedTrackId) return;
    const dismissOutside = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest(`[data-track-actions-tray="${pinnedTrackId}"]`)) return;
      setPinnedTrackId(null);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPinnedTrackId(null);
    };
    document.addEventListener("pointerdown", dismissOutside);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [pinnedTrackId]);

  const selSet = useMemo(() => {
    if (selectedIds && selectedIds.length > 0) return new Set(selectedIds);
    return selectedId ? new Set([selectedId]) : new Set<string>();
  }, [selectedId, selectedIds]);

  const cameraNameByRole = useMemo(() => {
    const map = new Map<string, string>();
    for (const cam of cameras ?? []) {
      map.set(cam.role, cam.name || cam.role);
    }
    return map;
  }, [cameras]);

  const showModalityBadge = useMemo(
    () =>
      modality === "3d" ||
      (cameras != null && cameras.length > 0) ||
      snapshot.tracks.some((track) => Boolean(track.owner_sensor_role)),
    [cameras, modality, snapshot.tracks],
  );

  const currentAnnByTrackAndSensor = useMemo(() => {
    const map = new Map<string, AnnotationResponse>();
    for (const ann of currentFrameAnnotations ?? []) {
      if (ann.track_id) {
        map.set(`${ann.track_id}\u0000${ann.sensor_role ?? ""}`, ann);
      }
    }
    return map;
  }, [currentFrameAnnotations]);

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
      const currentAnn =
        currentAnnByTrackAndSensor.get(`${track.track_id}\u0000${track.owner_sensor_role ?? ""}`) ??
        null;
      const onCurrentFrame =
        Boolean(currentAnn) || isTrackOnFrame(track.spans, snapshot.currentFrame);
      if (frameFilter === "current" && !onCurrentFrame) {
        return false;
      }
      if (listQuery.onScreenOnly && viewportVisibleIds !== null) {
        const visibleOrSelected =
          (currentAnn != null &&
            (viewportVisibleIds.has(currentAnn.id) || selSet.has(currentAnn.id))) ||
          track.track_id === selectedTrackId;
        if (!visibleOrSelected) return false;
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
    currentAnnByTrackAndSensor,
    frameFilter,
    listQuery.classFilters,
    listQuery.onScreenOnly,
    listQuery.searchQuery,
    listQuery.sortMode,
    selSet,
    selectedTrackId,
    snapshot.currentFrame,
    snapshot.tracks,
    trackNumbers,
    viewportVisibleIds,
  ]);

  const hasQueryFilter =
    listQuery.searchQuery.trim().length > 0 ||
    listQuery.classFilters.length > 0 ||
    (listQuery.onScreenOnly && viewportVisibleIds !== null);
  const hasAttributeFields = Boolean(attributeSchema && (attributeSchema.fields?.length ?? 0) > 0);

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
              const ownerRole = track.owner_sensor_role ?? null;
              const currentAnn =
                currentAnnByTrackAndSensor.get(`${track.track_id}\u0000${ownerRole ?? ""}`) ?? null;
              const modalityBadge = ownerRole
                ? {
                    label: `${cameraNameByRole.get(ownerRole) ?? ownerRole} 2D 轨迹`,
                    toneClass: "bg-status-info-soft text-status-info",
                  }
                : showModalityBadge
                  ? {
                      label: "3D 轨迹",
                      toneClass: "bg-muted text-muted-foreground",
                    }
                  : null;
              const onCurrentFrame =
                Boolean(currentAnn) || isTrackOnFrame(track.spans, snapshot.currentFrame);
              const selected = currentAnn
                ? selSet.has(currentAnn.id) || track.track_id === selectedTrackId
                : track.track_id === selectedTrackId;
              const color = getTrackColor(track.track_id, track.class_name);
              const rangeLabel = bounds
                ? bounds.start === bounds.end
                  ? `F${bounds.start}`
                  : `F${bounds.start}–F${bounds.end}`
                : "—";
              const roleBadge = currentFrameRoleBadge(currentAnn, onCurrentFrame);
              const canPlayLoop = Boolean(onPlayObjectLoop && bounds && bounds.end > bounds.start);
              const looping = activeLoopTrackId === track.track_id;
              const locked = Boolean(currentAnn?.is_locked);
              const hidden = Boolean(currentAnn?.is_hidden);
              const canChangeCurrentClass = Boolean(
                currentAnn && !readOnly && !locked && onChangeClass,
              );
              const canDeleteCurrent = Boolean(
                currentAnn && !readOnly && !locked && onDeleteAnnotation,
              );
              const hasMemberActions = Boolean(
                currentAnn && (onToggleFlag || canChangeCurrentClass || canDeleteCurrent),
              );
              const canOpenTrackOps = Boolean(!readOnly && onOpenTrackOps);
              const hasAnyRowAction = Boolean(canPlayLoop || canOpenTrackOps || hasMemberActions);
              const actionsPinned = pinnedTrackId === track.track_id;
              const showInlineAttrs = Boolean(
                selected &&
                currentAnn &&
                selSet.size <= 1 &&
                hasAttributeFields &&
                onUpdateAttributes,
              );
              const missingRequired =
                showInlineAttrs && currentAnn && attributeSchema
                  ? getMissingRequired(
                      attributeSchema,
                      currentAnn.class_name,
                      currentAnn.attributes ?? {},
                    )
                  : [];

              return (
                <div key={`${track.track_id}\u0000${ownerRole ?? ""}`} className="min-w-0">
                  <QueueRow
                    data-testid="scene-track-row"
                    data-track-id={track.track_id}
                    aria-selected={selected}
                    selected={selected}
                    onClick={(event) => {
                      if (ownerRole) {
                        if (currentAnn) {
                          onOpenCamera2D?.(ownerRole, currentAnn.id);
                          onSelectAnnotation?.(currentAnn.id, { shift: event.shiftKey });
                        } else {
                          onOpenCamera2D?.(ownerRole);
                          snapshot.selectTrack(track.track_id);
                        }
                        return;
                      }
                      if (currentAnn && onSelectAnnotation) {
                        onSelectAnnotation(currentAnn.id, { shift: event.shiftKey });
                      } else {
                        snapshot.selectTrack(track.track_id);
                      }
                    }}
                    className="select-none"
                  >
                    <div
                      data-testid={currentAnn ? `box-list-item-${currentAnn.id}` : undefined}
                      data-selected={currentAnn ? String(selected) : undefined}
                      className="flex h-full min-w-0 flex-1 items-center gap-1.5"
                      title={`${num != null ? `#${num} ` : ""}${displayClassName(track.class_name)} · ${shortTrackId(track.track_id)} · ${rangeLabel}`}
                    >
                      <svg className="size-2 shrink-0" viewBox="0 0 10 10" aria-hidden="true">
                        <circle cx="5" cy="5" r="5" fill={color} />
                      </svg>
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
                      {modalityBadge && (
                        <span
                          data-testid="scene-track-modality-badge"
                          className={cn(
                            "shrink-0 rounded px-1 py-0.5 text-xs leading-none font-medium",
                            modalityBadge.toneClass,
                          )}
                        >
                          {modalityBadge.label}
                        </span>
                      )}
                      <span className="shrink-0 font-sans text-xs tabular-nums text-muted-foreground">
                        {rangeLabel}
                      </span>
                      {roleBadge && (
                        <span
                          data-testid="scene-track-temporal-role"
                          className={cn(
                            "shrink-0 rounded bg-muted px-1 py-0.5 text-xs leading-none font-medium",
                            roleBadge.toneClass,
                          )}
                        >
                          {roleBadge.label}
                        </span>
                      )}
                    </div>
                    {hidden && (
                      <span className="shrink-0 text-xs text-muted-foreground" title="已隐藏">
                        <Icon name="eyeOff" size={11} />
                      </span>
                    )}
                    {locked && (
                      <span className="shrink-0 text-xs text-muted-foreground" title="已锁定">
                        <Icon name="lock" size={11} />
                      </span>
                    )}
                    {hasAnyRowAction && (
                      <div className="flex shrink-0 items-center gap-0.5">
                        {looping && canPlayLoop && onPlayObjectLoop && (
                          <button
                            type="button"
                            title="停止循环播放该目标"
                            aria-label="停止循环播放该目标"
                            aria-pressed
                            onClick={(event) => {
                              event.stopPropagation();
                              onPlayObjectLoop(track.track_id);
                            }}
                            className="inline-flex size-6 cursor-pointer items-center justify-center rounded-sm bg-selected text-foreground hover:bg-muted"
                          >
                            <Repeat className="size-3" aria-hidden="true" />
                          </button>
                        )}
                        <div
                          data-track-actions-tray={track.track_id}
                          className="group/act relative flex items-center justify-end"
                        >
                          <div
                            className={cn(
                              "absolute right-full top-1/2 z-base flex -translate-y-1/2 items-center gap-1 rounded-md border border-border bg-popover p-0.5 shadow-md",
                              "pointer-events-none translate-x-1.5 opacity-0 transition-[opacity,translate] duration-[var(--sc-duration-color)] ease-[var(--sc-ease-out)] motion-reduce:translate-x-0 motion-reduce:transition-opacity",
                              "group-hover/act:pointer-events-auto group-hover/act:translate-x-0 group-hover/act:opacity-100",
                              "group-has-[:focus-visible]/act:pointer-events-auto group-has-[:focus-visible]/act:translate-x-0 group-has-[:focus-visible]/act:opacity-100",
                              actionsPinned && "!pointer-events-auto !translate-x-0 !opacity-100",
                            )}
                          >
                            {!looping && canPlayLoop && onPlayObjectLoop && (
                              <Button
                                size="xs"
                                title="循环播放该目标"
                                aria-label="循环播放该目标"
                                aria-pressed={false}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  setPinnedTrackId(null);
                                  onPlayObjectLoop(track.track_id);
                                }}
                                className={TRAY_ICON_BTN_CLASS}
                              >
                                <Repeat className="size-3" aria-hidden="true" />
                              </Button>
                            )}
                            {canOpenTrackOps && onOpenTrackOps && (
                              <Button
                                size="xs"
                                title="轨迹操作（拆分 / 合并 / 缺席 / 终止）"
                                aria-label="轨迹操作"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  setPinnedTrackId(null);
                                  onOpenTrackOps(track.track_id);
                                }}
                                className={TRAY_ICON_BTN_CLASS}
                              >
                                <Layers className="size-3" aria-hidden="true" />
                              </Button>
                            )}
                            {hasMemberActions && currentAnn && (
                              <>
                                {onToggleFlag && (
                                  <>
                                    <Tooltip name={hidden ? "显示" : "隐藏"} side="top" hotkey="H">
                                      <Button
                                        size="xs"
                                        aria-keyshortcuts="H"
                                        aria-label={hidden ? "显示" : "隐藏"}
                                        aria-pressed={hidden}
                                        onClick={(event) => {
                                          event.stopPropagation();
                                          onToggleFlag(currentAnn.id, "is_hidden");
                                        }}
                                        className={cn(TRAY_ICON_BTN_CLASS, !hidden && "opacity-60")}
                                      >
                                        <Icon name={hidden ? "eyeOff" : "eye"} size={12} />
                                      </Button>
                                    </Tooltip>
                                    <Tooltip name={locked ? "解锁" : "锁定"} side="top" hotkey="L">
                                      <Button
                                        size="xs"
                                        aria-keyshortcuts="L"
                                        aria-label={locked ? "解锁" : "锁定"}
                                        aria-pressed={locked}
                                        disabled={readOnly}
                                        onClick={(event) => {
                                          event.stopPropagation();
                                          onToggleFlag(currentAnn.id, "is_locked");
                                        }}
                                        className={cn(TRAY_ICON_BTN_CLASS, !locked && "opacity-60")}
                                      >
                                        <Icon name={locked ? "lock" : "unlock"} size={12} />
                                      </Button>
                                    </Tooltip>
                                  </>
                                )}
                                {canChangeCurrentClass && onChangeClass && (
                                  <Button
                                    size="xs"
                                    title="修改类别"
                                    aria-label="修改类别"
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      setPinnedTrackId(null);
                                      onChangeClass(currentAnn.id);
                                    }}
                                    className={TRAY_ICON_BTN_CLASS}
                                  >
                                    <Icon name="tag" size={12} />
                                  </Button>
                                )}
                                {canDeleteCurrent && onDeleteAnnotation && (
                                  <Button
                                    variant="danger"
                                    size="xs"
                                    title="删除当前帧标注"
                                    aria-label="删除当前帧标注"
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      setPinnedTrackId(null);
                                      onDeleteAnnotation(currentAnn.id);
                                    }}
                                    className={TRAY_ICON_BTN_CLASS}
                                  >
                                    <Icon name="trash" size={12} />
                                  </Button>
                                )}
                              </>
                            )}
                          </div>
                          <Button
                            variant="ghost"
                            size="xs"
                            title="更多操作"
                            aria-label="更多操作"
                            aria-expanded={actionsPinned}
                            onClick={(event) => {
                              event.stopPropagation();
                              setPinnedTrackId((previous) =>
                                previous === track.track_id ? null : track.track_id,
                              );
                            }}
                            className={cn(
                              "size-6 justify-center px-0 rounded-sm [&_svg]:size-3.5 text-muted-foreground/60 hover:text-foreground group-hover/row:text-muted-foreground group-focus-within/row:text-foreground",
                              actionsPinned && "bg-accent text-foreground",
                            )}
                          >
                            <Icon name="more" size={13} />
                          </Button>
                        </div>
                      </div>
                    )}
                  </QueueRow>
                  {showInlineAttrs && currentAnn && attributeSchema && onUpdateAttributes && (
                    <InspectorCollapsible open={showInlineAttrs}>
                      <div
                        data-testid="inline-track-attr-drawer"
                        className="flex flex-col gap-1.5 border-b border-border/50 pb-2 pl-6 pr-2.5 pt-0.5"
                      >
                        {missingRequired.length > 0 && (
                          <span className="text-xs text-status-caution">
                            缺 {missingRequired.length} 必填
                          </span>
                        )}
                        <AttributeForm
                          schema={attributeSchema}
                          className={currentAnn.class_name}
                          attributes={currentAnn.attributes ?? {}}
                          attributesMeta={currentAnn.attributes_meta}
                          onChange={(next) => onUpdateAttributes(currentAnn.id, next)}
                          readOnly={readOnly || locked}
                          hideHeading
                          compact
                          shortcutRegion
                        />
                      </div>
                    </InspectorCollapsible>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </InspectorCollapsible>
    </div>
  );
}
