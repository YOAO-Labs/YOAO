import { useState } from "react";
import { createRoot } from "react-dom/client";
import { StatusBar } from "@/pages/Workbench/shell/StatusBar";
import "@/styles/shadcn.css";

document.documentElement.dataset.theme = matchMedia("(prefers-color-scheme: dark)").matches
  ? "dark"
  : "light";

function Fixture() {
  const state = location.search.slice(1);
  const offline = state === "offline";
  const [mode, setMode] = useState<"raw" | "final" | "diff">("final");
  return (
    <StatusBar
      userBoxesCount={9}
      aiBoxesCount={2}
      activeClass="车辆"
      imageWidth={1920}
      imageHeight={1080}
      cursor={{ x: 0.5, y: 0.5 }}
      preannotationProgress={{ current: 2, total: 4, status: "running" }}
      preannotationConn={offline ? "reconnecting" : "open"}
      preannotationRetries={offline ? 1 : 0}
      lockRemainingMs={60_000}
      lockError={offline ? "Lock expired" : null}
      segmentLeaseError={offline ? "分段租约已过期" : null}
      online={!offline}
      offlineQueueCount={offline ? 3 : 0}
      saveState={offline ? "sync-error" : "saved"}
      saveError={offline ? "保存失败" : null}
      diffMode={state === "review" ? mode : undefined}
      onSetDiffMode={setMode}
      toolHint={state === "review" ? { reviewMode: true } : { tool: "select" }}
    />
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
