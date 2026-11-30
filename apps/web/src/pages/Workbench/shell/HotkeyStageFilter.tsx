import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control";
import { HOTKEY_STAGE_LABEL, type HotkeyStage } from "../state/hotkeys";

export interface HotkeyStageFilterProps {
  stageFilter: "current" | "all";
  currentStage: HotkeyStage;
  stageTextClass: string;
  onChange: (next: "current" | "all") => void;
}

export default function HotkeyStageFilter({
  stageFilter,
  currentStage,
  stageTextClass,
  onChange,
}: HotkeyStageFilterProps) {
  const currentLabel = `当前工作台（${HOTKEY_STAGE_LABEL[currentStage]}）`;
  return (
    <SegmentedControl
      aria-label="工作台类型"
      value={stageFilter}
      onValueChange={(next) => {
        if (next === "current" || next === "all") onChange(next);
      }}
      className="flex rounded-md border border-border p-0.5 text-xs"
    >
      <SegmentedControlItem
        value="current"
        aria-label={currentLabel}
        className={`flex-1 cursor-pointer rounded-[4px] px-2 py-1 transition-none ${
          stageFilter === "current"
            ? "bg-card font-medium text-foreground shadow-none"
            : "text-muted-foreground hover:text-foreground"
        }`}
      >
        {"当前工作台（"}
        <span className={`font-medium ${stageTextClass}`}>{HOTKEY_STAGE_LABEL[currentStage]}</span>
        {"）"}
      </SegmentedControlItem>
      <SegmentedControlItem
        value="all"
        aria-label="全部类型"
        className={`flex-1 cursor-pointer rounded-[4px] px-2 py-1 transition-none ${
          stageFilter === "all"
            ? "bg-card font-medium text-foreground shadow-none"
            : "text-muted-foreground hover:text-foreground"
        }`}
      >
        全部类型
      </SegmentedControlItem>
    </SegmentedControl>
  );
}
