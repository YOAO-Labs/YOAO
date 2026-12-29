import { useContext, useEffect, useId } from "react";
import { RefreshCw } from "lucide-react";
import { pluginPanelKey } from "../../../api/pluginUi";
import { ScrollArea } from "../../../components/shadcn/ui/scroll-area";
import { Spinner } from "../../../components/shadcn/ui/spinner";
import { Button } from "../../../components/ui/Button";
import { WorkbenchPanelVisibleContext } from "../layout/workbenchPanelRegistry";
import type { WorkbenchPluginBridgeState } from "../state/useWorkbenchPluginBridge";
import { DeclarativePluginView, PluginViewErrorBoundary } from "./DeclarativePluginView";

export interface PluginInspectorHostPanelProps {
  bridge: WorkbenchPluginBridgeState;
  onVisibilityChange?: (visible: boolean) => void;
}

export function PluginInspectorHostPanel({
  bridge,
  onVisibilityChange,
}: PluginInspectorHostPanelProps) {
  const visible = useContext(WorkbenchPanelVisibleContext);
  const selectId = useId();
  const hintId = useId();

  useEffect(() => {
    onVisibilityChange?.(visible);
    return () => onVisibilityChange?.(false);
  }, [onVisibilityChange, visible]);

  const {
    panelsLoading,
    discoveryError,
    availablePanels,
    selectedPanelKey,
    activePanel,
    activePanelSupported,
    sessionKey,
    view,
    loading,
    error,
    actionNotice,
    revisionStale,
    selectPanel,
    refreshDiscovery,
    retryCurrentPanel,
    invokeRpc,
    executeAction,
  } = bridge;

  return (
    <div
      data-testid="plugin-inspector-host-panel"
      className="flex h-full min-h-0 flex-col bg-card text-foreground"
    >
      <div className="flex flex-col gap-2 border-b border-border px-3 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="truncate text-xs font-semibold text-foreground">
            {activePanel ? activePanel.title : "插件面板"}
          </span>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={loading || panelsLoading}
            aria-label="刷新插件面板"
            data-testid="plugin-panel-refresh"
            onClick={() => {
              if (!activePanel || revisionStale) {
                void refreshDiscovery();
              } else {
                retryCurrentPanel();
              }
            }}
          >
            {loading || panelsLoading ? (
              <Spinner className="size-3.5" />
            ) : (
              <RefreshCw size={12} aria-hidden />
            )}
            <span>刷新</span>
          </Button>
        </div>

        {availablePanels.length > 1 ? (
          <div className="flex flex-col gap-1">
            <label htmlFor={selectId} className="text-xs font-medium text-muted-foreground">
              当前面板
            </label>
            <select
              id={selectId}
              aria-describedby={hintId}
              data-testid="plugin-panel-selector"
              value={selectedPanelKey ?? ""}
              onChange={(event) => selectPanel(event.target.value)}
              className="h-(--sc-ctrl-h-xs) w-full rounded-sm border border-border bg-background px-2 text-xs leading-none text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            >
              {availablePanels.map((panel) => {
                const key = pluginPanelKey(panel);
                return (
                  <option key={key} value={key}>
                    {panel.title} · {panel.plugin_display_name}
                  </option>
                );
              })}
            </select>
            <span id={hintId} className="text-xs text-muted-foreground">
              按插件安装实例隔离，切换面板会自动作废旧请求。
            </span>
          </div>
        ) : activePanel ? (
          <span className="truncate text-xs text-muted-foreground">
            {activePanel.plugin_display_name} · 只读视图
          </span>
        ) : null}
      </div>

      <ScrollArea className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {discoveryError ? (
          <div
            role="alert"
            className="flex flex-col gap-2 rounded-md bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
          >
            <span>{discoveryError}</span>
            <div>
              <Button
                type="button"
                size="xs"
                variant="default"
                onClick={() => void refreshDiscovery()}
              >
                重新获取面板
              </Button>
            </div>
          </div>
        ) : !activePanel ? (
          <div className="py-4 text-xs text-muted-foreground">
            {panelsLoading ? "正在加载可用插件面板…" : "当前项目或任务上下文暂无可用只读插件面板。"}
          </div>
        ) : !activePanelSupported ? (
          <div
            role="alert"
            data-testid="plugin-panel-unsupported"
            className="flex flex-col gap-2 rounded-md bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-caution"
          >
            <span className="font-medium">当前客户端不支持此插件面板</span>
            <span>
              请刷新页面或升级宿主客户端以支持渲染器{" "}
              <span className="font-mono">{activePanel.renderer}</span> 与协议{" "}
              <span className="font-mono">{activePanel.view_protocol}</span>
              。其他面板与原生标注工具不受影响。
            </span>
          </div>
        ) : (
          <div className="flex flex-col gap-2.5">
            {error ? (
              <div
                role="alert"
                data-testid="plugin-panel-error"
                className="flex flex-col gap-2 rounded-md bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
              >
                <span>{error}</span>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    size="xs"
                    variant="default"
                    data-testid="plugin-panel-retry"
                    onClick={() => {
                      if (revisionStale) {
                        void refreshDiscovery();
                      } else {
                        retryCurrentPanel();
                      }
                    }}
                  >
                    {revisionStale ? "刷新发现并重试" : "重试"}
                  </Button>
                </div>
              </div>
            ) : null}

            {actionNotice ? (
              <div
                role="status"
                data-testid="plugin-panel-action-notice"
                className="rounded-md bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-caution"
              >
                {actionNotice}
              </div>
            ) : null}

            {loading && !view ? (
              <div className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
                <Spinner className="size-3.5" />
                <span>正在运行插件检查…</span>
              </div>
            ) : view ? (
              <PluginViewErrorBoundary resetKey={sessionKey} onRetry={retryCurrentPanel}>
                <DeclarativePluginView
                  view={view}
                  sessionKey={sessionKey}
                  disabled={loading}
                  onExecuteAction={(action) => void executeAction(action)}
                  onInvokeRpc={invokeRpc}
                />
              </PluginViewErrorBoundary>
            ) : null}
          </div>
        )}
      </ScrollArea>
    </div>
  );
}
