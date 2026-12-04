import { Tabs, TabsTab } from "@ui-sdk/react/tabs";
import { TabsList } from "@/components/shadcn/ui/tabs";
import { Icon } from "@/components/ui/Icon";
import { TOOL_UNIT_GROUPS, type ProjectDataType, type ToolUnitId } from "@/constants/toolUnits";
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
  const visible = TOOL_UNIT_GROUPS.filter((g) => g.available && bindings[g.id] !== undefined);
  return (
    <Tabs
      value={activeUnit}
      onValueChange={(next) => onSelect(next as ToolUnitId)}
      activation="manual"
    >
      <TabsList className="mb-3 flex-wrap" aria-label="工具单位">
        {visible.map((g) => {
          const ub = bindings[g.id];
          const enabled = !!ub?.enabled;
          const label = toolUnitLabel(g.id, g.label, dataType);
          return (
            <div key={g.id} className="inline-flex items-center gap-1">
              {allowToggle && onToggle && (
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => onToggle(g.id, e.target.checked)}
                  className="mx-0.5 ml-1 cursor-pointer accent-primary"
                  aria-label={enabled ? `禁用 ${label}` : `启用 ${label}`}
                  title={enabled ? "点击禁用此工具单位" : "点击启用此工具单位"}
                />
              )}
              <TabsTab value={g.id} className={enabled ? undefined : "opacity-50"}>
                <Icon name={g.icon} size={12} />
                <span>{label}</span>
                {ub && ub.classRows.length > 0 && (
                  <span className="rounded-full bg-muted px-1.5 py-px text-xs text-muted-foreground">
                    {ub.classRows.length}
                  </span>
                )}
              </TabsTab>
            </div>
          );
        })}
      </TabsList>
    </Tabs>
  );
}

function toolUnitLabel(unit: ToolUnitId, fallback: string, dataType?: ProjectDataType): string {
  if (dataType === "video") {
    if (unit === "bbox") return "矩形框 / 轨迹";
    if (unit === "region") return "多边形";
    if (unit === "polyline") return "折线";
  }
  return fallback;
}
