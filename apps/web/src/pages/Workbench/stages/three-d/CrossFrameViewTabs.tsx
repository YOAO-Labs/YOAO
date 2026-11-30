import { Tabs, TabsList, TabsTab } from "@ui-sdk/react/tabs";
import { Button } from "@/components/ui/Button";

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
      <TabsList className="grid grid-cols-2 gap-2" aria-label="跨帧任务类型">
        <TabsTab
          value="propagate"
          render={(props) => (
            <Button {...props} size="sm" variant={view === "propagate" ? "primary" : "default"}>
              批量传播
            </Button>
          )}
        />
        <TabsTab
          value="track"
          render={(props) => (
            <Button {...props} size="sm" variant={view === "track" ? "primary" : "default"}>
              轨迹生命周期
            </Button>
          )}
        />
      </TabsList>
    </Tabs>
  );
}
