import { Tabs, TabsTab } from "@ui-sdk/react/tabs";
import { TabsList } from "@/components/shadcn/ui/tabs";
import { Badge } from "@/components/ui/Badge";
import { StaticToolIcon } from "@/components/ui/WorkbenchToolIcon";
import {
  isThreeDToolUnit,
  orderedToolUnitsForDataType,
  toolUnitDisplayLabel,
  type ProjectDataType,
  type ToolUnitId,
} from "@/constants/toolUnits";
import type { UnitBindingMap } from "./useProjectToolBindings";

interface Props {
  bindings: UnitBindingMap;
  activeUnit: ToolUnitId;
  onSelect: (unit: ToolUnitId) => void;
  dataType?: ProjectDataType;
  allowToggle?: boolean;
  onToggle?: (unit: ToolUnitId, enabled: boolean) => void;
}

export function ToolUnitTabs({
  bindings,
  activeUnit,
  onSelect,
  dataType,
  allowToggle = false,
  onToggle,
}: Props) {
  const visible = orderedToolUnitsForDataType(dataType).filter((g) => bindings[g.id] !== undefined);
  const firstTwoDIndex =
    dataType === "lidar" ? visible.findIndex((g) => !isThreeDToolUnit(g.id)) : -1;
  return (
    <Tabs
      value={activeUnit}
      onValueChange={(next) => onSelect(next as ToolUnitId)}
      activation="manual"
    >
      <TabsList aria-label="工具单位">
        {visible.map((g, idx) => {
          const ub = bindings[g.id];
          const enabled = !!ub?.enabled;
          const label = toolUnitDisplayLabel(g.id, g.label, dataType);
          const count = ub?.classRows.length ?? 0;
          const showGroupDivider = firstTwoDIndex > 0 && idx === firstTwoDIndex;
          return (
            <div key={g.id} className="inline-flex shrink-0 items-center gap-1">
              {showGroupDivider && (
                <span aria-hidden="true" className="mx-1.5 h-4 w-px bg-border" />
              )}
              {allowToggle && onToggle && (
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => onToggle(g.id, e.target.checked)}
                  className="mx-0.5 ms-1 cursor-pointer accent-primary"
                  aria-label={enabled ? `禁用 ${label}` : `启用 ${label}`}
                  title={enabled ? "点击禁用此工具单位" : "点击启用此工具单位"}
                />
              )}
              <TabsTab value={g.id} className="gap-1.5">
                <StaticToolIcon id={g.icon} size={16} />
                <span>{label}</span>
                <Badge variant={enabled ? "outline" : "default"} className="tabular-nums">
                  {enabled ? count : "未启用"}
                </Badge>
              </TabsTab>
            </div>
          );
        })}
      </TabsList>
    </Tabs>
  );
}
