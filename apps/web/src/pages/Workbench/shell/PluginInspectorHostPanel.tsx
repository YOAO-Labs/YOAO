import { useContext, useLayoutEffect, useMemo } from "react";
import { ChevronDown, Columns2, ExternalLink, RefreshCw } from "lucide-react";
import { pluginPanelKey, type PluginUiPanelDiscoveryItem } from "../../../api/pluginUi";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../../components/shadcn/ui/dropdown-menu";
import { ScrollArea } from "../../../components/shadcn/ui/scroll-area";
import { Spinner } from "../../../components/shadcn/ui/spinner";
import { Button } from "../../../components/ui/Button";
import { WorkbenchPanelVisibleContext } from "../layout/workbenchPanelRegistry";
import type {
  PluginPanelSession,
  WorkbenchPluginBridgeState,
} from "../state/useWorkbenchPluginBridge";
import {
  DeclarativePluginView,
  PluginFormView,
  PluginViewErrorBoundary,
} from "./DeclarativePluginView";
import { SandboxPluginPanelHost } from "./SandboxPluginPanelHost";

export interface PluginInspectorHostPanelProps {
  bridge: WorkbenchPluginBridgeState;
  onVisibilityChange?: (visible: boolean) => void;
  detachedPanelKeys?: readonly string[];
  onDetachPanel?: (panelKey: string, mode: "split" | "float") => void;
  onFocusDetachedPanel?: (panelKey: string) => void;
  onRedockDetachedPanel?: (panelKey: string) => void;
}

function formatAttrValue(val: unknown): string {
  if (val === undefined || val === null || val === "") return "（空）";
  if (Array.isArray(val)) return val.join(", ");
  if (typeof val === "boolean") return val ? "是" : "否";
  return String(val);
}

export function formatPluginPanelTabLabel(
  panel: PluginUiPanelDiscoveryItem,
  allPanels: readonly PluginUiPanelDiscoveryItem[],
): string {
  const sameTitle = allPanels.filter((item) => item.title === panel.title);
  if (sameTitle.length <= 1) return panel.title;
  const samePlugin = sameTitle.filter(
    (item) => item.plugin_display_name === panel.plugin_display_name,
  );
  if (samePlugin.length <= 1) {
    return `${panel.title} · ${panel.plugin_display_name}`;
  }
  return `${panel.title} · ${panel.plugin_display_name} (${panel.installation_id.slice(0, 6)})`;
}

export function PluginInspectorHostPanel({
  bridge,
  onVisibilityChange,
  detachedPanelKeys = [],
  onDetachPanel,
  onFocusDetachedPanel,
}: PluginInspectorHostPanelProps) {
  const visible = useContext(WorkbenchPanelVisibleContext);

  useLayoutEffect(() => {
    onVisibilityChange?.(visible);
    return () => onVisibilityChange?.(false);
  }, [onVisibilityChange, visible]);

  const {
    panelsLoading,
    availablePanels,
    selectedPanelKey,
    activePanel,
    canPropose,
    loading,
    revisionStale,
    selectPanel,
    refreshDiscovery,
    retryCurrentPanel,
  } = bridge;

  const detachedSet = useMemo(() => new Set(detachedPanelKeys), [detachedPanelKeys]);
  const sharedPanels = useMemo(
    () => availablePanels.filter((p) => !detachedSet.has(pluginPanelKey(p))),
    [availablePanels, detachedSet],
  );
  const detachedPanels = useMemo(
    () => availablePanels.filter((p) => detachedSet.has(pluginPanelKey(p))),
    [availablePanels, detachedSet],
  );

  const title = activePanel ? formatPluginPanelTabLabel(activePanel, availablePanels) : "插件面板";
  const mode =
    activePanel?.renderer === "webview"
      ? activePanel.sandbox?.data_source === "task_summary"
        ? "纯前端沙箱（只读）"
        : "隔离沙箱（只读）"
      : canPropose
        ? "含可确认提案"
        : "只读视图";

  return (
    <div
      data-testid="plugin-inspector-host-panel"
      className="@container flex h-full min-h-0 flex-col bg-card text-foreground"
    >
      <div className="flex h-(--sc-ctrl-h-sm) shrink-0 items-center justify-between gap-1.5 border-b border-border px-3">
        {visible && (sharedPanels.length > 1 || detachedPanels.length > 0) ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              aria-label={`${title}，切换插件面板`}
              title={title}
              className="-ml-1 inline-flex h-(--sc-ctrl-h-xs) min-w-0 items-center gap-1 rounded-sm px-1 text-sm font-semibold leading-none text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring aria-expanded:bg-accent"
            >
              <span className="truncate">{title}</span>
              <ChevronDown
                className="size-3.5 shrink-0 text-muted-foreground"
                strokeWidth={1.75}
                absoluteStrokeWidth
                aria-hidden
              />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              aria-label="切换插件面板"
              className="min-w-44 max-w-xs"
            >
              {sharedPanels.length > 0 && (
                <DropdownMenuRadioGroup
                  value={selectedPanelKey ?? undefined}
                  onValueChange={(key) => selectPanel(key)}
                >
                  {sharedPanels.map((panel) => {
                    const key = pluginPanelKey(panel);
                    const label = formatPluginPanelTabLabel(panel, availablePanels);
                    return (
                      <DropdownMenuRadioItem key={key} value={key} label={label}>
                        <span className="min-w-0 break-words">{label}</span>
                      </DropdownMenuRadioItem>
                    );
                  })}
                </DropdownMenuRadioGroup>
              )}
              {sharedPanels.length > 0 && detachedPanels.length > 0 && <DropdownMenuSeparator />}
              {detachedPanels.map((panel) => {
                const key = pluginPanelKey(panel);
                const label = formatPluginPanelTabLabel(panel, availablePanels);
                return (
                  <DropdownMenuItem
                    key={key}
                    label={label}
                    onSelect={() => onFocusDetachedPanel?.(key)}
                  >
                    <span className="min-w-0 break-words">{label}</span>
                    <span className="ml-auto shrink-0 text-xs text-muted-foreground">已拆出</span>
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <span
            className="truncate text-sm font-semibold text-foreground"
            title={
              activePanel ? `${title} · ${activePanel.plugin_display_name} · ${mode}` : undefined
            }
          >
            {title}
          </span>
        )}
        <div className="flex shrink-0 items-center gap-1">
          {selectedPanelKey && onDetachPanel ? (
            <>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                className="w-(--sc-ctrl-h-xs) px-0"
                aria-label="拆出并排停靠"
                title="拆出为独立面板"
                data-testid="plugin-panel-detach-split"
                onClick={() => onDetachPanel(selectedPanelKey, "split")}
              >
                <Columns2
                  className="size-3.5 shrink-0"
                  strokeWidth={1.75}
                  absoluteStrokeWidth
                  aria-hidden
                />
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                className="w-(--sc-ctrl-h-xs) px-0"
                aria-label="独立悬浮面板"
                title="独立悬浮"
                data-testid="plugin-panel-detach-float"
                onClick={() => onDetachPanel(selectedPanelKey, "float")}
              >
                <ExternalLink
                  className="size-3.5 shrink-0"
                  strokeWidth={1.75}
                  absoluteStrokeWidth
                  aria-hidden
                />
              </Button>
            </>
          ) : null}
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={loading || panelsLoading}
            aria-label="刷新插件面板"
            title="刷新插件面板"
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
              <RefreshCw
                className="size-3.5 shrink-0"
                strokeWidth={1.75}
                absoluteStrokeWidth
                aria-hidden
              />
            )}
            <span className="hidden @min-[260px]:inline">刷新</span>
          </Button>
        </div>
      </div>

      {visible ? <PluginPanelContent session={bridge} /> : null}
    </div>
  );
}

export function PluginPanelContent({ session }: { session: PluginPanelSession }) {
  const {
    panelsLoading,
    discoveryError,
    activePanel,
    activePanelSupported,
    canPropose,
    sessionKey,
    sessionEpoch,
    view,
    sandboxScriptSource,
    sandboxScriptLoading,
    sandboxScriptError,
    sandboxContextPayload,
    sandboxActionTargets,
    loading,
    error,
    actionNotice,
    revisionStale,
    proposalLoading,
    proposalCommitting,
    proposalError,
    proposalNotice,
    proposalBlocked,
    pendingProposal,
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
    imageAnalysisState,
    runImageAnalysis,
    updateHeatmapDisplay,
  } = session;
  const checkedIds =
    !proposalBlocked && pendingProposal?.bundle.kind === "propose_candidates"
      ? new Set(pendingProposal.selectedCandidateIds)
      : null;
  const proposalMethodSummaries = activePanel
    ? (activePanel.proposal_methods ?? []).map((name) => {
        const meta = (activePanel.rpc_methods ?? []).find((m) => m.name === name);
        return {
          name,
          label: meta?.description || name,
          schema: meta?.input_schema ?? {},
        };
      })
    : [];

  const isWebview = Boolean(
    !discoveryError && activePanel && activePanelSupported && activePanel.renderer === "webview",
  );
  const hostBannerContent =
    activePanel && activePanelSupported ? (
      <>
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
              <span className="text-xs font-semibold text-foreground">提案建议（需手动确认）</span>
              {proposalLoading ? <Spinner className="size-3.5" /> : null}
            </div>
            {proposalBlocked ? (
              <span className="text-xs text-muted-foreground">
                请先在发起提案的面板中确认或放弃预览。
              </span>
            ) : null}
            {proposalMethodSummaries.map((pm) => (
              <PluginFormView
                key={`${sessionKey}:${pm.name}`}
                node={{ method: pm.name, schema: pm.schema, submit_label: pm.label }}
                proposal
                disabled={
                  proposalLoading ||
                  proposalCommitting ||
                  pendingProposal?.selectionLocked ||
                  proposalBlocked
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

            {pendingProposal && !proposalBlocked ? (
              <div
                data-testid="plugin-proposal-preview"
                className="flex flex-col gap-2 border-t border-border pt-2"
              >
                <span
                  className="text-xs text-muted-foreground"
                  data-testid="plugin-proposal-provenance"
                >
                  来源：{pendingProposal.captured.panelTitle ?? activePanel.title} ·{" "}
                  {pendingProposal.captured.pluginDisplayName ?? activePanel.plugin_display_name}
                </span>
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
                    <ul className="m-0 flex max-h-48 list-none flex-col divide-y divide-border overflow-y-auto overscroll-contain p-0 text-xs">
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
                          proposalCommitting || pendingProposal.selectedCandidateIds.length === 0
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
                                <td className="py-1 pr-3 font-mono text-foreground">{attrKey}</td>
                                <td className="py-1 pr-3 text-muted-foreground">
                                  {formatAttrValue(
                                    pendingProposal.captured.selectedAnnotationBeforeAttributes?.[
                                      attrKey
                                    ],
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
                        {proposalCommitting ? <Spinner className="size-3.5" /> : "确认应用属性修改"}
                      </Button>
                    </div>
                  </>
                )}
              </div>
            ) : null}
          </section>
        ) : null}
      </>
    ) : null;
  const hasHostBanner = Boolean(
    error || actionNotice || (canPropose && proposalMethodSummaries.length > 0),
  );

  if (isWebview && activePanel) {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {hasHostBanner ? (
          <div className="flex max-h-[45%] shrink-0 flex-col gap-2.5 overflow-y-auto overscroll-contain border-b border-border px-3 py-2.5">
            {hostBannerContent}
          </div>
        ) : null}
        <SandboxPluginPanelHost
          panel={activePanel}
          sessionKey={sessionKey}
          sessionEpoch={sessionEpoch}
          scriptSource={sandboxScriptSource}
          scriptLoading={sandboxScriptLoading}
          scriptError={sandboxScriptError}
          contextPayload={sandboxContextPayload}
          actionTargets={sandboxActionTargets}
          imageAnalysisState={imageAnalysisState}
          onExecuteAction={executeAction}
          onRunImageAnalysis={runImageAnalysis}
          onUpdateHeatmapDisplay={updateHeatmapDisplay}
          onRetryScript={retryCurrentPanel}
        />
      </div>
    );
  }

  return (
    <ScrollArea className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-3">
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
          <span className="font-medium">当前客户端暂不支持或未启用此插件面板</span>
          <span>
            当前未运行该面板脚本（渲染器 <span className="font-mono">{activePanel.renderer}</span>
            {activePanel.view_protocol ? (
              <>
                ，协议 <span className="font-mono">{activePanel.view_protocol}</span>
              </>
            ) : null}
            {activePanel.sandbox?.bridge_version ? (
              <>
                ，桥版本 <span className="font-mono">{activePanel.sandbox.bridge_version}</span>
              </>
            ) : null}
            ）。其他已安装的标准面板与原生标注工具不受影响。
          </span>
        </div>
      ) : (
        <div className="flex min-h-full flex-col gap-2.5">
          {hostBannerContent}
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
  );
}
