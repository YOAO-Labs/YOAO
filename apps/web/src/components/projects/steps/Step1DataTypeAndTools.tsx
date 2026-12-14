import { useId } from "react";
import { clsx } from "clsx";
import { Icon } from "@/components/ui/Icon";
import { StaticToolIcon } from "@/components/ui/WorkbenchToolIcon";
import {
  PROJECT_DATA_TYPES,
  isThreeDToolUnit,
  orderedToolUnitsForDataType,
  toolUnitDisplayLabel,
  type ProjectDataTypeSpec,
  type ToolUnitGroupSpec,
  type ToolUnitId,
} from "@/constants/toolUnits";
import { defaultUnitBindings, type FormState } from "../CreateProjectWizard";
import styles from "../CreateProjectWizard.module.css";

export function Step1DataTypeAndTools({
  form,
  setForm,
  nameValid,
  dueValid,
}: {
  form: FormState;
  setForm: React.Dispatch<React.SetStateAction<FormState>>;
  nameValid: boolean;
  dueValid: boolean;
}) {
  const nameId = useId();
  const dueId = useId();
  const dataTypeId = useId();
  const nameErrorId = `${nameId}-error`;
  const dueErrorId = `${dueId}-error`;

  function selectDataType(type: ProjectDataTypeSpec) {
    setForm((s) => {
      const next = defaultUnitBindings(type.legacyTypeKey);
      const keepPrevEnabled = s.dataType === type.id;
      for (const k of Object.keys(next) as ToolUnitId[]) {
        const prev = s.unitBindings[k];
        if (prev) {
          next[k] = {
            ...next[k]!,
            classRows: prev.classRows,
            attributeFields: prev.attributeFields,
            enabled: keepPrevEnabled ? prev.enabled : next[k]!.enabled,
            videoModes: keepPrevEnabled ? prev.videoModes : undefined,
          };
        }
      }
      const ordered = orderedToolUnitsForDataType(type.id);
      const stillEnabled = ordered.find((g) => next[g.id]?.enabled)?.id;
      return {
        ...s,
        dataType: type.id,
        typeKey: type.legacyTypeKey,
        unitBindings: next,
        activeUnit: stillEnabled ?? ordered[0]?.id ?? "bbox",
        sceneMode: type.id === "video" ? false : s.sceneMode,
        splitStrategy:
          type.id === "video" && s.splitStrategy === "by_scene" ? "none" : s.splitStrategy,
      };
    });
  }

  const orderedUnits = orderedToolUnitsForDataType(form.dataType);
  const threeDUnits =
    form.dataType === "lidar" ? orderedUnits.filter((g) => isThreeDToolUnit(g.id)) : [];
  const twoDUnits =
    form.dataType === "lidar" ? orderedUnits.filter((g) => !isThreeDToolUnit(g.id)) : orderedUnits;

  const renderUnitChip = (g: ToolUnitGroupSpec) => {
    const binding = form.unitBindings[g.id];
    if (!binding) return null;
    const disabled = !g.available;
    const label = toolUnitDisplayLabel(g.id, g.label, form.dataType);
    const hint = form.dataType === "lidar" && g.id === "region" ? "2D 相机多边形矢量标注" : g.hint;
    return (
      <label
        key={g.id}
        className={clsx(
          styles.unitChip,
          binding.enabled && styles.unitChipActive,
          disabled && styles.unitChipDisabled,
        )}
        title={disabled ? "本版未实现, 后续版本上线" : hint}
      >
        <input
          type="checkbox"
          checked={!!binding.enabled}
          disabled={disabled}
          onChange={(e) =>
            setForm((s) => ({
              ...s,
              unitBindings: {
                ...s.unitBindings,
                [g.id]: {
                  ...s.unitBindings[g.id]!,
                  enabled: e.target.checked,
                },
              },
            }))
          }
        />
        <StaticToolIcon id={g.icon} size={16} />
        <div className={styles.unitChipBody}>
          <span className={styles.unitChipLabel}>{label}</span>
          <span className={styles.unitChipHint}>{hint}</span>
        </div>
      </label>
    );
  };

  return (
    <div className={styles.formStackLarge}>
      <div>
        <label className={styles.label} htmlFor={nameId}>
          项目名称
        </label>
        <input
          id={nameId}
          aria-invalid={!nameValid || undefined}
          aria-describedby={!nameValid ? nameErrorId : undefined}
          value={form.name}
          onChange={(e) => setForm((s) => ({ ...s, name: e.target.value }))}
          placeholder="如:智能门店货架商品检测"
          maxLength={60}
          className={styles.input}
        />
        {!nameValid && (
          <div id={nameErrorId} className={styles.fieldError}>
            名称需 2-60 字符
          </div>
        )}
      </div>

      <fieldset role="radiogroup" className={styles.typeGroup}>
        <legend className={styles.label}>数据类型</legend>
        <div className={styles.typeGrid}>
          {PROJECT_DATA_TYPES.map((type) => (
            <label key={type.id} className={styles.typeOption}>
              <input
                type="radio"
                name={dataTypeId}
                value={type.id}
                aria-label={type.label}
                aria-describedby={`${dataTypeId}-${type.id}-hint`}
                checked={form.dataType === type.id}
                onChange={() => selectDataType(type)}
              />
              <span className={styles.typeBody}>
                <span className={styles.typeLabel}>{type.label}</span>
                <span id={`${dataTypeId}-${type.id}-hint`} className={styles.typeHint}>
                  {type.hint}
                </span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      {form.dataType !== "video" && (
        <label className={styles.unitChip}>
          <input
            type="checkbox"
            checked={form.sceneMode}
            onChange={(e) =>
              setForm((s) => ({
                ...s,
                sceneMode: e.target.checked,
                splitStrategy: e.target.checked
                  ? "by_scene"
                  : s.splitStrategy === "by_scene"
                    ? "none"
                    : s.splitStrategy,
              }))
            }
          />
          <Icon name="layers" size={12} />
          <div className={styles.unitChipBody}>
            <span className={styles.unitChipLabel}>scene 模式</span>
            <span className={styles.unitChipHint}>
              {form.dataType === "lidar"
                ? "按场景关联和分包。开启后可在「类别」步骤为各工具配置单帧或轨迹标注。"
                : "时序数据按 scene 关联、分包和连续标注"}
            </span>
          </div>
        </label>
      )}

      <div>
        <label className={styles.label}>
          工具集{" "}
          <span className={styles.labelNote}>
            （勾选本项目要用的工具单位，每个单位有独立的类别与属性）
          </span>
        </label>
        {form.dataType === "lidar" ? (
          <div className="flex flex-col gap-3">
            <div>
              <div className="mb-1.5 text-xs font-medium text-muted-foreground">3D 点云工具</div>
              <div className={styles.unitChipGrid}>{threeDUnits.map(renderUnitChip)}</div>
            </div>
            <div className="border-t border-border pt-3">
              <div className="mb-1.5 text-xs font-medium text-muted-foreground">
                2D 相机矢量工具（可选）
              </div>
              <div className={styles.unitChipGrid}>{twoDUnits.map(renderUnitChip)}</div>
            </div>
          </div>
        ) : (
          <div className={styles.unitChipGrid}>{twoDUnits.map(renderUnitChip)}</div>
        )}
      </div>

      <div>
        <label className={styles.label} htmlFor={dueId}>
          截止日期（可空）
        </label>
        <input
          id={dueId}
          aria-invalid={!dueValid || undefined}
          aria-describedby={!dueValid ? dueErrorId : undefined}
          type="date"
          value={form.dueDate}
          onChange={(e) => setForm((s) => ({ ...s, dueDate: e.target.value }))}
          className={styles.input}
        />
        {!dueValid && (
          <div id={dueErrorId} className={styles.fieldError}>
            截止日期不能早于今天
          </div>
        )}
      </div>
    </div>
  );
}
