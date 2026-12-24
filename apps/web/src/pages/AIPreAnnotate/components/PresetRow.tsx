import { useId, useState } from "react";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { InfoHint } from "@/components/ui/InfoHint";
import { NativeSelect } from "@/components/ui/NativeSelect";
import { confirmDialog } from "@/components/ui/decisionDialog";
import type { AiParamPreset } from "../utils/useAiParamPresets";
import styles from "./ProjectDetailPanel.module.css";

export type PresetRowVariant = "field" | "header-inline";

interface Props {
  presets: AiParamPreset[];
  onApply: (preset: AiParamPreset) => void;
  onSave: (name: string) => void;
  onRemove: (id: string) => void;
  disabled?: boolean;
  variant?: PresetRowVariant;
}

export function PresetRow({
  presets,
  onApply,
  onSave,
  onRemove,
  disabled,
  variant = "field",
}: Props) {
  const selectId = useId();
  const [selectedId, setSelectedId] = useState<string>("");
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");

  const selected = presets.find((p) => p.id === selectedId) ?? null;

  const commitSave = () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    onSave(trimmed);
    setName("");
    setNaming(false);
  };

  const handleRemove = async () => {
    if (!selected) return;
    const confirmed = await confirmDialog({
      tone: "danger",
      title: `删除参数预设「${selected.name}」`,
      description: "删除后将无法恢复该参数预设，不影响已保存的编排或历史预测结果。",
      confirmLabel: "删除预设",
    });
    if (!confirmed) return;
    onRemove(selected.id);
    setSelectedId("");
  };

  const controls = (
    <div className={styles.presetRow}>
      <NativeSelect
        id={selectId}
        size="sm"
        aria-label={variant === "header-inline" ? "参数预设" : undefined}
        wrapperClassName={variant === "header-inline" ? "min-w-36" : "min-w-40"}
        value={selected?.id ?? ""}
        disabled={disabled || presets.length === 0}
        onChange={(e) => {
          const id = e.target.value;
          setSelectedId(id);
          const p = presets.find((x) => x.id === id);
          if (p) onApply(p);
        }}
      >
        <option value="" disabled hidden>
          {presets.length === 0 ? "暂无预设" : "选择预设…"}
        </option>
        {presets.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </NativeSelect>

      {naming ? (
        <>
          <input
            className={styles.presetNameInput}
            aria-label="新预设名称"
            value={name}
            autoFocus
            placeholder="例如 高召回阈值"
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitSave();
              if (e.key === "Escape") {
                setNaming(false);
                setName("");
              }
            }}
          />
          <Button
            type="button"
            size="sm"
            variant="default"
            disabled={!name.trim()}
            onClick={commitSave}
          >
            保存预设
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => {
              setNaming(false);
              setName("");
            }}
          >
            取消
          </Button>
        </>
      ) : (
        <>
          <Button
            type="button"
            size="sm"
            variant="default"
            disabled={disabled}
            onClick={() => setNaming(true)}
            title="将当前模型变体和参数存为预设"
          >
            <Icon name="plus" size={14} />
            存为预设
          </Button>
          {selected && (
            <Button
              type="button"
              size="sm"
              variant="danger"
              onClick={() => void handleRemove()}
              title={`删除预设「${selected.name}」`}
            >
              <Icon name="trash" size={14} />
              删除预设
            </Button>
          )}
        </>
      )}
    </div>
  );

  if (variant === "header-inline") {
    return controls;
  }

  return (
    <div className={styles.field}>
      <div className={styles.fieldHeader}>
        <label className={styles.fieldLabel} htmlFor={selectId}>
          参数预设
        </label>
        <InfoHint
          kind="help"
          label="参数预设说明"
          content="包含模型变体和参数，按模型服务与任务保存。"
          className="size-5"
        />
      </div>
      {controls}
    </div>
  );
}
