import { useEffect, useId, useState } from "react";
import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { cn } from "@/lib/utils";
import type { AttributeSchema } from "@/api/projects";
import type { AnnotationResponse, SensorVisibility } from "@/types";
import { displayClassName, getTrackColor } from "../../stage/colors";
import {
  camera2DGeometryLabel,
  SENSOR_VISIBILITY_OPTIONS,
} from "../../stages/three-d/multimodalAnnotations";
import { AttributeForm } from "../AttributeForm";
import { ActionBar } from "./ActionBar";
import { IdentityHeader, annotationSourceKind } from "./IdentityHeader";
import { MetaFooter } from "./MetaFooter";

const BODY_CLASS = "flex min-h-0 flex-col gap-2 overflow-x-hidden overflow-y-auto px-3 pt-2.5";
const SECTION_CLASS = "border-t border-border pt-2";
const ACTION_ICON_CLASS = "size-(--sc-ctrl-h-xs) justify-center px-0 rounded-md [&_svg]:size-3";
const SELECT_CLASS =
  "h-(--sc-ctrl-h-sm) w-full rounded-sm border border-border bg-background px-2 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-55";

export interface Camera2DLinkable3DTrack {
  sceneTrackId: string;
  trackId: string | null;
  trackNumber: number | null;
  className: string;
  annotationId: string;
}

export type Camera2DOwnership =
  | { kind: "linked-3d"; trackNumber: number | null; trackId: string | null }
  | { kind: "standalone-track"; trackNumber: number | null; trackId: string | null }
  | { kind: "standalone-frame" };

export interface Camera2DSelectionCardModel {
  kind: "camera_2d";
  readOnly: boolean;
  annotation: AnnotationResponse;
  cameraName: string;
  cameraRole: string;
  ownership: Camera2DOwnership;
  selectedEditable: boolean;
  selectedLocked: boolean;
  selectedHidden: boolean;
  attributeSchema?: AttributeSchema;
  available3DTracks: readonly Camera2DLinkable3DTrack[];
  onUpdateVisibility: (visibility: SensorVisibility) => void;
  onConfirmCalibration: () => void;
  onLinkTrack: (targetSceneTrackId: string | null) => void;
  onChangeAttributes: (attributes: Record<string, unknown>) => void;
  onStartChangeClass: () => void;
  onToggleLock: () => void;
  onToggleHidden: () => void;
  onDelete: () => void;
}

export interface Camera2DSelectionCardContentProps {
  model: Camera2DSelectionCardModel;
}

function ownershipLabel(ownership: Camera2DOwnership): string {
  switch (ownership.kind) {
    case "linked-3d":
      return ownership.trackNumber != null ? `3D 联动 #${ownership.trackNumber}` : "3D 联动";
    case "standalone-track":
      return ownership.trackNumber != null
        ? `独立 2D 轨迹 #${ownership.trackNumber}`
        : "独立 2D 轨迹";
    case "standalone-frame":
      return "独立 2D 单帧";
    default: {
      const _exhaustive: never = ownership;
      return _exhaustive;
    }
  }
}

export function Camera2DSelectionCardContent({ model }: Camera2DSelectionCardContentProps) {
  const {
    annotation,
    cameraName,
    ownership,
    readOnly,
    selectedEditable,
    selectedLocked,
    selectedHidden,
    attributeSchema,
    available3DTracks,
  } = model;

  const visSelectId = useId();
  const visHintId = useId();
  const trackSelectId = useId();
  const trackHintId = useId();

  const [targetTrackId, setTargetTrackId] = useState<string>(
    available3DTracks[0]?.sceneTrackId ?? "",
  );

  useEffect(() => {
    setTargetTrackId((prev) => {
      if (prev && available3DTracks.some((track) => track.sceneTrackId === prev)) {
        return prev;
      }
      return available3DTracks[0]?.sceneTrackId ?? "";
    });
  }, [annotation.id, available3DTracks]);

  const source = annotationSourceKind(annotation);
  const confidence = source === "manual" ? null : annotation.confidence;
  const geomLabel = camera2DGeometryLabel(annotation.geometry.type);
  const isLinked3D = ownership.kind === "linked-3d";
  const hasAttributes = Boolean(attributeSchema && (attributeSchema.fields?.length ?? 0) > 0);
  const currentVisibility: SensorVisibility = annotation.sensor_visibility ?? "visible";

  return (
    <ScrollArea className={BODY_CLASS} data-testid="camera-2d-selection-card">
      <IdentityHeader
        className={annotation.class_name}
        source={source}
        confidence={confidence}
        dotColor={
          annotation.track_id
            ? getTrackColor(annotation.track_id, annotation.class_name)
            : undefined
        }
        trailing={
          <span className="inline-flex shrink-0 items-center gap-1">
            <span className="text-xs leading-none text-muted-foreground">{geomLabel}</span>
            <Badge className="bg-muted text-foreground" data-testid="camera-2d-card-camera">
              {cameraName}
            </Badge>
          </span>
        }
      />

      <div className="flex flex-wrap items-center gap-1.5" data-testid="camera-2d-card-ownership">
        <Badge
          className={cn(
            isLinked3D
              ? "bg-status-info-soft text-status-info"
              : ownership.kind === "standalone-track"
                ? "bg-muted text-foreground"
                : "bg-muted text-muted-foreground",
          )}
        >
          {ownershipLabel(ownership)}
        </Badge>
        {annotation.calibration_stale === true && (
          <Badge className="bg-status-caution-soft text-status-caution">标定已变更</Badge>
        )}
      </div>

      {annotation.calibration_stale === true && (
        <div
          role="status"
          data-testid="camera-2d-stale-banner"
          data-floating-panel-no-drag
          className="flex items-center justify-between gap-2 rounded-sm bg-status-caution-soft px-2.5 py-1.5 text-xs text-status-caution"
        >
          <span className="min-w-0 leading-normal">标定已变更，请核对位置后确认</span>
          <Button
            type="button"
            variant="default"
            size="xs"
            disabled={!selectedEditable}
            onClick={model.onConfirmCalibration}
            className="shrink-0"
          >
            重新确认标定
          </Button>
        </div>
      )}

      <div className={cn(SECTION_CLASS, "flex flex-col gap-1")} data-floating-panel-no-drag>
        <label htmlFor={visSelectId} className="text-xs font-medium text-muted-foreground">
          可见性
        </label>
        <select
          id={visSelectId}
          aria-describedby={visHintId}
          value={currentVisibility}
          disabled={!selectedEditable}
          onChange={(event) => model.onUpdateVisibility(event.target.value as SensorVisibility)}
          className={SELECT_CLASS}
        >
          {SENSOR_VISIBILITY_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
        <span id={visHintId} className="text-xs leading-normal text-muted-foreground">
          标记目标在当前相机中的可见状态
        </span>
      </div>

      <div className={cn(SECTION_CLASS, "flex flex-col gap-1.5")} data-floating-panel-no-drag>
        {isLinked3D ? (
          <>
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">3D 轨迹关联</span>
              <Button
                type="button"
                variant="default"
                size="xs"
                disabled={!selectedEditable}
                onClick={() => model.onLinkTrack(null)}
              >
                解除 3D 关联
              </Button>
            </div>
            <span className="text-xs leading-normal text-muted-foreground">
              类别与跨帧身份由关联的 3D 轨迹统一管理
            </span>
          </>
        ) : (
          <>
            <label htmlFor={trackSelectId} className="text-xs font-medium text-muted-foreground">
              关联 3D 轨迹
            </label>
            <div className="flex items-center gap-1.5">
              <select
                id={trackSelectId}
                aria-describedby={trackHintId}
                value={targetTrackId}
                disabled={!selectedEditable || available3DTracks.length === 0}
                onChange={(event) => setTargetTrackId(event.target.value)}
                className={cn(SELECT_CLASS, "min-w-0 flex-1")}
              >
                <option value="" disabled hidden />
                {available3DTracks.map((track) => (
                  <option key={track.sceneTrackId} value={track.sceneTrackId}>
                    {track.trackNumber != null
                      ? `#${track.trackNumber} ${displayClassName(track.className)}`
                      : displayClassName(track.className)}
                  </option>
                ))}
              </select>
              <Button
                type="button"
                variant="default"
                size="xs"
                disabled={!selectedEditable || !targetTrackId}
                onClick={() => {
                  if (targetTrackId) model.onLinkTrack(targetTrackId);
                }}
                className="shrink-0"
              >
                关联到 3D 轨迹
              </Button>
            </div>
            <span id={trackHintId} className="text-xs leading-normal text-muted-foreground">
              {available3DTracks.length > 0
                ? "关联后将同步 3D 轨迹的类别与跨帧身份"
                : "当前帧暂无可关联的 3D 轨迹"}
            </span>
          </>
        )}
      </div>

      {hasAttributes && attributeSchema && (
        <div className={SECTION_CLASS} data-floating-panel-no-drag>
          <AttributeForm
            schema={attributeSchema}
            className={annotation.class_name}
            attributes={annotation.attributes ?? {}}
            attributesMeta={annotation.attributes_meta}
            onChange={model.onChangeAttributes}
            readOnly={!selectedEditable}
            hideHeading
            compact
          />
        </div>
      )}

      <MetaFooter
        id={annotation.id}
        source={annotation.source}
        createdAt={annotation.created_at}
        updatedAt={annotation.updated_at}
        zOrder={annotation.z_order}
      />

      <ActionBar label="2D 相机标注操作">
        <Button
          variant="ghost"
          size="xs"
          title={isLinked3D ? "已关联 3D 轨迹，请在 3D 框上修改类别" : "修改类别"}
          aria-label="修改类别"
          disabled={!selectedEditable || isLinked3D}
          onClick={model.onStartChangeClass}
          className={ACTION_ICON_CLASS}
        >
          <Icon name="tag" size={12} />
        </Button>
        <Button
          variant="ghost"
          size="xs"
          title={selectedHidden ? "显示" : "隐藏"}
          aria-label={selectedHidden ? "显示" : "隐藏"}
          aria-pressed={selectedHidden}
          disabled={readOnly}
          onClick={model.onToggleHidden}
          className={ACTION_ICON_CLASS}
        >
          <Icon name={selectedHidden ? "eyeOff" : "eye"} size={12} />
        </Button>
        <Button
          variant="ghost"
          size="xs"
          title={selectedLocked ? "解锁" : "锁定"}
          aria-label={selectedLocked ? "解锁" : "锁定"}
          aria-pressed={selectedLocked}
          disabled={readOnly}
          onClick={model.onToggleLock}
          className={ACTION_ICON_CLASS}
        >
          <Icon name={selectedLocked ? "lock" : "unlock"} size={12} />
        </Button>
        <Button
          variant="danger"
          size="xs"
          title="删除标注"
          aria-label="删除标注"
          disabled={!selectedEditable}
          onClick={model.onDelete}
          className={ACTION_ICON_CLASS}
        >
          <Icon name="trash" size={12} />
        </Button>
      </ActionBar>
    </ScrollArea>
  );
}
