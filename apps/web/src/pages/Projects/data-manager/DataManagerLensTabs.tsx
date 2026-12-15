import type { ReactNode } from "react";

import type { DataManagerEntityScope } from "@/api/taskViews";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/shadcn/ui/tabs";
import { listStyles } from "@/components/ui/listStyles";

export type DataManagerLensTab = DataManagerEntityScope | "analytics";

const LABELS: Record<DataManagerEntityScope, string> = {
  tasks: "任务",
  objects: "对象",
  tracks: "轨迹",
};

export function DataManagerLensTabs({
  activeTab,
  availableScopes,
  onTabChange,
  trailing,
  children,
}: {
  activeTab: DataManagerLensTab;
  availableScopes: DataManagerEntityScope[];
  onTabChange: (tab: DataManagerLensTab) => void;
  trailing?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Tabs value={activeTab} onValueChange={onTabChange} className={listStyles.pane}>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border pb-2">
        <TabsList aria-label="Data Manager 数据粒度" className="border-b-0">
          {availableScopes.map((item) => (
            <TabsTrigger key={item} value={item}>
              {LABELS[item]}
            </TabsTrigger>
          ))}
          <TabsTrigger value="analytics">统计</TabsTrigger>
        </TabsList>
        {trailing}
      </div>
      <TabsContent value={activeTab} className={listStyles.pane}>
        {children}
      </TabsContent>
    </Tabs>
  );
}
