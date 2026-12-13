import { Tabs, TabsTab } from "@ui-sdk/react/tabs";
import { TabsList } from "@/components/shadcn/ui/tabs";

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
      <TabsList
        className="grid h-(--sc-ctrl-h-sm) grid-cols-2 px-2 [&>[role=tab]]:h-full"
        aria-label="3D 质量视图"
      >
        <TabsTab value="issues">问题</TabsTab>
        <TabsTab value="governance">规则治理</TabsTab>
      </TabsList>
    </Tabs>
  );
}
