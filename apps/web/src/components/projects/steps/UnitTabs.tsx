import { Tabs, TabsTab } from "@ui-sdk/react/tabs";
import { TabsList } from "@/components/shadcn/ui/tabs";
import { Icon } from "@/components/ui/Icon";
import { TOOL_UNIT_GROUPS, type ToolUnitId } from "@/constants/toolUnits";
import type { FormState } from "../CreateProjectWizard";
import styles from "../CreateProjectWizard.module.css";

export function UnitTabs({
  form,
  setForm,
}: {
  form: FormState;
  setForm: React.Dispatch<React.SetStateAction<FormState>>;
}) {
  const visible = TOOL_UNIT_GROUPS.filter((g) => g.available && form.unitBindings[g.id]);
  return (
    <Tabs
      value={form.activeUnit}
      onValueChange={(next) => setForm((s) => ({ ...s, activeUnit: next as ToolUnitId }))}
      activation="manual"
    >
      <TabsList className="mb-3 flex-wrap" aria-label="工具单位">
        {visible.map((g) => {
          const ub = form.unitBindings[g.id];
          return (
            <TabsTab
              key={g.id}
              value={g.id}
              className={ub?.enabled ? undefined : "opacity-50"}
              title={ub?.enabled ? undefined : "未启用此工具集 (回到第 1 步可勾选)"}
            >
              <Icon name={g.icon} size={12} />
              <span>{g.label}</span>
              {!ub?.enabled && <span className={styles.unitTabBadge}>未启用</span>}
            </TabsTab>
          );
        })}
      </TabsList>
    </Tabs>
  );
}
