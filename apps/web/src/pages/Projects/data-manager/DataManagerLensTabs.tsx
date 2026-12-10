import type { ReactNode } from "react";

import type { DataManagerEntityScope } from "@/api/taskViews";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/shadcn/ui/tabs";
import { listStyles } from "@/components/ui/listStyles";

const LABELS: Record<DataManagerEntityScope, string> = {
  tasks: "任务",
  objects: "对象",
  tracks: "轨迹",
};

export function DataManagerLensTabs({
  scope,
  availableScopes,
  onScopeChange,
  trailing,
  children,
}: {
  scope: DataManagerEntityScope;
  availableScopes: DataManagerEntityScope[];
  onScopeChange: (scope: DataManagerEntityScope) => void;
  trailing?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Tabs value={scope} onValueChange={onScopeChange} className={listStyles.pane}>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border pb-2">
        <TabsList aria-label="Data Manager 数据粒度" className="border-b-0">
          {availableScopes.map((item) => (
            <TabsTrigger key={item} value={item}>
              {LABELS[item]}
            </TabsTrigger>
          ))}
        </TabsList>
        {trailing}
      </div>
      <TabsContent value={scope} className={listStyles.pane}>
        {children}
      </TabsContent>
    </Tabs>
  );
}
