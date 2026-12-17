import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { Tooltip } from "@/components/ui/Tooltip";
import { cn } from "@/lib/utils";
import type { AttributeSchema } from "@/api/projects";
import type { AnnotationResponse, PointMaskGeometry } from "@/types";
import type { SceneBox } from "../../stages/three-d/PointCloudScene";
import { PSR_GROUPS, type PsrField } from "../../stages/three-d/ThreeDWorkbench.helpers";
import { getTrackColor } from "../../stage/colors";
import { AttributeForm } from "../AttributeForm";
import { ActionBar } from "./ActionBar";
import {
  Camera2DSelectionCardContent,
  type Camera2DSelectionCardModel,
} from "./Camera2DSelectionCardContent";
import { IdentityHeader, annotationSourceKind } from "./IdentityHeader";
import { MetaFooter } from "./MetaFooter";
import { MetricGrid } from "./MetricGrid";

const BODY_CLASS = "flex min-h-0 flex-col gap-2 overflow-x-hidden overflow-y-auto px-3 pt-2.5";
const SECTION_CLASS = "border-t border-border pt-2";
const ACTION_ICON_CLASS = "size-(--sc-ctrl-h-xs) justify-center px-0 rounded-md [&_svg]:size-3";

const PSR_FIELD_SHORT_LABELS: Record<PsrField, string> = {
  cx: "X",
  cy: "Y",
  cz: "Z",
  l: "L",
  w: "W",
  h: "H",
  yaw: "Y",
  pitch: "P",
  roll: "R",
};

const PSR_FIELD_ARIA_LABELS: Record<PsrField, string> = {
  cx: "中心 X",
  cy: "中心 Y",
  cz: "中心 Z",
  l: "长度 L",
  w: "宽度 W",
  h: "高度 H",
  yaw: "偏航角 Yaw",
  pitch: "俯仰角 Pitch",
  roll: "翻滚角 Roll",
};

export type ThreeDSelectionCardModel = (
  | {
      kind: "multi-box";
      readOnly: boolean;
      selectedBoxIds: string[];
      allLocked: boolean;
      allHidden: boolean;
      onDeleteSelected: () => void;
    }
  | {
      kind: "box_3d";
      readOnly: boolean;
      box: SceneBox;
      annotation: AnnotationResponse;
      form: Record<PsrField, string>;
      selectedEditable: boolean;
      selectedPsrEditable: boolean;
      selectedLocked: boolean;
      selectedHidden: boolean;
      attributeSchema?: AttributeSchema;
      onToggleLock: () => void;
      onToggleHidden: () => void;
      onDeleteSelected: () => void;
      onFitDefault: () => void;
      onFitSize: () => void;
      onFitBottom: () => void;
      onFitYaw: () => void;
      onFlipHeading: () => void;
      onResetRotation: () => void;
      onFieldChange: (field: PsrField, value: string) => void;
      onFieldBlur: (field: PsrField) => void;
      onChangeAttributes: (attributes: Record<string, unknown>) => void;
    }
  | {
      kind: "point_mask_3d";
      readOnly: boolean;
      pointMask: PointMaskGeometry;
      annotation: AnnotationResponse;
      selectedEditable: boolean;
      selectedLocked: boolean;
      selectedHidden: boolean;
      onToggleLock: () => void;
      onToggleHidden: () => void;
      onDeletePointMask: (ann: AnnotationResponse) => void;
    }
  | Camera2DSelectionCardModel
) & {
  rightOverlayInset?: number;
};

export interface ThreeDSelectionCardContentProps {
  model: ThreeDSelectionCardModel;
  trackNumber?: number | null;
  onStartChangeClass: (annotationId: string) => void;
  onStartBatchChangeClass: () => void;
  onBatchPatchFlag: (flag: "is_locked" | "is_hidden") => void;
  onClearSelection: () => void;
  onOpenTrackWorkbench?: (trackId: string) => void;
}

function temporalRoleBadge(role: AnnotationResponse["temporal_role"]) {
  if (role === "keyframe") return { label: "关键帧", toneClass: "text-chart-emerald" };
  if (role === "derived") return { label: "派生", toneClass: "text-status-info" };
  return null;
}

export function ThreeDSelectionCardContent({
  model,
  trackNumber = null,
  onStartChangeClass,
  onStartBatchChangeClass,
  onBatchPatchFlag,
  onClearSelection,
  onOpenTrackWorkbench,
}: ThreeDSelectionCardContentProps) {
  if (model.kind === "camera_2d") {
    return <Camera2DSelectionCardContent model={model} />;
  }
  if (model.kind === "multi-box") {
    return (
      <ScrollArea className={BODY_CLASS}>
        <div className="flex flex-col gap-0.5 text-sm text-foreground">
          <span>
            已选 <b className="font-semibold tabular-nums">{model.selectedBoxIds.length}</b> 个 3D
            框
          </span>
          <span className="text-xs text-muted-foreground">操作将应用到全部选中</span>
        </div>

        <ActionBar label="3D 批量操作">
          <Button
            variant="ghost"
            size="sm"
            title="批量改类别"
            aria-label="批量改类别"
            disabled={model.readOnly}
            onClick={onStartBatchChangeClass}
          >
            <Icon name="tag" size={14} />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            title={model.allHidden ? "批量显示" : "批量隐藏"}
            aria-label={model.allHidden ? "批量显示" : "批量隐藏"}
            aria-pressed={model.allHidden}
            disabled={model.readOnly}
            onClick={() => onBatchPatchFlag("is_hidden")}
          >
            <Icon name={model.allHidden ? "eyeOff" : "eye"} size={14} />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            title={model.allLocked ? "批量解锁" : "批量锁定"}
            aria-label={model.allLocked ? "批量解锁" : "批量锁定"}
            aria-pressed={model.allLocked}
            disabled={model.readOnly}
            onClick={() => onBatchPatchFlag("is_locked")}
          >
            <Icon name={model.allLocked ? "lock" : "unlock"} size={14} />
          </Button>
          <Button
            variant="danger"
            size="sm"
            title={`删除选中 ${model.selectedBoxIds.length} 个框`}
            aria-label="批量删除"
            disabled={model.readOnly}
            onClick={model.onDeleteSelected}
          >
            <Icon name="trash" size={14} />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            title="取消选中"
            aria-label="取消选中"
            onClick={onClearSelection}
          >
            <Icon name="x" size={14} />
          </Button>
        </ActionBar>
      </ScrollArea>
    );
  }

  if (model.kind === "point_mask_3d") {
    const { annotation, pointMask, readOnly, selectedEditable, selectedLocked, selectedHidden } =
      model;
    const source = annotationSourceKind(annotation);
    const confidence = source === "manual" ? null : annotation.confidence;

    return (
      <ScrollArea className={BODY_CLASS}>
        <IdentityHeader className={annotation.class_name} source={source} confidence={confidence} />

        <MetricGrid
          metrics={[
            { label: "类型", value: "点云分割" },
            { label: "点数", value: pointMask.point_indices.length.toLocaleString() },
          ]}
        />

        <p className="m-0 text-xs text-muted-foreground">按 P 圈选加点，按住 Alt 圈选减点</p>

        <MetaFooter
          id={annotation.id}
          source={annotation.source}
          createdAt={annotation.created_at}
          updatedAt={annotation.updated_at}
          zOrder={annotation.z_order}
        />

        <ActionBar label="点云分割操作">
          <Button
            variant="ghost"
            size="xs"
            title="修改类别"
            aria-label="修改类别"
            disabled={!selectedEditable}
            onClick={() => onStartChangeClass(annotation.id)}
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
            title="删除分割"
            aria-label="删除分割"
            disabled={!selectedEditable}
            onClick={() => model.onDeletePointMask(annotation)}
            className={ACTION_ICON_CLASS}
          >
            <Icon name="trash" size={12} />
          </Button>
        </ActionBar>
      </ScrollArea>
    );
  }

  const {
    box,
    annotation,
    form,
    readOnly,
    selectedEditable,
    selectedPsrEditable,
    selectedLocked,
    selectedHidden,
    attributeSchema,
  } = model;
  const source = annotationSourceKind(annotation);
  const confidence = source === "manual" ? null : annotation.confidence;
  const roleBadge = temporalRoleBadge(annotation.temporal_role);
  const hasAttributes = Boolean(attributeSchema && (attributeSchema.fields?.length ?? 0) > 0);
  const [l, w, h] = box.size;
  const [cx, cy, cz] = box.center;

  return (
    <ScrollArea className={BODY_CLASS}>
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
          trackNumber != null || roleBadge ? (
            <span className="inline-flex shrink-0 items-center gap-1">
              {trackNumber != null && (
                <span className="font-mono text-xs leading-none font-medium text-muted-foreground">
                  #{trackNumber}
                </span>
              )}
              {roleBadge && (
                <span
                  className={cn(
                    "rounded bg-muted px-1 py-0.5 text-xs leading-none font-medium",
                    roleBadge.toneClass,
                  )}
                >
                  {roleBadge.label}
                </span>
              )}
            </span>
          ) : undefined
        }
      />

      <MetricGrid
        metrics={[
          { label: "尺寸", value: `${l.toFixed(2)}×${w.toFixed(2)}×${h.toFixed(2)} m` },
          { label: "中心", value: `${cx.toFixed(2)}, ${cy.toFixed(2)}, ${cz.toFixed(2)}` },
        ]}
      />

      {selectedPsrEditable && (
        <div className={SECTION_CLASS} data-floating-panel-no-drag>
          <div className="grid grid-cols-4 gap-1" role="group" aria-label="自动贴合">
            <Tooltip name="贴合" side="top" hotkey="Z" desc="收尺寸 + 贴地">
              <Button
                variant="default"
                size="xs"
                onClick={model.onFitDefault}
                aria-keyshortcuts="Z"
                className="w-full justify-center"
              >
                贴合
              </Button>
            </Tooltip>
            <Tooltip name="只收尺寸" side="top" hotkey="Shift+Z">
              <Button
                variant="default"
                size="xs"
                onClick={model.onFitSize}
                aria-keyshortcuts="Shift+Z"
                className="w-full justify-center"
              >
                收尺寸
              </Button>
            </Tooltip>
            <Tooltip name="只贴地" side="top" hotkey="Alt+Z">
              <Button
                variant="default"
                size="xs"
                onClick={model.onFitBottom}
                aria-keyshortcuts="Alt+Z"
                className="w-full justify-center"
              >
                贴地
              </Button>
            </Tooltip>
            <Tooltip name="朝向拟合（实验）" desc="点云稀疏时主轴可能反转 180°" side="top">
              <Button
                variant="default"
                size="xs"
                onClick={model.onFitYaw}
                className="w-full justify-center"
              >
                朝向
              </Button>
            </Tooltip>
          </div>
        </div>
      )}

      <div className={cn(SECTION_CLASS, "flex flex-col gap-2")} data-floating-panel-no-drag>
        {PSR_GROUPS.map((g) => (
          <div key={g.label} className="flex flex-col gap-1">
            <div className="flex items-center justify-between gap-1.5">
              <span className="text-xs font-medium text-muted-foreground">{g.label}</span>
              {g.reset && selectedPsrEditable && (
                <div className="flex items-center gap-1">
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={model.onFlipHeading}
                    title="将朝向翻转 180° (Shift+F)"
                  >
                    翻转 180°
                  </Button>
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={model.onResetRotation}
                    title="把偏航/俯仰/翻滚全部归零"
                  >
                    归零
                  </Button>
                </div>
              )}
            </div>
            <div className="grid grid-cols-3 gap-1.5">
              {g.keys.map((k) => (
                <label
                  key={k}
                  className="flex min-w-0 items-center gap-1 rounded-sm border border-border bg-background px-1.5 focus-within:border-strong"
                >
                  <span className="shrink-0 font-mono text-xs leading-none text-muted-foreground">
                    {PSR_FIELD_SHORT_LABELS[k]}
                  </span>
                  <input
                    type="number"
                    step={g.step}
                    min={g.min}
                    value={form[k]}
                    aria-label={PSR_FIELD_ARIA_LABELS[k]}
                    disabled={!selectedPsrEditable}
                    onChange={(event) => model.onFieldChange(k, event.target.value)}
                    onBlur={() => model.onFieldBlur(k)}
                    className="h-(--sc-ctrl-h-xs) min-w-0 flex-1 appearance-none border-0 bg-transparent p-0 font-mono text-xs tabular-nums text-foreground outline-none disabled:cursor-not-allowed disabled:text-muted-foreground"
                  />
                </label>
              ))}
            </div>
          </div>
        ))}
      </div>

      {hasAttributes && attributeSchema && (
        <div className={SECTION_CLASS} data-floating-panel-no-drag>
          <AttributeForm
            schema={attributeSchema}
            className={annotation.class_name}
            attributes={annotation.attributes ?? {}}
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

      <ActionBar label="3D 框操作">
        {annotation.track_id && onOpenTrackWorkbench && !readOnly && (
          <Button
            variant="ghost"
            size="xs"
            title="打开轨迹操作面板"
            onClick={() => onOpenTrackWorkbench(annotation.track_id!)}
          >
            <Icon name="layers" size={12} />
            轨迹操作…
          </Button>
        )}
        <Button
          variant="ghost"
          size="xs"
          title="修改类别"
          aria-label="修改类别"
          disabled={!selectedEditable}
          onClick={() => onStartChangeClass(annotation.id)}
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
          onClick={model.onDeleteSelected}
          className={ACTION_ICON_CLASS}
        >
          <Icon name="trash" size={12} />
        </Button>
      </ActionBar>
    </ScrollArea>
  );
}
