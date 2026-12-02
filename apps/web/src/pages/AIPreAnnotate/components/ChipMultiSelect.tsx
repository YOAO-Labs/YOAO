import { lazy, Suspense, type ReactNode } from "react";

import styles from "./ProjectDetailPanel.module.css";

const ChipMultiSelectControl = lazy(() => import("./ChipMultiSelectControl"));

export type ChipMultiSelectProps = {
  label: ReactNode;
  options: Array<{ value: string; label: string }>;
  selected: Set<string>;
  onChange: (next: Set<string>) => void;
  conflictKeys?: Set<string>;
  emptyHint?: string;
  createPlaceholder?: string;
};

export function ChipMultiSelect(props: ChipMultiSelectProps) {
  const label = <span className={styles.fieldLabel}>{props.label}</span>;
  if (!props.options.length && !props.selected.size && !props.createPlaceholder) {
    return (
      <>
        {label}
        <span className={styles.mutedText}>{props.emptyHint ?? "无可选项"}</span>
      </>
    );
  }

  return (
    <Suspense
      fallback={
        <>
          {label}
          <span role="status" className={styles.mutedText}>
            正在加载选项…
          </span>
        </>
      }
    >
      <ChipMultiSelectControl {...props} />
    </Suspense>
  );
}
