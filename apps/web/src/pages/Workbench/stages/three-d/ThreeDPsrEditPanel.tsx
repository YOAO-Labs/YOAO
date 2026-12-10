import type { ComponentProps, PointerEventHandler, ReactNode, Ref } from "react";
import type { useAnnotations } from "@/hooks/useTasks";
import type { PointMaskGeometry } from "@/types";

type TaskAnnotation = NonNullable<ReturnType<typeof useAnnotations>["data"]>[number];
import { Icon } from "@/components/ui/Icon";
import { Tooltip } from "@/components/ui/Tooltip";
import { AttributeForm } from "../../shell/AttributeForm";
import type { SceneBox } from "./PointCloudScene";
import { PSR_GROUPS, type PsrField } from "./ThreeDWorkbench.helpers";

const BTN =
  "appearance-none px-2.5 py-1 rounded-sm border border-border bg-background text-foreground cursor-pointer text-sm hover:border-strong hover:text-foreground disabled:text-muted-foreground/65 disabled:cursor-not-allowed disabled:opacity-65";
const FIT_GROUP =
  "grid grid-cols-2 items-center gap-1.5 py-1.5 border-y border-border [&_button]:w-full [&_button]:px-1.5 [&_button]:py-1";
const EDIT_HEADER = "flex flex-col gap-1 cursor-grab";
const DRAG_HINT = "shrink-0 text-muted-foreground";
const ICON_BTN =
  "shrink-0 inline-flex items-center justify-center px-1 py-0.5 rounded-sm border border-border bg-background text-muted-foreground cursor-pointer hover:border-strong hover:text-foreground";
const EDIT_SUMMARY = "text-xs text-muted-foreground";
const EDIT_BODY = "flex flex-col gap-1.5";
const EDIT_TITLE = "flex items-center justify-between gap-1.5 text-sm font-semibold";
const CLASS_SELECT =
  "appearance-none flex-1 min-w-0 px-1.5 py-0.5 rounded-sm border border-border bg-background text-foreground text-sm";
const LOCK_BTN =
  "appearance-none shrink-0 px-2 py-0.5 rounded-sm border border-border bg-background text-muted-foreground cursor-pointer text-sm hover:border-strong hover:text-foreground";
const LOCK_BTN_ON =
  "border-strong! bg-selected! text-foreground! shadow-[inset_0_-2px_0_var(--sc-foreground)]";
const EDIT_GROUP_LABEL = "mt-1 text-muted-foreground";
const EDIT_GROUP_LABEL_ROW = "flex items-center justify-between gap-1.5";
const RESET_BTN =
  "appearance-none shrink-0 px-2 py-px rounded-sm border border-border bg-background text-muted-foreground cursor-pointer text-sm hover:border-strong hover:text-foreground";
const EDIT_ROW =
  "flex gap-1.5 [&_input]:flex-1 [&_input]:min-w-0 [&_input]:px-1.5 [&_input]:py-1 [&_input]:rounded-sm [&_input]:border [&_input]:border-border [&_input]:bg-background [&_input]:text-foreground [&_input]:text-sm";
const DELETE_BTN =
  "appearance-none mt-1.5 px-2.5 py-1 rounded-sm border border-status-danger bg-transparent text-status-danger cursor-pointer text-sm hover:bg-status-danger-soft";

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

export interface ThreeDPsrEditPanelProps {
  editPanelRef: Ref<HTMLDivElement>;
  editPanelClass: string;
  petLinked: boolean;
  psrDragging: boolean;
  psrExpanded: boolean;
  onPsrHeaderPointerDown: PointerEventHandler<HTMLDivElement>;
  onTogglePsrExpanded: () => void;
  renderPsrPanel: (panel: ReactNode) => ReactNode;
  readOnly: boolean;
  selectedBox: SceneBox | null;
  selectedPointMask: PointMaskGeometry | null;
  selectedAnn: TaskAnnotation | null;
  form: Record<PsrField, string> | null;
  boxClasses: string[];
  pointMaskClasses: string[];
  selectedClass: string | null;
  selectedEditable: boolean;
  selectedPsrEditable: boolean;
  selectedPointMaskEditable: boolean;
  selectedLocked: boolean;
  selectedBoxIds: string[];
  multiBoxSelected: boolean;
  boxAttributeSchema: ComponentProps<typeof AttributeForm>["schema"];
  onChangeClass: (cls: string) => void;
  onToggleLock: () => void;
  onDeleteSelected: () => void;
  onDeletePointMask: (ann: TaskAnnotation) => void;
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

export function ThreeDPsrEditPanel({
  editPanelRef,
  editPanelClass,
  petLinked,
  psrDragging,
  psrExpanded,
  onPsrHeaderPointerDown,
  onTogglePsrExpanded,
  renderPsrPanel,
  readOnly,
  selectedBox,
  selectedPointMask,
  selectedAnn,
  form,
  boxClasses,
  pointMaskClasses,
  selectedClass,
  selectedEditable,
  selectedPsrEditable,
  selectedPointMaskEditable,
  selectedLocked,
  selectedBoxIds,
  multiBoxSelected,
  boxAttributeSchema,
  onChangeClass,
  onToggleLock,
  onDeleteSelected,
  onDeletePointMask,
  onFitDefault,
  onFitSize,
  onFitBottom,
  onFitYaw,
  onFlipHeading,
  onResetRotation,
  onFieldChange,
  onFieldBlur,
  onChangeAttributes,
}: ThreeDPsrEditPanelProps) {
  return (
    <>
      {selectedBox &&
        form &&
        renderPsrPanel(
          <div
            ref={editPanelRef}
            className={editPanelClass}
            data-testid="three-d-selection-panel"
            data-pet-linked={petLinked || undefined}
          >
            <div
              className={psrDragging ? `${EDIT_HEADER} !cursor-grabbing` : EDIT_HEADER}
              onPointerDown={onPsrHeaderPointerDown}
              data-testid="three-d-selection-panel-handle"
            >
              <div className={EDIT_TITLE}>
                <Icon name="move" size={12} className={DRAG_HINT} />
                {boxClasses.length > 0 ? (
                  <select
                    className={CLASS_SELECT}
                    value={selectedClass ?? ""}
                    aria-label="框类别"
                    disabled={!selectedEditable}
                    onChange={(e) => onChangeClass(e.target.value)}
                  >
                    {selectedClass && !boxClasses.includes(selectedClass) && (
                      <option value={selectedClass}>{selectedClass}</option>
                    )}
                    {boxClasses.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span>3D 框 · {selectedClass ?? ""}</span>
                )}
                {!readOnly && (
                  <button
                    type="button"
                    className={selectedLocked ? `${LOCK_BTN} ${LOCK_BTN_ON}` : LOCK_BTN}
                    aria-pressed={selectedLocked}
                    onClick={onToggleLock}
                  >
                    {selectedLocked ? "已锁定" : "锁定"}
                  </button>
                )}
                {!readOnly && selectedBoxIds.length > 0 && (
                  <button
                    type="button"
                    className={ICON_BTN}
                    onClick={onDeleteSelected}
                    aria-label={
                      multiBoxSelected ? `删除选中 ${selectedBoxIds.length} 个框` : "删除框"
                    }
                    title={multiBoxSelected ? `删除选中 ${selectedBoxIds.length} 个框` : "删除框"}
                  >
                    <Icon name="trash" size={14} />
                  </button>
                )}
                <button
                  type="button"
                  className={ICON_BTN}
                  onClick={onTogglePsrExpanded}
                  aria-expanded={psrExpanded}
                  aria-label={psrExpanded ? "收起详情" : "展开详情"}
                  title={psrExpanded ? "收起" : "展开"}
                >
                  <Icon name={psrExpanded ? "chevUp" : "chevDown"} size={14} />
                </button>
              </div>
              <div className={EDIT_SUMMARY}>
                {multiBoxSelected
                  ? `${selectedBoxIds.length} 个框已选中`
                  : `尺寸 ${selectedBox.size.map((n) => n.toFixed(2)).join(" × ")} m`}
              </div>
            </div>
            {psrExpanded && (
              <div className={EDIT_BODY}>
                <div className={EDIT_GROUP_LABEL}>
                  {readOnly
                    ? "只读 · 锁定 / 审阅态"
                    : multiBoxSelected
                      ? `${selectedBoxIds.length} 个框已选中 · 可批量改类 / 删除`
                      : selectedLocked
                        ? "已锁定 · 点「已锁定」解锁后可编辑"
                        : "拖 gizmo 或改数值 · G 平移 / R 转 / T 缩放"}
                </div>
                {selectedPsrEditable && (
                  <div className={FIT_GROUP} role="group" aria-label="自动贴合">
                    <Tooltip name="贴合" side="top" hotkey="Q" desc="收尺寸 + 贴地">
                      <button
                        type="button"
                        className={BTN}
                        onClick={onFitDefault}
                        aria-keyshortcuts="Q"
                      >
                        贴合
                      </button>
                    </Tooltip>
                    <Tooltip name="只收尺寸" side="top" hotkey="Shift+Q">
                      <button
                        type="button"
                        className={BTN}
                        onClick={onFitSize}
                        aria-keyshortcuts="Shift+Q"
                      >
                        收尺寸
                      </button>
                    </Tooltip>
                    <Tooltip name="只贴地" side="top" hotkey="Alt+Q">
                      <button
                        type="button"
                        className={BTN}
                        onClick={onFitBottom}
                        aria-keyshortcuts="Alt+Q"
                      >
                        贴地
                      </button>
                    </Tooltip>
                    <Tooltip name="朝向拟合（实验）" desc="点云稀疏时主轴可能反转 180°" side="top">
                      <button type="button" className={BTN} onClick={onFitYaw}>
                        朝向
                      </button>
                    </Tooltip>
                  </div>
                )}
                {PSR_GROUPS.map((g) => (
                  <div key={g.label}>
                    <div className={EDIT_GROUP_LABEL_ROW}>
                      <span className={EDIT_GROUP_LABEL}>{g.label}</span>
                      {g.reset && selectedPsrEditable && (
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            className={RESET_BTN}
                            onClick={onFlipHeading}
                            title="将朝向翻转 180° (Shift+F)"
                          >
                            翻转 180°
                          </button>
                          <button
                            type="button"
                            className={RESET_BTN}
                            onClick={onResetRotation}
                            title="把偏航/俯仰/翻滚全部归零"
                          >
                            归零
                          </button>
                        </div>
                      )}
                    </div>
                    <div className={EDIT_ROW}>
                      {g.keys.map((k) => (
                        <input
                          key={k}
                          type="number"
                          step={g.step}
                          min={g.min}
                          value={form[k]}
                          aria-label={PSR_FIELD_ARIA_LABELS[k]}
                          disabled={!selectedPsrEditable}
                          onChange={(e) => onFieldChange(k, e.target.value)}
                          onBlur={() => onFieldBlur(k)}
                        />
                      ))}
                    </div>
                  </div>
                ))}
                {!multiBoxSelected && (
                  <AttributeForm
                    schema={boxAttributeSchema}
                    className={selectedClass ?? ""}
                    attributes={selectedAnn?.attributes ?? {}}
                    readOnly={!selectedEditable}
                    onChange={onChangeAttributes}
                  />
                )}
              </div>
            )}
          </div>,
        )}

      {selectedPointMask &&
        selectedAnn &&
        renderPsrPanel(
          <div
            ref={editPanelRef}
            className={editPanelClass}
            data-testid="three-d-selection-panel"
            data-pet-linked={petLinked || undefined}
          >
            <div
              className={
                petLinked
                  ? psrDragging
                    ? `${EDIT_TITLE} cursor-grabbing`
                    : `${EDIT_TITLE} cursor-grab`
                  : EDIT_TITLE
              }
              onPointerDown={petLinked ? onPsrHeaderPointerDown : undefined}
              data-testid={petLinked ? "three-d-selection-panel-handle" : undefined}
            >
              {petLinked && <Icon name="move" size={12} className={DRAG_HINT} />}
              {pointMaskClasses.length > 0 ? (
                <select
                  className={CLASS_SELECT}
                  value={selectedClass ?? ""}
                  aria-label="分割类别"
                  disabled={!selectedPointMaskEditable}
                  onChange={(e) => onChangeClass(e.target.value)}
                >
                  {selectedClass && !pointMaskClasses.includes(selectedClass) && (
                    <option value={selectedClass}>{selectedClass}</option>
                  )}
                  {pointMaskClasses.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              ) : (
                <span>点云分割 · {selectedClass ?? ""}</span>
              )}
              {!readOnly && (
                <button
                  type="button"
                  className={selectedLocked ? `${LOCK_BTN} ${LOCK_BTN_ON}` : LOCK_BTN}
                  aria-pressed={selectedLocked}
                  onClick={onToggleLock}
                >
                  {selectedLocked ? "已锁定" : "锁定"}
                </button>
              )}
            </div>
            <div className={EDIT_GROUP_LABEL}>
              {selectedPointMask.point_indices.length.toLocaleString()} 点 · P 后圈选加点,Alt
              圈选减点
            </div>
            {!readOnly && selectedPointMaskEditable && (
              <button
                type="button"
                className={DELETE_BTN}
                onClick={() => onDeletePointMask(selectedAnn)}
              >
                删除分割
              </button>
            )}
          </div>,
        )}
    </>
  );
}
