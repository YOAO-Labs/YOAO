import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, RotateCcw } from "lucide-react";
import {
  PLUGIN_UI_IMAGE_ANALYSIS_OUTPUT_TYPES,
  PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL,
} from "@yoao/plugin-sdk/sandbox";
import { resolveImageAnalysisTarget, sameImageAnalysisTarget } from "../../../api/pluginUi";
import type {
  PluginUiActionTarget,
  PluginUiActionV1,
  PluginUiImageAnalysisSpec,
  PluginUiPanelDiscoveryItem,
  PluginUiSandboxMeta,
  PluginUiTaskSummaryPayload,
  SandboxActionRefHostButton,
  SandboxAnalyzeImageHostButton,
  SandboxHeatmapDisplayDirective,
  SandboxHostActionButton,
} from "../../../api/pluginUi";
import type {
  PluginImageAnalysisSessionState,
  RunImageAnalysisInput,
} from "../state/useWorkbenchPluginBridge";
import { Button } from "../../../components/ui/Button";
import { Spinner } from "../../../components/shadcn/ui/spinner";

export type SandboxLifecycleState = "unmounted" | "handshaking" | "ready" | "error" | "disposed";

export interface SandboxPluginPanelHostProps {
  panel: PluginUiPanelDiscoveryItem;
  sessionKey: string;
  sessionEpoch: number;
  scriptSource: string | null;
  scriptLoading: boolean;
  scriptError: string | null;
  contextPayload: Record<string, unknown> | null;
  actionTargets: readonly PluginUiActionTarget[];
  imageAnalysisState?: PluginImageAnalysisSessionState | null;
  onExecuteAction: (action: PluginUiActionV1) => Promise<void> | void;
  onRunImageAnalysis?: (input: RunImageAnalysisInput) => Promise<void> | void;
  onUpdateHeatmapDisplay?: (directive: SandboxHeatmapDisplayDirective | null) => void;
  onRetryScript?: () => void;
}

const HOST_HANDSHAKE_TIMEOUT_MS = 3500;

function readCurrentTheme(): "light" | "dark" {
  return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
}

function generateNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

interface ContextSnapshot {
  id: string;
  payload: Record<string, unknown>;
  targets: readonly PluginUiActionTarget[];
}

interface BackendActionView {
  action_refs: { ref: string }[];
  tables: { rows: { action_ref?: string }[] }[];
}

function bindContext({ payload, targets }: ContextSnapshot) {
  const targetsByRef = new Map<string, PluginUiActionTarget | null>();
  for (const target of targets) {
    targetsByRef.set(target.ref, targetsByRef.has(target.ref) ? null : target);
  }
  const opaqueRefs = new Map<string, string>();
  const boundTargets = new Map<string, PluginUiActionTarget>();
  const bind = (ref?: string) => {
    if (!ref) return undefined;
    const target = targetsByRef.get(ref);
    if (!target) return undefined;
    const existing = opaqueRefs.get(ref);
    if (existing) return existing;
    const opaque = generateNonce();
    opaqueRefs.set(ref, opaque);
    boundTargets.set(opaque, target);
    return opaque;
  };

  if (payload.data_source === "backend_rpc") {
    const view = payload.view as BackendActionView;
    return {
      boundTargets,
      payload: {
        data_source: "backend_rpc",
        view: {
          ...view,
          action_refs: view.action_refs.flatMap((action) => {
            const ref = bind(action.ref);
            return ref ? [{ ...action, ref }] : [];
          }),
          tables: view.tables.map((table) => ({
            ...table,
            rows: table.rows.map((row) => ({ ...row, action_ref: bind(row.action_ref) })),
          })),
        },
      },
    };
  }
  if (payload.data_source === "image_analysis") {
    return {
      boundTargets,
      payload: {
        data_source: "image_analysis",
        image_analysis: payload.image_analysis,
      },
    };
  }
  const summary = payload.summary as PluginUiTaskSummaryPayload;
  return {
    boundTargets,
    payload: {
      data_source: "task_summary",
      summary: {
        ...summary,
        items: summary.items.map((item) => ({ ...item, action_ref: bind(item.action_ref) })),
      },
    },
  };
}

function resolveHostAction(
  target: PluginUiActionTarget | undefined,
  sandbox: PluginUiSandboxMeta,
  methods: readonly string[] | undefined,
): PluginUiActionV1 | null {
  if (!target || !sandbox.allowed_actions?.includes(target.kind)) return null;
  const frame = target.frame_index;
  if (frame != null && (!Number.isSafeInteger(frame) || frame < 0)) return null;
  if (target.kind === "focus_annotation" && target.annotation_id) {
    return {
      kind: "focus_annotation",
      label: `定位标注 ${target.annotation_id}${frame != null ? ` · 第 ${frame} 帧` : ""}`,
      annotation_id: target.annotation_id,
      ...(frame != null ? { frame_index: frame } : {}),
    };
  }
  if (target.kind === "seek_frame" && frame != null) {
    return { kind: "seek_frame", label: `跳转到第 ${frame} 帧`, frame_index: frame };
  }
  if (
    target.kind === "invoke_rpc" &&
    sandbox.data_source === "backend_rpc" &&
    target.method &&
    methods?.includes(target.method)
  ) {
    return {
      kind: "invoke_rpc",
      label: `调用只读方法 ${target.method}`,
      method: target.method,
      input: target.input ?? {},
    };
  }
  return null;
}

function resolveAnalyzeImageButton(
  button: SandboxAnalyzeImageHostButton,
  sandbox: PluginUiSandboxMeta,
  imageAnalysis: PluginUiImageAnalysisSpec | null | undefined,
): RunImageAnalysisInput | null {
  if (
    !imageAnalysis ||
    !sandbox.allowed_actions?.includes("analyze_image") ||
    !sandbox.required_capabilities?.includes("image.analyze_read_only") ||
    !sandbox.required_capabilities?.includes("overlay.heatmap_2d")
  ) {
    return null;
  }
  const model = imageAnalysis.models.find((m) => m.model_id === button.model_id);
  if (!model) return null;
  const target = resolveImageAnalysisTarget(model, button.target ?? {});
  if (!target) return null;
  return {
    model_id: model.model_id,
    target,
    params: button.params && typeof button.params === "object" ? button.params : {},
  };
}

interface SubmittedAnalysis {
  buttonId: string;
  request: RunImageAnalysisInput;
}

function analysisSelectionChanged(
  submitted: SubmittedAnalysis,
  actions: readonly SandboxHostActionButton[],
  sandbox: PluginUiSandboxMeta,
  spec: PluginUiImageAnalysisSpec,
): boolean {
  const buttons = actions.filter(
    (button): button is SandboxAnalyzeImageHostButton => button.kind === "analyze_image",
  );
  if (!buttons.length) return false;
  const selected = buttons.find((button) => button.id === submitted.buttonId);
  const matches = (button: SandboxAnalyzeImageHostButton) => {
    const next = resolveAnalyzeImageButton(button, sandbox, spec);
    return (
      next?.model_id === submitted.request.model_id &&
      sameImageAnalysisTarget(next.target, submitted.request.target)
    );
  };
  return selected ? !matches(selected) : !buttons.some(matches);
}

function buildContextWithAnalysis(
  basePayload: Record<string, unknown>,
  imageAnalysis: PluginUiImageAnalysisSpec | null | undefined,
  analysisState: PluginImageAnalysisSessionState | null | undefined,
): Record<string, unknown> {
  if (!imageAnalysis) return basePayload;
  return {
    ...basePayload,
    image_analysis: {
      protocol: imageAnalysis.protocol ?? PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL,
      output_types: imageAnalysis.output_types ?? [...PLUGIN_UI_IMAGE_ANALYSIS_OUTPUT_TYPES],
      models: imageAnalysis.models,
      status: analysisState?.status ?? "idle",
      error: analysisState?.error ?? null,
      active_result: analysisState?.activeResult ?? null,
      display: analysisState?.display ?? null,
    },
  };
}

function SandboxError({ message, retry }: { message: string; retry: () => void }) {
  return (
    <div
      className="m-3 flex flex-col gap-2 rounded-md border border-transparent bg-status-danger-soft p-3 text-xs text-status-danger"
      data-testid="sandbox-panel-error"
      role="alert"
    >
      <div className="flex items-center gap-1.5 font-medium">
        <AlertTriangle className="size-3.5 shrink-0" />
        <span>{message}</span>
      </div>
      <div>
        <Button
          type="button"
          variant="default"
          size="sm"
          onClick={retry}
          data-testid="sandbox-panel-retry"
        >
          <RotateCcw className="size-3.5" />
          <span>重试加载沙箱</span>
        </Button>
      </div>
    </div>
  );
}

export function SandboxPluginPanelHost({
  panel,
  sessionKey,
  sessionEpoch,
  scriptSource,
  scriptLoading,
  scriptError,
  contextPayload,
  actionTargets,
  imageAnalysisState,
  onExecuteAction,
  onRunImageAnalysis,
  onUpdateHeatmapDisplay,
  onRetryScript,
}: SandboxPluginPanelHostProps) {
  const [attempt, setAttempt] = useState(0);
  const context = useMemo(
    () =>
      contextPayload && { id: generateNonce(), payload: contextPayload, targets: actionTargets },
    [contextPayload, actionTargets],
  );
  const retry = () => {
    if (onRetryScript) onRetryScript();
    else setAttempt((n) => n + 1);
  };

  if (scriptLoading) {
    return (
      <div
        className="flex items-center justify-center gap-2 py-[var(--sc-pad-empty-y)] px-[var(--sc-pad-empty-x)] text-xs text-muted-foreground"
        data-testid="sandbox-panel-loading"
      >
        <Spinner className="size-3.5" />
        <span>正在校验并加载沙箱面板脚本…</span>
      </div>
    );
  }
  if (scriptError) return <SandboxError message={scriptError} retry={retry} />;
  if (!context || !scriptSource || !panel.sandbox) return null;

  const key = JSON.stringify([
    sessionKey,
    sessionEpoch,
    panel.installation_id,
    panel.installation_revision,
    panel.panel_id,
    panel.sandbox.sha256,
    context.id,
    attempt,
  ]);
  return (
    <SandboxSession
      key={key}
      context={context}
      sessionEpoch={sessionEpoch}
      panel={panel}
      sandbox={panel.sandbox}
      scriptSource={scriptSource}
      imageAnalysisState={imageAnalysisState}
      onExecuteAction={onExecuteAction}
      onRunImageAnalysis={onRunImageAnalysis}
      onUpdateHeatmapDisplay={onUpdateHeatmapDisplay}
      retry={retry}
    />
  );
}

interface SandboxChannel {
  port: MessagePort;
  envelope: { sessionId: string; epoch: number; handshakeNonce: string };
  phase: "connecting" | "initializing" | "ready";
  actions: readonly SandboxHostActionButton[];
}

function SandboxSession({
  context,
  sessionEpoch,
  panel,
  sandbox,
  scriptSource,
  imageAnalysisState,
  onExecuteAction,
  onRunImageAnalysis,
  onUpdateHeatmapDisplay,
  retry,
}: Pick<
  SandboxPluginPanelHostProps,
  | "panel"
  | "sessionEpoch"
  | "imageAnalysisState"
  | "onExecuteAction"
  | "onRunImageAnalysis"
  | "onUpdateHeatmapDisplay"
> & {
  context: ContextSnapshot;
  scriptSource: string;
  sandbox: PluginUiSandboxMeta;
  retry: () => void;
}) {
  const activeChannel = useRef<SandboxChannel | null>(null);
  const handshakeTimer = useRef<number | undefined>(undefined);
  const [bound] = useState(() => bindContext(context));
  const [loadedFrame, setLoadedFrame] = useState<HTMLIFrameElement | null>(null);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actions, setActions] = useState<readonly SandboxHostActionButton[]>([]);
  const [busy, setBusy] = useState(false);
  const submittedAnalysis = useRef<SubmittedAnalysis | null>(null);
  const latestAnalysisState = useRef(imageAnalysisState);
  latestAnalysisState.current = imageAnalysisState;
  const latestOnUpdateHeatmapDisplay = useRef(onUpdateHeatmapDisplay);
  latestOnUpdateHeatmapDisplay.current = onUpdateHeatmapDisplay;

  const dispose = useCallback(() => {
    window.clearTimeout(handshakeTimer.current);
    const channel = activeChannel.current;
    if (!channel) return;
    activeChannel.current = null;
    if (latestAnalysisState.current) latestOnUpdateHeatmapDisplay.current?.(null);
    channel.port.onmessage = null;
    channel.port.postMessage({ type: "host:dispose", ...channel.envelope });
    channel.port.close();
  }, []);

  useLayoutEffect(() => {
    handshakeTimer.current = window.setTimeout(() => {
      dispose();
      setError("插件沙箱启动超时，已终止运行。");
    }, HOST_HANDSHAKE_TIMEOUT_MS);
    return dispose;
  }, [dispose]);

  const handleIframeLoad = (iframe: HTMLIFrameElement) => {
    if (!loadedFrame) {
      setLoadedFrame(iframe);
      return;
    }
    dispose();
    setReady(false);
    setActions([]);
    retry();
  };

  useLayoutEffect(() => {
    if (!loadedFrame?.contentWindow || activeChannel.current) return;
    const { port1: port, port2 } = new MessageChannel();
    const envelope = {
      sessionId: context.id,
      epoch: sessionEpoch,
      handshakeNonce: generateNonce(),
    };
    const channel: SandboxChannel = { port, envelope, phase: "connecting", actions: [] };
    activeChannel.current = channel;
    port.onmessage = (ev: MessageEvent) => {
      const msg = ev.data;
      if (
        activeChannel.current !== channel ||
        msg?.sessionId !== envelope.sessionId ||
        msg.epoch !== envelope.epoch ||
        msg.handshakeNonce !== envelope.handshakeNonce
      )
        return;

      if (msg.type === "sandbox:connected" && channel.phase === "connecting") {
        channel.phase = "initializing";
        port.postMessage({
          type: "host:init",
          ...envelope,
          payload: {
            panelId: panel.panel_id,
            scriptSource,
            scriptSha256: sandbox.sha256,
            bridgeVersion: sandbox.bridge_version,
            capabilities: sandbox.required_capabilities,
            theme: readCurrentTheme(),
            density: "workbench",
          },
        });
      } else if (msg.type === "sandbox:ready" && channel.phase === "initializing") {
        channel.phase = "ready";
        window.clearTimeout(handshakeTimer.current);
        setReady(true);
        port.postMessage({
          type: "host:context",
          ...envelope,
          payload: buildContextWithAnalysis(
            bound.payload,
            panel.image_analysis,
            latestAnalysisState.current,
          ),
        });
      } else if (msg.type === "sandbox:rendered" && channel.phase === "ready") {
        channel.actions = Array.isArray(msg.payload?.host_actions) ? msg.payload.host_actions : [];
        setActions(channel.actions);
        if (
          panel.image_analysis &&
          latestAnalysisState.current &&
          sandbox.required_capabilities?.includes("overlay.heatmap_2d")
        ) {
          const display = msg.payload?.heatmap_display;
          const submitted = submittedAnalysis.current;
          if (
            display === null ||
            (submitted &&
              analysisSelectionChanged(submitted, channel.actions, sandbox, panel.image_analysis))
          ) {
            submittedAnalysis.current = null;
            latestOnUpdateHeatmapDisplay.current?.(null);
          } else if (display !== undefined) {
            latestOnUpdateHeatmapDisplay.current?.(display);
          }
        }
      } else if (msg.type === "sandbox:error") {
        dispose();
        setError(
          msg.payload?.message === "worker_response_timeout"
            ? "插件未及时响应，已终止运行。"
            : "插件沙箱异常，已终止运行。",
        );
      }
    };
    port.start();
    loadedFrame.contentWindow.postMessage({ type: "host:connect", ...envelope }, "*", [port2]);
  }, [
    bound,
    context.id,
    dispose,
    loadedFrame,
    panel.image_analysis,
    panel.panel_id,
    sandbox,
    scriptSource,
    sessionEpoch,
  ]);

  useEffect(() => {
    if (!ready || error || !panel.image_analysis) return;
    const channel = activeChannel.current;
    if (!channel || channel.phase !== "ready") return;
    channel.port.postMessage({
      type: "host:context",
      ...channel.envelope,
      payload: buildContextWithAnalysis(bound.payload, panel.image_analysis, imageAnalysisState),
    });
  }, [bound.payload, error, imageAnalysisState, panel.image_analysis, ready]);

  useEffect(() => {
    if (!ready || error) return;
    const observer = new MutationObserver(() => {
      const channel = activeChannel.current;
      if (!channel) return;
      channel.port.postMessage({
        type: "host:theme",
        ...channel.envelope,
        payload: { theme: readCurrentTheme(), density: "workbench" },
      });
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => observer.disconnect();
  }, [ready, error]);

  type ResolvedControl =
    | { kind: "action"; button: SandboxActionRefHostButton; action: PluginUiActionV1 }
    | {
        kind: "analyze_image";
        button: SandboxAnalyzeImageHostButton;
        request: RunImageAnalysisInput;
      };

  const execute = async (control: ResolvedControl) => {
    if (busy || control.button.disabled || activeChannel.current?.actions !== actions) return;
    if (control.kind === "analyze_image") {
      submittedAnalysis.current = { buttonId: control.button.id, request: control.request };
      await onRunImageAnalysis?.(control.request);
      return;
    }
    setBusy(true);
    try {
      await onExecuteAction(control.action);
    } finally {
      setBusy(false);
    }
  };

  if (error) return <SandboxError message={error} retry={retry} />;
  const controls: ResolvedControl[] = actions.flatMap((button): ResolvedControl[] => {
    if (button.kind === "analyze_image") {
      if (!imageAnalysisState || !onRunImageAnalysis) return [];
      const request = resolveAnalyzeImageButton(button, sandbox, panel.image_analysis);
      return request ? [{ kind: "analyze_image", button, request }] : [];
    }
    const action = resolveHostAction(
      bound.boundTargets.get(button.action_ref),
      sandbox,
      panel.methods,
    );
    return action ? [{ kind: "action", button, action }] : [];
  });
  const analysisRunning = imageAnalysisState?.status === "running";
  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
      data-testid="sandbox-panel-host"
      data-sandbox-state={ready ? "ready" : "handshaking"}
    >
      {panel.image_analysis && (
        <span className="sr-only" role="status">
          {analysisRunning
            ? "正在分析图片…"
            : imageAnalysisState?.activeResult
              ? `热图已生成。${imageAnalysisState.activeResult.summary ?? ""}`
              : ""}
        </span>
      )}
      <div className="relative min-h-16 flex-1 overflow-hidden">
        {!ready && (
          <div className="absolute inset-0 z-base flex items-center justify-center gap-2 bg-card/80 text-xs text-muted-foreground">
            <Spinner className="size-3.5" />
            <span>正在建立隔离沙箱会话…</span>
          </div>
        )}
        <iframe
          src="/plugin-sandbox.html"
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          title={`${panel.title} 插件沙箱`}
          onLoad={(event) => handleIframeLoad(event.currentTarget)}
          className="absolute inset-0 size-full border-0 bg-card"
          data-testid="sandbox-panel-iframe"
        />
      </div>
      {controls.length > 0 && (
        <div
          className="flex max-h-1/2 shrink-0 flex-wrap items-center gap-1.5 overflow-y-auto overscroll-contain border-t border-border bg-card px-3 py-2.5"
          data-testid="sandbox-host-actions"
          role="region"
          aria-label="宿主授权动作"
        >
          {controls.map((control) => {
            const { button } = control;
            const key =
              control.kind === "analyze_image"
                ? `${control.button.id}:analyze:${control.button.model_id}`
                : `${control.button.id}:${control.button.action_ref}`;
            const label =
              control.kind === "analyze_image"
                ? `分析当前图片（发送给模型 ${control.request.model_id}）`
                : control.action.label;
            return (
              <Button
                key={key}
                type="button"
                size="sm"
                className="h-auto min-h-(--sc-ctrl-h-sm) max-w-full px-3 py-2 text-balance leading-(--sc-leading-sm) whitespace-normal wrap-anywhere data-[agent-confirm]:w-full"
                variant={
                  button.style === "primary"
                    ? "primary"
                    : button.style === "ghost"
                      ? "ghost"
                      : "default"
                }
                disabled={
                  button.disabled || busy || (control.kind === "analyze_image" && analysisRunning)
                }
                onClick={() => void execute(control)}
                data-agent-confirm={control.kind === "analyze_image" ? label : undefined}
                data-testid={`sandbox-host-action-${button.id}`}
              >
                {control.kind === "analyze_image" ? (
                  <span className="flex flex-col items-center gap-0.5 text-center">
                    <span className="inline-flex items-center gap-1.5 font-medium leading-tight">
                      {analysisRunning ? <Spinner className="size-3.5 shrink-0" /> : null}
                      <span>分析当前图片</span>
                    </span>
                    <span className="block text-xs font-normal leading-tight opacity-75">
                      发送给模型 <bdi className="font-mono">{control.request.model_id}</bdi>
                    </span>
                  </span>
                ) : (
                  label
                )}
              </Button>
            );
          })}
        </div>
      )}
    </div>
  );
}
