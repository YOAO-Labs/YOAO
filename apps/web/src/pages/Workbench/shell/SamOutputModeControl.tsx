import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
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
    >
      {OUTPUT_MODES.map((mode) => (
        <SegmentedControlItem key={mode} value={mode} className="h-7">
          {OUTPUT_MODE_LABELS[mode]}
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
  );
}
