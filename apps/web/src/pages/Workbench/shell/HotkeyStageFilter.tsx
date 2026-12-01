import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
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
      className="w-full"
    >
      <SegmentedControlItem value="current" aria-label={currentLabel} className="flex-1 gap-0 px-2">
        {"当前工作台（"}
        <span className={`font-medium ${stageTextClass}`}>{HOTKEY_STAGE_LABEL[currentStage]}</span>
        {"）"}
      </SegmentedControlItem>
      <SegmentedControlItem value="all" aria-label="全部类型" className="flex-1 px-2">
        全部类型
      </SegmentedControlItem>
    </SegmentedControl>
  );
}
