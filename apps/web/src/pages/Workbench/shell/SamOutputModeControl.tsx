import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control";
import type { TextOutputMode } from "../state/useInteractiveAI";

const OUTPUT_MODES: readonly TextOutputMode[] = ["box", "mask", "both"];
const OUTPUT_MODE_LABELS: Record<TextOutputMode, string> = {
  box: "□ 框",
  mask: "○ 掩膜",
  both: "⊕ 全部",
};

export interface SamOutputModeControlProps {
  value: TextOutputMode;
  onChange: (mode: TextOutputMode) => void;
}

export default function SamOutputModeControl({ value, onChange }: SamOutputModeControlProps) {
  return (
    <SegmentedControl
      aria-label="输出形态"
      value={value}
      onValueChange={(next) => {
        if (next) onChange(next as TextOutputMode);
      }}
      className="inline-flex w-fit rounded-md border border-border bg-background p-0.5"
    >
      {OUTPUT_MODES.map((mode) => (
        <SegmentedControlItem
          key={mode}
          value={mode}
          className="cursor-pointer rounded-sm px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground data-checked:bg-primary data-checked:text-primary-foreground"
        >
          {OUTPUT_MODE_LABELS[mode]}
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
  );
}
