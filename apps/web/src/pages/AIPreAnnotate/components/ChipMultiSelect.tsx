import {
  Combobox,
  ComboboxChip,
  ComboboxChipRemove,
  ComboboxChips,
  ComboboxClear,
  ComboboxContent,
  ComboboxCreate,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxItemIndicator,
  ComboboxLabel,
  ComboboxList,
  ComboboxTrigger,
} from "@ui-sdk/react/combobox";
import type { ReactNode } from "react";

import { Icon } from "@/components/ui/Icon";
import styles from "./ProjectDetailPanel.module.css";

export function ChipMultiSelect({
  label,
  options,
  selected,
  onChange,
  conflictKeys,
  emptyHint,
  createPlaceholder,
}: {
  label: ReactNode;
  options: Array<{ value: string; label: string }>;
  selected: Set<string>;
  onChange: (next: Set<string>) => void;
  conflictKeys?: Set<string>;
  emptyHint?: string;
  createPlaceholder?: string;
}) {
  if (!options.length && !selected.size && !createPlaceholder) {
    return (
      <>
        <span className={styles.fieldLabel}>{label}</span>
        <span className={styles.mutedText}>{emptyHint ?? "无可选项"}</span>
      </>
    );
  }

  const labels = new Map(options.map((option) => [option.value, option.label]));
  const values = Array.from(selected);
  if (createPlaceholder) {
    for (const value of values) {
      if (!labels.has(value)) labels.set(value, value);
    }
  }
  return (
    <Combobox
      multiple
      value={values}
      onValueChange={(next) => onChange(new Set(next))}
      itemToLabel={(value) => labels.get(value) ?? value}
      announcement={(change) =>
        change.type === "removed" ? `已移除${change.label}` : `${change.count} 个选项`
      }
    >
      <ComboboxLabel className={styles.fieldLabel}>{label}</ComboboxLabel>
      <div className={styles.choiceField}>
        <ComboboxChips className={styles.choiceChips}>
          {values.map((value) => {
            const text = labels.get(value) ?? value;
            const conflict = conflictKeys?.has(value);
            return (
              <ComboboxChip
                key={value}
                value={value}
                className={`${styles.aliasChip} ${conflict ? styles.aliasChipConflict : styles.aliasChipActive}`}
                title={conflict ? `属性键 ${value} 与其它并行阶段冲突` : text}
              >
                {conflict && <Icon name="warning" size={12} />}
                {text}
                <ComboboxChipRemove className={styles.choiceIcon} aria-label={`移除${text}`}>
                  <Icon name="x" size={12} />
                </ComboboxChipRemove>
              </ComboboxChip>
            );
          })}
          <ComboboxInput
            className={styles.choiceInput}
            placeholder={createPlaceholder ?? "搜索选项"}
          />
        </ComboboxChips>
        <ComboboxTrigger className={styles.choiceIcon} aria-label="显示选项">
          <Icon name="chevDown" size={14} />
        </ComboboxTrigger>
        <ComboboxClear className={styles.refillButton}>清空</ComboboxClear>
      </div>
      <ComboboxContent className={styles.choicePopup} sideOffset={4}>
        <ComboboxList>
          {Array.from(labels, ([value, text]) => (
            <ComboboxItem
              key={value}
              value={value}
              label={text}
              keywords={[value]}
              className={styles.comboOption}
            >
              {text}
              <ComboboxItemIndicator>
                <Icon name="check" size={12} />
              </ComboboxItemIndicator>
            </ComboboxItem>
          ))}
          {createPlaceholder && (
            <ComboboxCreate
              className={styles.comboOption}
              onCreate={(query) => {
                const value = query.trim();
                if (value) onChange(new Set(selected).add(value));
              }}
            >
              {({ query }) => `添加“${query.trim()}”`}
            </ComboboxCreate>
          )}
        </ComboboxList>
        <ComboboxEmpty className={styles.mutedText}>无匹配选项</ComboboxEmpty>
      </ComboboxContent>
    </Combobox>
  );
}
