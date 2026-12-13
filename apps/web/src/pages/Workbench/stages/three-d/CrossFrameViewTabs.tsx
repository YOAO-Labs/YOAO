import { Tabs, TabsTab } from "@ui-sdk/react/tabs";
import { TabsList } from "@/components/shadcn/ui/tabs";

export interface CrossFrameViewTabsProps {
  view: "propagate" | "track";
  onChange: (next: "propagate" | "track") => void;
}

export default function CrossFrameViewTabs({ view, onChange }: CrossFrameViewTabsProps) {
  return (
    <Tabs
      value={view}
      activation="manual"
      onValueChange={(next) => {
        if (next === "propagate" || next === "track") onChange(next);
      }}
      className="mb-4"
    >
      <TabsList
        className="grid h-(--sc-ctrl-h-sm) grid-cols-2 [&>[role=tab]]:h-full"
        aria-label="跨帧任务类型"
      >
        <TabsTab value="propagate">批量传播</TabsTab>
        <TabsTab value="track">轨迹生命周期</TabsTab>
      </TabsList>
    </Tabs>
  );
}
