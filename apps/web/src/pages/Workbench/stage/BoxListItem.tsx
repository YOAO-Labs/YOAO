import { CopyableError } from "@/components/ui/CopyableError";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { Tooltip } from "@/components/ui/Tooltip";
import type { Annotation } from "@/types";
import { predictionSourceLabel, type AiBox } from "../state/transforms";
import { QueueRow, QueueText } from "../components/QueueRow";
import { classColor, displayClassName } from "./colors";
import type { RasterMaskRecordStatus } from "./shared/useRasterMaskRecords";

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function frameRange(frames: number[]): string {
  if (frames.length === 0) return "无帧";
  const min = Math.min(...frames);
  const max = Math.max(...frames);
  return min === max ? `F${min}` : `F${min}-F${max}`;
}

function rectText(
  x: number,
  y: number,
  w: number,
  h: number,
  imageWidth: number | null,
  imageHeight: number | null,
): string {
  if (imageWidth && imageHeight) {
    return `(${Math.round(x * imageWidth)}, ${Math.round(y * imageHeight)}) · ${Math.round(w * imageWidth)}×${Math.round(h * imageHeight)}`;
  }
  return `${pct(w)} × ${pct(h)}`;
}

export function annotationToolMeta(
  b: Annotation,
  imageWidth: number | null,
  imageHeight: number | null,
): { label: string; detail: string } {
  const geometry = b.geometry;
  if (!geometry) {
    return {
      label: b.polygon ? "多边形" : "矩形框",
      detail: rectText(b.x, b.y, b.w, b.h, imageWidth, imageHeight),
    };
  }

  if (geometry.type === "bbox") {
    return {
      label: "矩形框",
      detail: rectText(geometry.x, geometry.y, geometry.w, geometry.h, imageWidth, imageHeight),
    };
  }
  if (geometry.type === "video_bbox") {
    return {
      label: "视频矩形框",
      detail: `F${geometry.frame_index} · ${rectText(geometry.x, geometry.y, geometry.w, geometry.h, imageWidth, imageHeight)}`,
    };
  }
  if (geometry.type === "video_track_bbox") {
    const frames = geometry.keyframes.map((kf) => kf.frame_index);
    const outsideFrames = (geometry.outside ?? []).reduce((sum, r) => sum + (r.to - r.from + 1), 0);
    const occluded = geometry.keyframes.filter((kf) => kf.occluded).length;
    return {
      label: "轨迹",
      detail: `${geometry.track_id} · ${geometry.keyframes.length} 关键帧 · ${frameRange(frames)}${outsideFrames ? ` · ${outsideFrames} 消失` : ""}${occluded ? ` · ${occluded} 遮挡` : ""}`,
    };
  }
  if (geometry.type === "polygon") {
    return {
      label: "多边形",
      detail: `${geometry.points.length} 点${geometry.holes?.length ? ` · ${geometry.holes.length} 内环` : ""}`,
    };
  }
  if (geometry.type === "rotated_bbox") {
    return {
      label: "旋转框",
      detail: `${rectText(geometry.cx - geometry.w / 2, geometry.cy - geometry.h / 2, geometry.w, geometry.h, imageWidth, imageHeight)} · ${Math.round(geometry.angle)}°`,
    };
  }
  if (geometry.type === "polyline") {
    return { label: "折线", detail: `${geometry.points.length} 点` };
  }
  if (geometry.type === "keypoint") {
    const visible = geometry.points.filter((p) => p.v === 2).length;
    return { label: "关键点", detail: `${visible}/${geometry.points.length} 可见` };
  }
  if (geometry.type === "box_3d") {
    const [l, w, h] = geometry.size;
    return { label: "3D 框", detail: `${l.toFixed(1)}×${w.toFixed(1)}×${h.toFixed(1)} m` };
  }
  if (geometry.type === "point_mask_3d") {
    return { label: "点云掩码", detail: `${geometry.point_indices.length} 点` };
  }
  if (geometry.type === "video_track_polygon") {
    return { label: "轨迹(多边形)", detail: `${geometry.keyframes.length} 关键帧` };
  }
  if (geometry.type === "video_track_polyline") {
    return { label: "轨迹(折线)", detail: `${geometry.keyframes.length} 关键帧` };
  }
  if (geometry.type === "video_track_mask") {
    return { label: "轨迹(栅格掩码)", detail: `${geometry.keyframes.length} 关键帧` };
  }
  if (geometry.type === "video_mask") {
    return {
      label: "栅格掩码",
      detail: `F${geometry.frame_index} · ${geometry.mask.size[1]}×${geometry.mask.size[0]} px · ${geometry.mask.runs} 编码段`,
    };
  }
  if (geometry.type === "video_polygon") {
    return { label: "多边形", detail: `F${geometry.frame_index} · ${geometry.points.length} 点` };
  }
  if (geometry.type === "video_polyline") {
    return { label: "折线", detail: `F${geometry.frame_index} · ${geometry.points.length} 点` };
  }
  if (geometry.type === "video_rotated_bbox") {
    return { label: "旋转框", detail: `F${geometry.frame_index} · ${Math.round(geometry.angle)}°` };
  }
  if (geometry.type === "video_keypoint") {
    const visible = geometry.points.filter((point) => point.v === 2).length;
    return {
      label: "关键点",
      detail: `F${geometry.frame_index} · ${visible}/${geometry.points.length} 可见`,
    };
  }
  if (geometry.type === "raster_mask") {
    return {
      label: "栅格掩码",
      detail: `${geometry.mask.size[1]}×${geometry.mask.size[0]} px · ${geometry.mask.runs} 编码段`,
    };
  }
  if (geometry.type === "multi_polygon") {
    return {
      label: "多连通域",
      detail: `${geometry.polygons.length} 区域 · ${geometry.polygons.reduce((sum: number, p) => sum + p.points.length, 0)} 点`,
    };
  }
  return { label: "未知", detail: "" };
}

function cn(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(" ");
}

function getPredictionSource(b: Annotation | AiBox) {
  return "predictionSource" in b ? b.predictionSource : null;
}

const DOC_LAYOUT_LABELS: Record<string, string> = {
  title: "标题",
  paragraph: "段落",
  table: "表格",
  figure: "图片",
  formula: "公式",
  list: "列表",
  header: "页眉",
  footer: "页脚",
};

function docLayoutBadge(b: Annotation | AiBox): string | null {
  const key = b.cls?.toLowerCase?.();
  return key && key in DOC_LAYOUT_LABELS ? DOC_LAYOUT_LABELS[key] : null;
}

interface BoxListItemProps {
  b: Annotation | AiBox;
  isAi?: boolean;
  selected: boolean;
  dimmed?: boolean;
  imageWidth: number | null;
  imageHeight: number | null;
  onSelect: (e?: { shiftKey?: boolean }) => void;
  onAccept?: () => void;
  onReject?: () => void;
  onRefine?: () => void;
  onDelete?: () => void;
  onChangeClass?: () => void;
  onToggleFlag?: (flag: "is_locked" | "is_hidden") => void;
  orphan?: boolean;
  trackNumber?: number | null;
  cameraLabel?: string | null;
  ownershipLabel?: string | null;
  calibrationStale?: boolean;
  rasterMaskStatus?: RasterMaskRecordStatus;
  onRetryRasterMask?: () => void;
}

export function BoxListItem({
  b,
  isAi,
  selected,
  dimmed = false,
  imageWidth,
  imageHeight,
  onSelect,
  onAccept,
  onReject,
  onRefine,
  onDelete,
  onChangeClass,
  onToggleFlag,
  orphan = false,
  trackNumber = null,
  cameraLabel = null,
  ownershipLabel = null,
  calibrationStale = false,
  rasterMaskStatus,
  onRetryRasterMask,
}: BoxListItemProps) {
  const actionIdentity = `${isAi ? "prediction" : "annotation"}:${b.id}`;
  const [actionsPinnedId, setActionsPinnedId] = useState<string | null>(null);
  const actionsPinned = actionsPinnedId === actionIdentity;
  const actionsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!actionsPinned) return;
    const dismissOutside = (event: PointerEvent) => {
      if (actionsRef.current && !actionsRef.current.contains(event.target as Node)) {
        setActionsPinnedId(null);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setActionsPinnedId(null);
      }
    };
    document.addEventListener("pointerdown", dismissOutside);
    document.addEventListener("pointermove", dismissOutside);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside);
      document.removeEventListener("pointermove", dismissOutside);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [actionsPinned]);
  const color = classColor(b.cls);
  const baseToolMeta = annotationToolMeta(b, imageWidth, imageHeight);
  const toolMeta =
    b.geometry?.type !== "raster_mask" || !rasterMaskStatus
      ? baseToolMeta
      : rasterMaskStatus.state === "loading"
        ? { label: baseToolMeta.label, detail: "内容加载中…" }
        : rasterMaskStatus.state === "ready"
          ? {
              label: baseToolMeta.label,
              detail: `${rasterMaskStatus.preview ? "受限预览 · 精确像素命中 · " : ""}${rasterMaskStatus.area} px · ${rasterMaskStatus.componentCount} 组件 · ${rasterMaskStatus.holeCount} 孔洞 · AABB ${pct(rasterMaskStatus.bounds.w)}×${pct(rasterMaskStatus.bounds.h)}`,
            }
          : {
              label: baseToolMeta.label,
              detail: `${rasterMaskStatus.backendReason ?? rasterMaskStatus.reason} · ${rasterMaskStatus.message}`,
            };
  const rasterMaskIssue =
    rasterMaskStatus?.state === "error" || rasterMaskStatus?.state === "deferred"
      ? rasterMaskStatus
      : null;
  const predictionSource = isAi ? getPredictionSource(b) : null;
  const details = [toolMeta.label];
  if (cameraLabel) details.push(cameraLabel);
  if (ownershipLabel) details.push(ownershipLabel);
  if (calibrationStale) details.push("标定已变更");
  if (toolMeta.detail) details.push(toolMeta.detail);
  if (isAi) {
    const layout = docLayoutBadge(b);
    const text = b.attributes?.text;
    const ocr = typeof text === "string" ? text.trim() : "";
    if (layout) details.push(layout);
    if (ocr) details.push(ocr);
    if (b.attributes) {
      for (const [key, value] of Object.entries(b.attributes)) {
        if (
          key === "text" ||
          key.startsWith("_") ||
          value == null ||
          value === "" ||
          typeof value === "object"
        )
          continue;
        details.push(String(value));
      }
    }
  }
  if (dimmed) details.push("已被覆盖");
  if (orphan && !isAi) details.push("已删除");
  const sourceLabel = isAi
    ? `${(b.conf * 100).toFixed(0)}%`
    : b.source === "prediction_based"
      ? "采纳"
      : null;
  const sourceTitle = isAi
    ? `${predictionSourceLabel(predictionSource)} · ${(b.conf * 100).toFixed(0)}%`
    : b.source === "prediction_based"
      ? "AI 采纳"
      : "手动";
  const temporalRole = !isAi && "temporal_role" in b ? b.temporal_role : undefined;
  const temporalRoleLabel =
    temporalRole === "keyframe" ? "关键帧" : temporalRole === "derived" ? "派生" : null;
  const rasterMaskAttrs =
    b.geometry?.type === "raster_mask" && rasterMaskStatus
      ? {
          "data-mask-status": rasterMaskStatus.state,
          "data-mask-area":
            rasterMaskStatus.state === "ready" ? String(rasterMaskStatus.area) : undefined,
          "data-mask-components":
            rasterMaskStatus.state === "ready"
              ? String(rasterMaskStatus.componentCount)
              : undefined,
          "data-mask-holes":
            rasterMaskStatus.state === "ready" ? String(rasterMaskStatus.holeCount) : undefined,
          "data-mask-error-reason": rasterMaskIssue
            ? (rasterMaskIssue.backendReason ?? rasterMaskIssue.reason)
            : undefined,
        }
      : undefined;
  return (
    <QueueRow
      data-testid={`box-list-item-${b.id}`}
      data-selected={selected}
      {...rasterMaskAttrs}
      selected={selected}
      onClick={(e) => onSelect({ shiftKey: e.shiftKey })}
      className={cn("select-none", dimmed && "opacity-55")}
    >
      <svg className="size-2 shrink-0" viewBox="0 0 10 10" aria-hidden="true">
        <circle cx="5" cy="5" r="5" fill={color} />
      </svg>
      <div className="flex min-w-0 flex-1 items-baseline gap-1.5" title={details.join(" · ")}>
        {!isAi && trackNumber != null && (
          <span
            data-testid="box-list-track-number"
            className="shrink-0 font-mono text-xs leading-none font-medium text-muted-foreground"
          >
            #{trackNumber}
          </span>
        )}
        <QueueText
          text={displayClassName(b.cls)}
          className={cn(
            "min-w-0 flex-1 text-sm text-foreground @min-[220px]:max-w-3/5",
            selected ? "font-semibold" : "font-medium",
          )}
        />
        {temporalRoleLabel && (
          <span
            data-testid="box-list-temporal-role"
            className={cn(
              "shrink-0 rounded bg-muted px-1 py-0.5 text-xs leading-none font-medium",
              temporalRole === "keyframe" ? "text-chart-emerald" : "text-status-info",
            )}
          >
            {temporalRoleLabel}
          </span>
        )}
        {!isAi && cameraLabel && (
          <span
            data-testid="box-list-camera-badge"
            className="shrink-0 rounded bg-muted px-1 py-0.5 text-xs leading-none text-muted-foreground"
          >
            {cameraLabel}
          </span>
        )}
        {!isAi && ownershipLabel && (
          <span
            data-testid="box-list-ownership-badge"
            className="shrink-0 rounded bg-status-info-soft px-1 py-0.5 text-xs leading-none font-medium text-status-info"
          >
            {ownershipLabel}
          </span>
        )}
        {!isAi && calibrationStale && (
          <span
            data-testid="box-list-stale-badge"
            className="shrink-0 rounded bg-status-caution-soft px-1 py-0.5 text-xs leading-none font-medium text-status-caution"
            title="相机标定已变更"
          >
            标定已变更
          </span>
        )}
        <span className="hidden shrink-0 text-xs text-muted-foreground @min-[220px]:inline">
          {toolMeta.label}
        </span>
      </div>
      {sourceLabel && (
        <span
          title={sourceTitle}
          className={cn(
            "shrink-0 text-xs tabular-nums",
            !isAi
              ? "text-muted-foreground"
              : predictionSource === "external_import"
                ? "font-medium text-status-caution"
                : "font-medium text-status-info",
          )}
        >
          {sourceLabel}
        </span>
      )}
      {!isAi && b.is_hidden && (
        <span className="shrink-0 text-xs text-muted-foreground" title="已隐藏">
          <Icon name="eyeOff" size={11} />
        </span>
      )}
      {!isAi && b.is_locked && (
        <span className="shrink-0 text-xs text-muted-foreground" title="已锁定">
          <Icon name="lock" size={11} />
        </span>
      )}
      {dimmed && (
        <span
          className="shrink-0 text-xs text-muted-foreground"
          title="已被同类用户框（IoU > 0.7）覆盖"
        >
          <Icon name="layers" size={12} />
        </span>
      )}
      {orphan && !isAi && (
        <span
          className="shrink-0 text-xs text-status-caution"
          title="当前项目类别配置中已不存在该类别"
        >
          <Icon name="warning" size={12} />
        </span>
      )}
      <div className="flex shrink-0 items-center gap-1">
        {rasterMaskIssue && (
          <CopyableError message={toolMeta.detail} iconOnly className="shrink-0" />
        )}
        {rasterMaskIssue?.retryable && onRetryRasterMask && (
          <button
            type="button"
            className="shrink-0 rounded border border-border px-1 text-xs hover:bg-muted"
            onClick={(event) => {
              event.stopPropagation();
              onRetryRasterMask();
            }}
            aria-label={`重试 Mask ${b.id}`}
          >
            重试
          </button>
        )}
        <div ref={actionsRef} className="group/act relative flex items-center justify-end">
          <div
            className={cn(
              "absolute right-full top-1/2 z-base flex -translate-y-1/2 items-center gap-1 rounded-md border border-border bg-popover p-0.5 shadow-md",
              "pointer-events-none translate-x-1.5 opacity-0 transition-[opacity,translate] duration-[var(--sc-duration-color)] ease-[var(--sc-ease-out)] motion-reduce:translate-x-0 motion-reduce:transition-opacity",
              "group-hover/act:pointer-events-auto group-hover/act:translate-x-0 group-hover/act:opacity-100",
              "group-has-[:focus-visible]/act:pointer-events-auto group-has-[:focus-visible]/act:translate-x-0 group-has-[:focus-visible]/act:opacity-100",
              actionsPinned && "!pointer-events-auto !translate-x-0 !opacity-100",
            )}
          >
            {isAi ? (
              <>
                {onAccept && (
                  <Button
                    variant="primary"
                    size="sm"
                    title="采纳预测"
                    aria-label="采纳预测"
                    onClick={(e) => {
                      e.stopPropagation();
                      onAccept();
                    }}
                    className="!w-[24px] !h-[24px] !justify-center !p-0 !rounded-md [&_svg]:!size-3"
                  >
                    <Icon name="check" size={12} />
                  </Button>
                )}
                {onReject && (
                  <Button
                    variant="danger"
                    size="sm"
                    title="忽略预测"
                    aria-label="忽略预测"
                    onClick={(e) => {
                      e.stopPropagation();
                      onReject();
                    }}
                    className="!w-[24px] !h-[24px] !justify-center !p-0 !rounded-md [&_svg]:!size-3"
                  >
                    <Icon name="x" size={12} />
                  </Button>
                )}
                {onRefine && (
                  <Button
                    size="sm"
                    title="精修 (Mask 笔刷)"
                    aria-label="精修"
                    onClick={(e) => {
                      e.stopPropagation();
                      onRefine();
                    }}
                    className="!w-[24px] !h-[24px] !justify-center !p-0 !rounded-md [&_svg]:!size-3"
                    data-testid={`ai-refine-${b.id}`}
                  >
                    <Icon name="edit" size={12} />
                  </Button>
                )}
              </>
            ) : (
              <>
                {onToggleFlag && (
                  <>
                    <Tooltip name={b.is_hidden ? "显示" : "隐藏"} side="top" hotkey="H">
                      <Button
                        size="sm"
                        aria-keyshortcuts="H"
                        aria-label={b.is_hidden ? "显示" : "隐藏"}
                        aria-pressed={!!b.is_hidden}
                        onClick={(e) => {
                          e.stopPropagation();
                          onToggleFlag("is_hidden");
                        }}
                        className={cn(
                          "!w-[24px] !h-[24px] !justify-center !p-0 !rounded-md [&_svg]:!size-3",
                          !b.is_hidden && "!opacity-55",
                        )}
                      >
                        <Icon name={b.is_hidden ? "eyeOff" : "eye"} size={12} />
                      </Button>
                    </Tooltip>
                    <Tooltip name={b.is_locked ? "解锁" : "锁定"} side="top" hotkey="L">
                      <Button
                        size="sm"
                        aria-keyshortcuts="L"
                        aria-label={b.is_locked ? "解锁" : "锁定"}
                        aria-pressed={!!b.is_locked}
                        onClick={(e) => {
                          e.stopPropagation();
                          onToggleFlag("is_locked");
                        }}
                        className={cn(
                          "!w-[24px] !h-[24px] !justify-center !p-0 !rounded-md [&_svg]:!size-3",
                          !b.is_locked && "!opacity-55",
                        )}
                      >
                        <Icon name={b.is_locked ? "lock" : "unlock"} size={12} />
                      </Button>
                    </Tooltip>
                  </>
                )}
                {onChangeClass && (
                  <Button
                    size="sm"
                    title="修改类别"
                    aria-label="修改类别"
                    onClick={(e) => {
                      e.stopPropagation();
                      onChangeClass();
                    }}
                    className="!w-[24px] !h-[24px] !justify-center !p-0 !rounded-md [&_svg]:!size-3"
                  >
                    <Icon name="tag" size={12} />
                  </Button>
                )}
                {onRefine && (
                  <Button
                    size="sm"
                    title={b.geometry?.type === "raster_mask" ? "编辑 Mask" : "Mask 笔刷精修"}
                    aria-label={b.geometry?.type === "raster_mask" ? "编辑 Mask" : "精修"}
                    onClick={(e) => {
                      e.stopPropagation();
                      onRefine();
                    }}
                    className="!w-[24px] !h-[24px] !justify-center !p-0 !rounded-md [&_svg]:!size-3"
                    data-testid={`user-refine-${b.id}`}
                  >
                    <Icon name="edit" size={12} />
                  </Button>
                )}
                {onDelete && (
                  <Button
                    variant="danger"
                    size="sm"
                    title="删除标注"
                    aria-label="删除标注"
                    onClick={(e) => {
                      e.stopPropagation();
                      onDelete();
                    }}
                    className="!w-[24px] !h-[24px] !justify-center !p-0 !rounded-md [&_svg]:!size-3"
                  >
                    <Icon name="trash" size={12} />
                  </Button>
                )}
              </>
            )}
          </div>
          <Button
            variant="ghost"
            size="sm"
            title="更多操作"
            aria-label="更多操作"
            aria-expanded={actionsPinned}
            onClick={(e) => {
              e.stopPropagation();
              setActionsPinnedId((previous) =>
                previous === actionIdentity ? null : actionIdentity,
              );
            }}
            className={cn(
              "!w-[22px] !h-[22px] !justify-center !p-0 !rounded-sm [&_svg]:!size-3.5 text-muted-foreground/60 hover:text-foreground group-hover/row:text-muted-foreground group-focus-within/row:text-foreground",
              actionsPinned && "bg-accent text-foreground",
            )}
          >
            <Icon name="more" size={13} />
          </Button>
        </div>
      </div>
    </QueueRow>
  );
}
