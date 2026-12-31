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
      <div className="flex items-center justify-between gap-1.5 border-b border-border px-3 py-2">
        <span className="truncate text-xs font-semibold text-foreground">
          {formatPluginPanelTabLabel(panel, bridge.availablePanels)}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          {onRedockToShared ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-label="合回共享插件面板"
              title="合回共享列表"
              data-testid={`detached-plugin-redock-${panelKey}`}
              onClick={() => onRedockToShared(panelKey)}
            >
              <ArrowDownLeft size={12} aria-hidden />
            </Button>
          ) : null}
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={session.loading}
            aria-label="刷新面板"
            onClick={session.retryCurrentPanel}
          >
            {session.loading ? (
              <Spinner className="size-3.5" />
            ) : (
              <RefreshCw size={12} aria-hidden />
            )}
          </Button>
        </div>
      </div>
      <PluginPanelContent session={session} />
    </div>
  );
}
