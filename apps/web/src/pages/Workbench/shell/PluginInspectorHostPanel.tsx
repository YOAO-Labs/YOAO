import { useContext, useId, useLayoutEffect } from "react";
import { RefreshCw } from "lucide-react";
import { pluginPanelKey } from "../../../api/pluginUi";
import { ScrollArea } from "../../../components/shadcn/ui/scroll-area";
import { Spinner } from "../../../components/shadcn/ui/spinner";
import { Button } from "../../../components/ui/Button";
import { WorkbenchPanelVisibleContext } from "../layout/workbenchPanelRegistry";
import type { WorkbenchPluginBridgeState } from "../state/useWorkbenchPluginBridge";
import {
  DeclarativePluginView,
  PluginFormView,
  PluginViewErrorBoundary,
} from "./DeclarativePluginView";

export interface PluginInspectorHostPanelProps {
  bridge: WorkbenchPluginBridgeState;
  onVisibilityChange?: (visible: boolean) => void;
}

function formatAttrValue(val: unknown): string {
  if (val === undefined || val === null || val === "") return "（空）";
  if (Array.isArray(val)) return val.join(", ");
  if (typeof val === "boolean") return val ? "是" : "否";
  return String(val);
}

export function PluginInspectorHostPanel({
  bridge,
  onVisibilityChange,
}: PluginInspectorHostPanelProps) {
  const visible = useContext(WorkbenchPanelVisibleContext);
  const selectId = useId();
  const hintId = useId();

  useLayoutEffect(() => {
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
    canPropose,
    sessionKey,
    view,
    loading,
    error,
    actionNotice,
    revisionStale,
    proposalLoading,
    proposalCommitting,
    proposalError,
    proposalNotice,
    pendingProposal,
    selectPanel,
    refreshDiscovery,
    retryCurrentPanel,
    invokeRpc,
    executeAction,
    requestProposal,
    toggleProposalCandidate,
    selectAllProposalCandidates,
    clearProposalCandidateSelection,
    confirmProposal,
    discardProposal,
  } = bridge;

  const checkedIds =
    pendingProposal?.bundle.kind === "propose_candidates"
      ? new Set(pendingProposal.selectedCandidateIds)
      : null;
  const proposalMethodSummaries = activePanel
    ? (activePanel.proposal_methods ?? []).map((name) => {
        const meta = activePanel.rpc_methods.find((m) => m.name === name);
        return {
          name,
          label: meta?.description || name,
          schema: meta?.input_schema ?? {},
        };
      })
    : [];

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
            {activePanel.plugin_display_name} ·{" "}
            {canPropose && proposalMethodSummaries.length > 0 ? "含可确认提案" : "只读视图"}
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
            {panelsLoading ? "正在加载可用插件面板…" : "当前项目或任务上下文暂无可用插件面板。"}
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

            {canPropose && proposalMethodSummaries.length > 0 ? (
              <section
                data-testid="plugin-proposal-controls"
                className="flex flex-col gap-2 border-b border-border pb-2.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-foreground">
                    提案建议（需手动确认）
                  </span>
                  {proposalLoading ? <Spinner className="size-3.5" /> : null}
                </div>
                {proposalMethodSummaries.map((pm) => (
                  <PluginFormView
                    key={`${sessionKey}:${pm.name}`}
                    node={{ method: pm.name, schema: pm.schema, submit_label: pm.label }}
                    proposal
                    disabled={
                      proposalLoading || proposalCommitting || pendingProposal?.selectionLocked
                    }
                    onInvokeRpc={requestProposal}
                  />
                ))}

                {proposalError ? (
                  <div
                    role="alert"
                    data-testid="plugin-proposal-error"
                    className="rounded-md bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
                  >
                    {proposalError}
                  </div>
                ) : null}

                {proposalNotice ? (
                  <div
                    role="status"
                    data-testid="plugin-proposal-notice"
                    className="rounded-md bg-status-info-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-info"
                  >
                    {proposalNotice}
                  </div>
                ) : null}

                {pendingProposal ? (
                  <div
                    data-testid="plugin-proposal-preview"
                    className="flex flex-col gap-2 border-t border-border pt-2"
                  >
                    {pendingProposal.bundle.kind === "propose_candidates" ? (
                      <>
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                          <span className="font-medium text-foreground">
                            {pendingProposal.bundle.title ?? "候选几何预览"}（
                            <span className="font-sans tabular-nums">
                              {pendingProposal.selectedCandidateIds.length} /{" "}
                              {pendingProposal.bundle.candidates.length}
                            </span>
                            ）
                          </span>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              className="text-xs text-muted-foreground hover:text-foreground"
                              disabled={proposalCommitting || pendingProposal.selectionLocked}
                              onClick={selectAllProposalCandidates}
                            >
                              全选
                            </button>
                            <button
                              type="button"
                              className="text-xs text-muted-foreground hover:text-foreground"
                              disabled={proposalCommitting || pendingProposal.selectionLocked}
                              onClick={clearProposalCandidateSelection}
                            >
                              清空
                            </button>
                          </div>
                        </div>
                        <ul className="m-0 flex max-h-48 list-none flex-col divide-y divide-border overflow-y-auto p-0 text-xs">
                          {pendingProposal.bundle.candidates.map((cand) => {
                            const checked = checkedIds?.has(cand.id);
                            return (
                              <li
                                key={cand.id}
                                className="flex items-center justify-between gap-2 py-1.5"
                              >
                                <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    disabled={proposalCommitting || pendingProposal.selectionLocked}
                                    onChange={() => toggleProposalCandidate(cand.id)}
                                  />
                                  <span className="truncate font-medium text-foreground">
                                    {cand.label}
                                  </span>
                                  <span className="shrink-0 text-muted-foreground">
                                    {cand.geometry.type === "native_mask_ref"
                                      ? "当前 Mask"
                                      : cand.geometry.type}
                                  </span>
                                </label>
                                {typeof cand.score === "number" ? (
                                  <span className="shrink-0 font-sans tabular-nums text-muted-foreground">
                                    {Math.round(cand.score * 100)}%
                                  </span>
                                ) : null}
                              </li>
                            );
                          })}
                        </ul>
                        <div className="flex items-center justify-end gap-1.5">
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            disabled={proposalCommitting}
                            data-testid="plugin-proposal-discard"
                            onClick={discardProposal}
                          >
                            放弃预览
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            variant="primary"
                            disabled={
                              proposalCommitting ||
                              pendingProposal.selectedCandidateIds.length === 0
                            }
                            data-testid="plugin-proposal-confirm"
                            onClick={() => void confirmProposal()}
                          >
                            {proposalCommitting ? (
                              <Spinner className="size-3.5" />
                            ) : (
                              `确认采纳 (${pendingProposal.selectedCandidateIds.length})`
                            )}
                          </Button>
                        </div>
                      </>
                    ) : (
                      <>
                        <div className="flex flex-col gap-0.5 text-xs">
                          <span className="font-medium text-foreground">
                            {pendingProposal.bundle.title ?? "属性修改差异预览"}
                          </span>
                          <span className="text-muted-foreground">
                            目标：{pendingProposal.captured.selectedAnnotationLabel ?? "选中标注"} ·
                            版本{" "}
                            <span className="font-mono">
                              #{pendingProposal.bundle.patch.expected_version}
                            </span>
                          </span>
                          {pendingProposal.bundle.patch.reason ? (
                            <span className="text-muted-foreground">
                              {pendingProposal.bundle.patch.reason}
                            </span>
                          ) : null}
                        </div>
                        <div className="overflow-x-auto">
                          <table className="w-full border-collapse text-left text-xs">
                            <thead>
                              <tr className="border-b border-border text-muted-foreground">
                                <th scope="col" className="py-1 pr-3 font-medium">
                                  属性
                                </th>
                                <th scope="col" className="py-1 pr-3 font-medium">
                                  修改前
                                </th>
                                <th scope="col" className="py-1 font-medium">
                                  修改后
                                </th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-border">
                              {Object.entries(pendingProposal.bundle.patch.attributes).map(
                                ([attrKey, nextVal]) => (
                                  <tr key={attrKey}>
                                    <td className="py-1 pr-3 font-mono text-foreground">
                                      {attrKey}
                                    </td>
                                    <td className="py-1 pr-3 text-muted-foreground">
                                      {formatAttrValue(
                                        pendingProposal.captured
                                          .selectedAnnotationBeforeAttributes?.[attrKey],
                                      )}
                                    </td>
                                    <td className="py-1 font-medium text-status-positive">
                                      {formatAttrValue(nextVal)}
                                    </td>
                                  </tr>
                                ),
                              )}
                            </tbody>
                          </table>
                        </div>
                        <div className="flex items-center justify-end gap-1.5">
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            disabled={proposalCommitting}
                            data-testid="plugin-proposal-discard"
                            onClick={discardProposal}
                          >
                            放弃预览
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            variant="primary"
                            disabled={proposalCommitting}
                            data-testid="plugin-proposal-confirm"
                            onClick={() => void confirmProposal()}
                          >
                            {proposalCommitting ? (
                              <Spinner className="size-3.5" />
                            ) : (
                              "确认应用属性修改"
                            )}
                          </Button>
                        </div>
                      </>
                    )}
                  </div>
                ) : null}
              </section>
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
