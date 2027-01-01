import { useContext } from "react";
import { ArrowDownLeft, RefreshCw } from "lucide-react";
import { pluginPanelKey } from "../../../api/pluginUi";
import { Spinner } from "../../../components/shadcn/ui/spinner";
import { Button } from "../../../components/ui/Button";
import { WorkbenchPanelVisibleContext } from "../layout/workbenchPanelRegistry";
import {
  usePluginPanelSession,
  type WorkbenchPluginBridgeState,
} from "../state/useWorkbenchPluginBridge";
import { formatPluginPanelTabLabel, PluginPanelContent } from "./PluginInspectorHostPanel";

export interface DetachedPluginPanelHostProps {
  panelKey: string;
  bridge: WorkbenchPluginBridgeState;
  onRedockToShared?: (panelKey: string) => void;
}

export function DetachedPluginPanelHost({
  panelKey,
  bridge,
  onRedockToShared,
}: DetachedPluginPanelHostProps) {
  const visible = useContext(WorkbenchPanelVisibleContext);
  const panel =
    bridge.selectedPanelKey === panelKey
      ? null
      : (bridge.availablePanels.find((item) => pluginPanelKey(item) === panelKey) ?? null);
  const session = usePluginPanelSession(bridge.sharedContext, panel, visible);
  if (!visible || !panel) return null;

  return (
    <div
      data-testid={`detached-plugin-panel-${panelKey}`}
      className="flex h-full min-h-0 flex-col bg-card text-foreground"
    >
      <div className="flex h-(--sc-ctrl-h-sm) shrink-0 items-center justify-between gap-1.5 border-b border-border px-3">
        <span className="truncate text-sm font-semibold text-foreground">
          {formatPluginPanelTabLabel(panel, bridge.availablePanels)}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          {onRedockToShared ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="w-(--sc-ctrl-h-xs) px-0"
              aria-label="合回共享插件面板"
              title="合回共享列表"
              data-testid={`detached-plugin-redock-${panelKey}`}
              onClick={() => onRedockToShared(panelKey)}
            >
              <ArrowDownLeft
                className="size-3.5"
                strokeWidth={1.75}
                absoluteStrokeWidth
                aria-hidden
              />
            </Button>
          ) : null}
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="w-(--sc-ctrl-h-xs) px-0"
            disabled={session.loading}
            aria-label="刷新面板"
            onClick={session.retryCurrentPanel}
          >
            {session.loading ? (
              <Spinner className="size-3.5" />
            ) : (
              <RefreshCw className="size-3.5" strokeWidth={1.75} absoluteStrokeWidth aria-hidden />
            )}
          </Button>
        </div>
      </div>
      <PluginPanelContent session={session} />
    </div>
  );
}
