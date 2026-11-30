import { Tabs, TabsList, TabsTab } from "@ui-sdk/react/tabs";
import { Button } from "@/components/ui/Button";

export interface PointCloudQualityTabsProps {
  tab: "issues" | "governance";
  onChange: (next: "issues" | "governance") => void;
}

export default function PointCloudQualityTabs({ tab, onChange }: PointCloudQualityTabsProps) {
  return (
    <Tabs
      value={tab}
      activation="manual"
      onValueChange={(next) => {
        if (next === "issues" || next === "governance") onChange(next);
      }}
    >
      <TabsList className="grid grid-cols-2 border-b border-border p-2" aria-label="3D 质量视图">
        <TabsTab
          value="issues"
          render={(props) => (
            <Button {...props} size="sm" variant={tab === "issues" ? "default" : "ghost"}>
              问题
            </Button>
          )}
        />
        <TabsTab
          value="governance"
          render={(props) => (
            <Button {...props} size="sm" variant={tab === "governance" ? "default" : "ghost"}>
              规则治理
            </Button>
          )}
        />
      </TabsList>
    </Tabs>
  );
}
