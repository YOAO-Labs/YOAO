import { CopyableError } from "@/components/ui/CopyableError";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import {
  DockviewReact,
  type DockviewApi,
  type IDockviewPanelProps,
  type IDockviewPanelHeaderProps,
  type IDockviewHeaderActionsProps,
  type DockviewWillShowOverlayLocationEvent,
  type DockviewWillDropEvent,
  type DroptargetOverlayModel,
} from "dockview-react";
import { ExternalLink, Minimize2, Plus } from "lucide-react";
import { toast } from "sonner";
import { DropdownMenu, type DropdownItem } from "@/components/ui/DropdownMenu";
import { Icon } from "@/components/ui/Icon";
import { Tooltip } from "@/components/ui/Tooltip";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { useAuthStore } from "@/stores/authStore";
import { cn } from "@/lib/utils";
import { useActiveIssueStore } from "../state/useActiveIssueStore";
import {
  useWorkbenchNamedPresets,
  type NamedPresetFailure,
  type WorkbenchNamedPreset,
} from "../state/useWorkbenchNamedPresets";
import { useWorkbenchWorkspaceLayout } from "../state/useWorkbenchWorkspaceLayout";
import { createWorkbenchLayoutExecutor, resolveFloatingPanelRect } from "./workbenchLayoutExecutor";
import {
  THREE_D_LAYOUT_PRESETS,
  createWorkspacePreset,
  getActiveWorkspacePreset,
  migrateLegacyWorkspace,
  presetSupportsContext,
  type WorkspacePresetId,
  type ActiveWorkspacePreset,
} from "./workbenchLayoutPresets";
import {
  WorkbenchLayoutQuickMenu,
  WorkbenchLayoutSettings,
  type NamedPresetControls,
} from "./WorkbenchLayoutSettings";
import {
  isDetachedPluginPanelId,
  parseDetachedPluginPanelId,
  type PanelId,
  type WorkspaceContext,
  type WorkspacePanelId,
  type WorkspaceRect,
} from "./workbenchLayoutSnapshot";
import {
  PERIPHERAL_PANELS,
  WORKBENCH_PANEL_REGISTRY,
  defaultDockWidth,
  panelMinimumWidth,
  panelSupportsContext,
  workbenchPanelTitle,
  WorkbenchPanelVisibleContext,
  type WorkbenchPanelSlots,
  type WorkbenchWorkspaceCommands,
  type WorkbenchWorkspaceState,
} from "./workbenchPanelRegistry";
import "dockview-react/dist/styles/dockview.css";
import styles from "./WorkbenchDockWorkspace.module.css";
import {
  acquireShared3dOverlayHost,
  Workbench3DLayoutContext,
  type ThreeDLayoutActions,
  type ThreeDPanelId,
  useWorkbench3DLayout,
} from "./Workbench3DLayoutContext";
import { createWorkbenchViewportRegions } from "./workbenchViewportRegions";

export interface WorkbenchDockWorkspaceProps {
  context: WorkspaceContext;
  trackWorkbenchAvailable: boolean;
  pluginPanelAvailable?: boolean;
  availablePluginPanelKeys?: readonly string[];
  renderDetachedPluginPanel?: (panelKey: string) => ReactNode;
  resolveDetachedPluginTitle?: (panelKey: string) => string;
  legacy: Parameters<typeof migrateLegacyWorkspace>[0];
  commandsRef?: Ref<WorkbenchWorkspaceCommands>;
  onStateChange?: (state: WorkbenchWorkspaceState) => void;
  slots: WorkbenchPanelSlots;
  onOpenLayoutSettings?: () => void;
  renderTopbar: (
    menu: ReactNode,
    state: WorkbenchWorkspaceState,
    layoutSettings: ReactNode,
  ) => ReactNode;
}

type Executor = ReturnType<typeof createWorkbenchLayoutExecutor>;
const SlotsContext = createContext<WorkbenchPanelSlots | null>(null);
const DetachedPluginRenderContext = createContext<{
  render?: (panelKey: string) => ReactNode;
  resolveTitle?: (panelKey: string) => string;
  availableKeys?: readonly string[];
}>({});
const PanelActionContext = createContext<{
  hide: (id: WorkspacePanelId) => void;
  hiddenPanels: readonly PanelId[];
  addPanel: (id: PanelId, target: PanelId) => void;
  toggleFloat: (id: WorkspacePanelId, floating: boolean) => void;
  disabled: boolean;
  compact: boolean;
  context: WorkspaceContext;
}>({
  hide: () => {},
  hiddenPanels: [],
  addPanel: () => {},
  toggleFloat: () => {},
  disabled: true,
  compact: false,
  context: "annotate:image",
});

function isPanelContentVisible(api: IDockviewPanelProps["api"] | undefined): boolean {
  return Boolean(
    api &&
    api.group.id !== "parking" &&
    api.group.activePanel?.id === api.id &&
    api.isVisible &&
    api.group.api.isVisible,
  );
}

function PanelContent({ api, containerApi }: IDockviewPanelProps) {
  const slots = useContext(SlotsContext)!;
  const detachedRenderer = useContext(DetachedPluginRenderContext);
  const detachedPanelKey = parseDetachedPluginPanelId(api.id);
  const layout = useWorkbench3DLayout();
  const setTarget = layout?.setTarget;
  const setPanelVisible = layout?.setPanelVisible;
  const [visible, setVisible] = useState(() => isPanelContentVisible(api));
  const [hasBeenVisible, setHasBeenVisible] = useState(visible);
  const element = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (element.current) element.current.inert = !visible;
    if (api.id === "tri-view" || api.id === "camera-view") setPanelVisible?.(api.id, visible);
  }, [api.id, setPanelVisible, visible]);
  useLayoutEffect(() => {
    if (api.id !== "tri-view" && api.id !== "camera-view") return;
    setTarget?.(api.id, element.current);
    return () => setTarget?.(api.id as ThreeDPanelId, null);
  }, [api.id, setTarget]);
  useEffect(() => {
    const update = () => {
      const next = isPanelContentVisible(api);
      setVisible(next);
      if (next) setHasBeenVisible(true);
    };
    let groupVisibility = api.group.api.onDidVisibilityChange(update);
    const subscriptions = [
      api.onDidVisibilityChange(update),
      api.onDidActiveChange(update),
      api.onDidGroupChange(() => {
        groupVisibility.dispose();
        groupVisibility = api.group.api.onDidVisibilityChange(update);
        update();
      }),
      containerApi.onDidLayoutChange(update),
    ];
    update();
    return () => {
      groupVisibility.dispose();
      subscriptions.forEach((subscription) => subscription.dispose());
    };
  }, [api, containerApi]);
  return (
    <div
      ref={element}
      className={styles.panel}
      data-workbench-panel={api.id}
      aria-hidden={!visible}
    >
      <WorkbenchPanelVisibleContext.Provider value={visible}>
        {detachedPanelKey
          ? visible && detachedRenderer.availableKeys?.includes(detachedPanelKey)
            ? detachedRenderer.render?.(detachedPanelKey)
            : null
          : hasBeenVisible ||
              ![
                "history",
                "ai-task",
                "video-tracker",
                "video-chapters",
                "track-workbench",
                "plugin-panel",
              ].includes(api.id)
            ? slots[api.id as PanelId]
            : null}
      </WorkbenchPanelVisibleContext.Provider>
    </div>
  );
}

const headerButtonClass =
  "inline-flex size-6 items-center justify-center rounded-sm text-muted-foreground enabled:hover:bg-strong enabled:hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:opacity-50";

function PanelHeaderActions({ group }: IDockviewHeaderActionsProps) {
  const [id, setId] = useState(group.activePanel?.id as WorkspacePanelId | undefined);
  const [isFloating, setIsFloating] = useState(() => group.api.location.type === "floating");
  useEffect(() => {
    const update = () => {
      setId(group.activePanel?.id as WorkspacePanelId | undefined);
      setIsFloating(group.api.location.type === "floating");
    };
    const subscriptions = [
      group.api.onDidActivePanelChange(update),
      group.api.onDidLocationChange(update),
    ];
    update();
    return () => subscriptions.forEach((subscription) => subscription.dispose());
  }, [group]);
  const actions = useContext(PanelActionContext);
  const detachedRenderer = useContext(DetachedPluginRenderContext);
  if (!id || id === "canvas" || group.id === "parking") return null;
  const detachedKey = parseDetachedPluginPanelId(id);
  const title = detachedKey
    ? (detachedRenderer.resolveTitle?.(detachedKey) ?? "插件面板")
    : workbenchPanelTitle(id, actions.context);
  const floatLabel = isFloating ? `重新停靠${title}` : `悬浮显示${title}`;
  const FloatIcon = isFloating ? Minimize2 : ExternalLink;
  const items = detachedKey
    ? []
    : actions.hiddenPanels
        .filter((panelId) => !isFloating || panelId !== "camera-view")
        .map((panelId) => ({
          id: panelId,
          label: workbenchPanelTitle(panelId, actions.context),
          onSelect: () => actions.addPanel(panelId, id as PanelId),
        }));
  return (
    <div
      className="flex h-(--sc-ctrl-h-sm) items-center gap-0.5 pe-1"
      data-workbench-layout-control
      onPointerDown={(event) => event.stopPropagation()}
    >
      {!actions.compact && (
        <Tooltip name={floatLabel} side="bottom">
          <button
            type="button"
            aria-label={floatLabel}
            disabled={actions.disabled}
            className={headerButtonClass}
            onClick={(event) => {
              event.stopPropagation();
              actions.toggleFloat(id, isFloating);
            }}
          >
            <FloatIcon size={14} aria-hidden />
          </button>
        </Tooltip>
      )}
      <DropdownMenu
        align="end"
        items={items}
        panelAriaLabel="添加面板"
        trigger={(trigger) => (
          <Tooltip name={items.length ? "添加面板" : "没有可添加的面板"} side="bottom">
            <button
              {...trigger}
              type="button"
              aria-label={`添加面板到${title}所在组`}
              disabled={actions.disabled || !items.length}
              className={headerButtonClass}
            >
              <Plus size={14} aria-hidden />
            </button>
          </Tooltip>
        )}
      />
    </div>
  );
}

function PanelTab({ api }: IDockviewPanelHeaderProps) {
  const id = api.id as WorkspacePanelId;
  const { hide, disabled, context } = useContext(PanelActionContext);
  const detachedRenderer = useContext(DetachedPluginRenderContext);
  const detachedKey = parseDetachedPluginPanelId(id);
  const title = detachedKey
    ? (detachedRenderer.resolveTitle?.(detachedKey) ?? "插件面板")
    : workbenchPanelTitle(id, context);
  const canHide = detachedKey ? true : WORKBENCH_PANEL_REGISTRY[id as PanelId].capabilities.hide;
  return (
    <div
      className={styles.panelTab}
      data-workbench-layout-control
      onAuxClick={(event) => {
        if (event.button === 1 && canHide && !disabled) {
          event.preventDefault();
          event.stopPropagation();
          hide(id);
        }
      }}
    >
      <span className={styles.panelTabLabel} title={title}>
        {title}
      </span>
      {canHide && (
        <Tooltip name={`隐藏${title}`} side="bottom">
          <button
            type="button"
            aria-label={`隐藏${title}`}
            disabled={disabled}
            className={cn(styles.panelTabClose, "disabled:opacity-50")}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              hide(id);
            }}
          >
            <Icon name="x" size={12} />
          </button>
        </Tooltip>
      )}
    </div>
  );
}
const components = { "workbench-panel": PanelContent };
const theme = { name: "workbench", className: "workbench-dock-theme" };
const EMPTY_STATE: WorkbenchWorkspaceState = {
  sides: { left: "empty", right: "empty" },
  taskQueueVisible: true,
  inspectorVisible: true,
  aiTaskVisible: false,
  videoTrackerVisible: false,
  videoTrackerContentVisible: false,
  pluginPanelVisible: false,
  triViewVisible: false,
  cameraViewVisible: false,
  cameraPresentation: "floating",
  cameraDisplayState: "floating",
  canvasMaximized: false,
  taskQueueWidth: 220,
  inspectorWidth: 260,
  disabled: true,
};
const PRESET_LABELS: Record<WorkspacePresetId, string> = {
  standard: "标准标注",
  focus: "专注画布",
  review: "审核协作",
  "ai-review": "图片 AI 审阅",
  "video-tracking": "视频追踪",
};
const NAMED_PRESET_ERRORS: Record<NamedPresetFailure, string> = {
  "invalid-name": "预设名称不能为空，且不超过 40 个字。",
  "duplicate-name": "已有同名预设，请换一个名称。",
  limit: "最多保存 5 组布局预设，请先删除一组。",
  conflict: "预设已在其他设备更新，已刷新最新内容，请重试。",
  request: "预设暂未保存，请稍后重试。",
};

export function WorkbenchDockWorkspace(props: WorkbenchDockWorkspaceProps) {
  const { context, commandsRef, slots, renderTopbar } = props;
  const user = useAuthStore((state) => state.user);
  const userId = user?.id;
  const legacyAccount = useRef(userId);
  const compact = useMediaQuery("(max-width: 1024px)");
  const pluginPanelAvailable = Boolean(
    props.pluginPanelAvailable && panelSupportsContext("plugin-panel", context),
  );
  const syncPluginAvailability = useCallback(
    (engine: Executor) => {
      if (props.availablePluginPanelKeys) {
        engine.syncAvailablePluginPanelKeys(
          panelSupportsContext("plugin-panel", context) ? props.availablePluginPanelKeys : [],
        );
      } else {
        engine.setPluginPanelAvailable(pluginPanelAvailable);
      }
    },
    [context, pluginPanelAvailable, props.availablePluginPanelKeys],
  );
  const supportsPanel = useCallback(
    (id: PanelId) =>
      (id !== "track-workbench" || props.trackWorkbenchAvailable) &&
      (id !== "plugin-panel" || pluginPanelAvailable) &&
      panelSupportsContext(id, context),
    [context, pluginPanelAvailable, props.trackWorkbenchAvailable],
  );
  const availablePanels = useMemo(() => PERIPHERAL_PANELS.filter(supportsPanel), [supportsPanel]);
  const host = useRef<HTMLDivElement>(null);
  const [renderSurface, setRenderSurface] = useState<HTMLDivElement | null>(null);
  const [targets, setTargets] = useState<Record<ThreeDPanelId, HTMLDivElement | null>>({
    "tri-view": null,
    "camera-view": null,
  });
  const setTarget = useCallback((id: ThreeDPanelId, element: HTMLDivElement | null) => {
    setTargets((previous) =>
      previous[id] === element ? previous : { ...previous, [id]: element },
    );
  }, []);
  const [panelVisible, setPanelVisibility] = useState<Record<ThreeDPanelId, boolean>>({
    "tri-view": false,
    "camera-view": false,
  });
  const setPanelVisible = useCallback((id: ThreeDPanelId, visible: boolean) => {
    setPanelVisibility((previous) =>
      previous[id] === visible ? previous : { ...previous, [id]: visible },
    );
  }, []);
  const [layoutKey, setLayoutKey] = useState(0);
  const regions = useRef<ReturnType<typeof createWorkbenchViewportRegions> | null>(null);
  const getVisibleRegions = useCallback(
    (element: HTMLElement) =>
      regions.current?.getVisibleRegions(element) ?? [element.getBoundingClientRect()],
    [],
  );
  const [threeDActions, registerActions] = useState<ThreeDLayoutActions | null>(null);
  const bounds = useCallback(
    () => ({
      width: host.current?.clientWidth || window.innerWidth,
      height: host.current?.clientHeight || Math.max(320, window.innerHeight - 100),
    }),
    [],
  );
  const fallback = useMemo(() => {
    const seed =
      legacyAccount.current === userId ? props.legacy : (user?.preferences?.workbench ?? {});
    legacyAccount.current = userId;
    let rightSplitTop: number | undefined;
    try {
      const stored = localStorage.getItem("workbench.rightSplit.topHeight");
      if (stored !== null && Number.isFinite(Number(stored))) rightSplitTop = Number(stored);
    } catch {
      /* Account preferences still work when local storage is unavailable. */
    }
    return migrateLegacyWorkspace({ ...seed, rightSplitTop }, bounds());
  }, [context, userId]); // eslint-disable-line react-hooks/exhaustive-deps
  const standard = useMemo(
    () => createWorkspacePreset("standard", bounds(), context),
    [bounds, context],
  );
  const isShared3D = context.endsWith(":3d");
  useLayoutEffect(() => {
    if (!isShared3D || typeof document === "undefined") return;
    return acquireShared3dOverlayHost(document.documentElement);
  }, [isShared3D]);
  const owner = useWorkbenchWorkspaceLayout(context, fallback, standard, compact);
  const { initialized: layoutInitialized, failRestore: failLayoutRestore } = owner;
  const [api, setApi] = useState<DockviewApi | null>(null);
  const dropOverlays = useMemo(
    () => ({
      content: { smallWidthBoundary: 0 } as DroptargetOverlayModel,
      edge: {
        smallWidthBoundary: 0,
        activationSize: { type: "pixels", value: 10 },
      } as DroptargetOverlayModel,
    }),
    [],
  );
  const dropOverlayModel = useCallback(
    ({ location }: { location: string }) =>
      location === "content" ? dropOverlays.content : undefined,
    [dropOverlays],
  );
  const executor = useRef<Executor | null>(null);
  const latest = useRef({
    owner,
    compact,
    onStateChange: props.onStateChange,
  });
  latest.current = {
    owner,
    compact,
    onStateChange: props.onStateChange,
  };
  const [view, setView] = useState(EMPTY_STATE);
  const [activePreset, setActivePreset] = useState<ActiveWorkspacePreset>("custom");
  const published = useRef(EMPTY_STATE);
  const [visiblePanels, setVisiblePanels] = useState<PanelId[]>([...PERIPHERAL_PANELS]);
  const [floatPreviewPanelId, setFloatPreviewPanelId] = useState<WorkspacePanelId | null>(null);
  const floatPreviewElRef = useRef<HTMLDivElement | null>(null);
  const floatDragSourceRef = useRef<{
    panelId: WorkspacePanelId;
    size?: { width: number; height: number };
    hostRect: DOMRect;
    canvasRect: DOMRect;
    workspaceBounds: { width: number; height: number };
  } | null>(null);
  const floatPreviewRef = useRef<{ panelId: WorkspacePanelId; rect: WorkspaceRect } | null>(null);
  const restoring = useRef(false);
  const pointerDown = useRef(false);
  const interaction = useRef(false);
  const pendingFrame = useRef<number | null>(null);
  const undo = useRef<string | number | null>(null);
  const hydration = useRef<{ api: DockviewApi; session: string; revision: number } | null>(null);

  const publish = useCallback(
    (save = false) => {
      const engine = executor.current;
      if (!api || !engine) return;
      engine.syncConstraints();
      const snapshot = save || !engine.isCanvasMaximized() ? engine.capture() : undefined;
      setActivePreset(snapshot ? getActiveWorkspacePreset(snapshot, context) : "focus");
      const opened = PERIPHERAL_PANELS.filter((id) => engine.isVisible(id));
      const canvasRect = api.getPanel("canvas")?.group.element.getBoundingClientRect();
      const rightDockInset =
        canvasRect && canvasRect.width > 0 && typeof window !== "undefined"
          ? Math.max(0, Math.round(window.innerWidth - canvasRect.right))
          : undefined;
      const next = {
        sides: engine.getSides(),
        taskQueueVisible: opened.includes("task-queue"),
        inspectorVisible: opened.includes("inspector"),
        aiTaskVisible: opened.includes("ai-task"),
        videoTrackerVisible: opened.includes("video-tracker"),
        videoTrackerContentVisible: isPanelContentVisible(api.getPanel("video-tracker")?.api),
        pluginPanelVisible: opened.includes("plugin-panel"),
        pluginLayout: {
          userId,
          context,
          compact: engine.isCompact(),
          detachedPanelKeys: engine.listDetachedPluginPanelKeys(),
          pluginHost: engine.getPluginHostState(),
        },
        triViewVisible: opened.includes("tri-view"),
        cameraViewVisible: opened.includes("camera-view"),
        cameraPresentation: engine.getCameraPresentation(),
        cameraDisplayState: engine.getCameraDisplayState(),
        canvasMaximized: engine.isCanvasMaximized(),
        taskQueueWidth: api.getPanel("task-queue")?.api.width ?? 220,
        inspectorWidth: api.getPanel("inspector")?.api.width ?? 260,
        rightDockInset,
        disabled: latest.current.owner.readOnly,
      };
      if (JSON.stringify(published.current) !== JSON.stringify(next)) {
        published.current = next;
        setView(next);
        latest.current.onStateChange?.(next);
      }
      setVisiblePanels((previous) => (previous.join() === opened.join() ? previous : opened));
      return snapshot;
    },
    [api, context, userId],
  );

  const persist = useCallback(() => {
    if (pendingFrame.current !== null) cancelAnimationFrame(pendingFrame.current);
    pendingFrame.current = requestAnimationFrame(() => {
      pendingFrame.current = null;
      if (restoring.current || pointerDown.current || !executor.current) return;
      try {
        const save =
          interaction.current && !executor.current.isCompact() && !latest.current.owner.readOnly;
        interaction.current = false;
        const snapshot = publish(save);
        if (save && snapshot) latest.current.owner.save(snapshot);
      } catch {
        latest.current.owner.failRestore();
      }
    });
  }, [publish]);

  const run = useCallback(
    (action: (engine: Executor) => void, allowCompact = false) => {
      const engine = executor.current;
      if (!engine || latest.current.owner.readOnly || (!allowCompact && engine.isCompact())) return;
      restoring.current = true;
      try {
        action(engine);
        const snapshot = publish(true);
        if (snapshot && !engine.isCompact()) latest.current.owner.save(snapshot);
      } catch {
        latest.current.owner.failRestore();
      } finally {
        restoring.current = false;
      }
    },
    [publish],
  );

  const previousWidths = useRef(props.legacy.common);
  useEffect(() => {
    const previous = previousWidths.current;
    const next = props.legacy.common;
    previousWidths.current = next;
    if (!previous || !next) return;
    for (const side of ["left", "right"] as const) {
      const key = side === "left" ? "leftWidthPct" : "rightWidthPct";
      if (next[key] !== undefined && next[key] !== previous[key])
        run((engine) => engine.resizeSide(side, next[key]!));
    }
  }, [props.legacy.common, run]);

  const commands = useMemo<WorkbenchWorkspaceCommands>(
    () => ({
      toggleSide: (side) => run((engine) => engine.toggleSide(side)),
      setCameraPresentation: (mode) => run((engine) => engine.setCameraPresentation(mode)),
      applyThreeDPreset: (id) => run((engine) => engine.applyThreeDPreset(id)),
      show: (id) => {
        if (supportsPanel(id)) run((engine) => engine.show(id), true);
      },
      hide: (id) => run((engine) => engine.hide(id), true),
      toggle: (id) => {
        if (supportsPanel(id))
          run((engine) => (engine.isVisible(id) ? engine.hide(id) : engine.show(id)), true);
      },
      detachPluginPanel: (panelKey, mode) =>
        run((engine) => engine.detachPluginPanel(panelKey, mode)),
      redockPluginPanel: (panelKey) => run((engine) => engine.redockPluginPanel(panelKey), true),
      focusPluginPanel: (panelKey) => {
        const engine = executor.current;
        if (!engine) return false;
        return engine.focusPluginPanel(panelKey);
      },
      setPluginHostState: (state) => {
        const engine = executor.current;
        if (!engine) return;
        engine.setPluginHostState(state);
        const snapshot = publish(true);
        if (snapshot && !latest.current.owner.readOnly) latest.current.owner.save(snapshot);
      },
    }),
    [supportsPanel, publish, run],
  );
  useImperativeHandle(commandsRef, () => commands, [commands]);

  const dismissUndo = useCallback(() => {
    if (undo.current !== null) toast.dismiss(undo.current);
    undo.current = null;
  }, []);
  const preset = (id: WorkspacePresetId) =>
    run((engine) => {
      const before = engine.capture();
      engine.applyPreset(id);
      undo.current = toast(`已切换到${PRESET_LABELS[id]}布局`, {
        id: undo.current ?? undefined,
        action: { label: "撤销", onClick: () => run((current) => current.restore(before)) },
        duration: 8000,
        position: "bottom-center",
      });
    });
  const reset = () => {
    if (
      compact ||
      !owner.initialized ||
      owner.readOnlyReason === "newer-schema" ||
      !executor.current
    )
      return;
    restoring.current = true;
    try {
      dismissUndo();
      executor.current.applyPreset("standard");
      owner.reset(executor.current.capture());
      publish();
    } catch {
      owner.failRestore();
    } finally {
      restoring.current = false;
    }
  };

  const named = useWorkbenchNamedPresets();
  const report = (failure: NamedPresetFailure | null, done: string) => {
    if (failure === null) toast.success(done, { position: "bottom-center" });
    else toast.error(NAMED_PRESET_ERRORS[failure], { position: "bottom-center" });
  };
  const applyNamedPreset = (entry: WorkbenchNamedPreset) => {
    const snapshot = entry.snapshot;
    if (!snapshot || entry.context !== context) return;
    run((engine) => {
      const before = engine.capture();
      engine.restore(snapshot);
      undo.current = toast(`已应用「${entry.name}」布局`, {
        id: undo.current ?? undefined,
        action: { label: "撤销", onClick: () => run((current) => current.restore(before)) },
        duration: 8000,
        position: "bottom-center",
      });
    });
  };
  const namedPresetControls: NamedPresetControls = {
    presets: named.presets,
    context,
    count: named.count,
    full: named.full,
    busy: named.saving,
    disabled: owner.readOnly || compact || !named.loaded,
    onSave: (name) => {
      const engine = executor.current;
      if (!engine || owner.readOnly || compact) return;
      void named
        .save(name, context, engine.capture())
        .then((failure) => report(failure, `已保存布局预设「${name.trim()}」`));
    },
    onApply: applyNamedPreset,
    onRename: (id, name) =>
      void named.rename(id, name).then((failure) => report(failure, "已重命名布局预设")),
    onRemove: (entry) =>
      void named.remove(entry.id).then((failure) => report(failure, `已删除「${entry.name}」`)),
  };
  useLayoutEffect(() => {
    if (!api) return;
    const session = `${userId ?? "anonymous"}:${context}`;
    const previous = hydration.current;
    if (
      previous?.api === api &&
      previous.session === session &&
      previous.revision === owner.restoreRevision
    )
      return;
    restoring.current = true;
    interaction.current = false;
    dismissUndo();
    const engine =
      previous?.api === api && previous.session === session
        ? executor.current!
        : createWorkbenchLayoutExecutor(api, bounds);
    executor.current = engine;
    try {
      let maximizeAfterHydration = false;
      if (
        !previous ||
        previous.api !== api ||
        previous.session !== session ||
        !owner.readOnlyReason
      ) {
        engine.setPresentation(owner.snapshot);
        if (engine.isCanvasMaximized()) engine.toggleCanvasMaximized();
        const layout = structuredClone(owner.snapshot.layout);
        maximizeAfterHydration = !!layout.grid.maximizedNode;
        delete layout.grid.maximizedNode;
        api.fromJSON(layout, { reuseExistingPanels: true });
        engine.setReturns(owner.snapshot.returns, owner.snapshot);
      } else {
        engine.setPresentation(owner.snapshot);
        engine.recover(owner.snapshot);
      }
      hydration.current = { api, session, revision: owner.restoreRevision };
      const workspaceWidth = bounds().width;
      for (const panel of api.panels) {
        const specId: PanelId = isDetachedPluginPanelId(panel.id)
          ? "plugin-panel"
          : (panel.id as PanelId);
        const spec = WORKBENCH_PANEL_REGISTRY[specId];
        panel.api.setTitle(workbenchPanelTitle(panel.id as WorkspacePanelId, context));
        panel.api.setRenderer(spec.renderer);
        panel.api.setConstraints({
          minimumWidth: panelMinimumWidth(specId, workspaceWidth),
          minimumHeight: spec.minHeight,
        });
      }
      const canvas = api.groups.find((group) => group.id === "canvas");
      if (canvas) {
        canvas.api.locked = true;
        canvas.header.hidden = true;
      }
      const parking = api.groups.find((group) => group.id === "parking");
      if (parking) {
        parking.api.locked = "no-drop-target";
        parking.header.hidden = true;
        parking.api.setVisible(false);
      }
      for (const id of PERIPHERAL_PANELS) {
        if (id === "plugin-panel") continue;
        if (!availablePanels.includes(id) && api.getPanel(id)?.group.id !== "parking")
          engine.hide(id);
      }
      syncPluginAvailability(engine);
      if (maximizeAfterHydration) {
        engine.syncConstraints();
        engine.toggleCanvasMaximized();
      }
      if (compact && owner.initialized) engine.enterCompact();
      publish();
    } catch {
      hydration.current = { api, session, revision: owner.restoreRevision };
      owner.failRestore();
    } finally {
      restoring.current = false;
    }
  }, [
    api,
    availablePanels,
    bounds,
    compact,
    context,
    dismissUndo,
    owner,
    publish,
    syncPluginAvailability,
    userId,
  ]);

  useLayoutEffect(() => {
    const engine = executor.current;
    if (!api || !engine || !layoutInitialized) return;
    restoring.current = true;
    try {
      syncPluginAvailability(engine);
      publish();
    } catch {
      failLayoutRestore();
    } finally {
      restoring.current = false;
    }
  }, [api, layoutInitialized, failLayoutRestore, publish, syncPluginAvailability]);

  useLayoutEffect(() => {
    const engine = executor.current;
    if (!api || !engine || !owner.initialized || compact === engine.isCompact()) return;
    restoring.current = true;
    interaction.current = false;
    try {
      dismissUndo();
      if (compact && !engine.isCompact()) engine.enterCompact();
      if (!compact && engine.isCompact()) {
        if (engine.exitCompact()) owner.save(engine.capture());
      }
      publish();
    } catch {
      owner.failRestore();
    } finally {
      restoring.current = false;
    }
  }, [api, compact, owner, publish, dismissUndo]);

  useEffect(() => {
    if (!api) return;
    api.updateOptions({ locked: owner.readOnly || compact, disableDnd: owner.readOnly || compact });
    publish();
  }, [api, owner.readOnly, compact, publish]);

  useEffect(() => {
    if (!api) return;
    const blocked = () => latest.current.owner.readOnly || latest.current.compact;
    const setOverlayPassthrough = (active: boolean) => {
      host.current?.classList.toggle(styles.dragPassthrough, active);
      document.documentElement.toggleAttribute("data-workbench-panel-dragging", active);
    };
    const armOverlayPassthrough = (nativeEvent: DragEvent | PointerEvent) => {
      if (!(nativeEvent instanceof DragEvent) || nativeEvent.shiftKey) return;
      setOverlayPassthrough(true);
    };
    const guardShiftFloat = (event: PointerEvent) => {
      if (!event.shiftKey || !(event.target instanceof HTMLElement)) return;
      if (event.target.closest("[data-multimodal-canvas-dock]")) return;
      const tab = event.target.closest<HTMLElement>(".dv-tab");
      const groupSpace = event.target.closest(".dv-void-container");
      const cameraGroup =
        groupSpace &&
        api.groups.some(
          (group) =>
            group.element.contains(groupSpace) &&
            group.panels.some((panel) => panel.id === "camera-view"),
        );
      if (tab?.dataset.tabPanelId === "camera-view" || cameraGroup) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const workspaceHost = host.current;
    workspaceHost?.addEventListener("pointerdown", guardShiftFloat, true);
    let restoreDragSizes: ReturnType<Executor["preserveGridSizes"]> | undefined;
    let movedPanel: string | undefined;
    let movedGroup: string | undefined;
    let handledDragOverEvent: Event | null = null;
    const guardDrop = (event: DockviewWillDropEvent | DockviewWillShowOverlayLocationEvent) => {
      const source = event.getData();
      const target = event.group;
      if (
        blocked() ||
        (source && source.viewId !== api.id) ||
        (source?.panelId && !api.getPanel(source.panelId)) ||
        source?.panelId === "canvas" ||
        source?.groupId === "canvas" ||
        target?.id === "parking" ||
        (target?.id === "canvas" && event.position === "center") ||
        target?.api.location.type === "popout" ||
        (target?.api.location.type === "floating" &&
          (source?.panelId === "camera-view" ||
            api.groups
              .find((group) => group.id === source?.groupId)
              ?.panels.some((panel) => panel.id === "camera-view"))) ||
        (target?.api.location.type === "floating" && event.position !== "center")
      )
        event.preventDefault();
    };
    const applyFloatPreviewStyle = (element: HTMLDivElement, rect: WorkspaceRect) => {
      element.style.transform = `translate3d(${rect.left}px, ${rect.top}px, 0)`;
      const nextWidth = `${rect.width}px`;
      const nextHeight = `${rect.height}px`;
      if (element.style.width !== nextWidth) element.style.width = nextWidth;
      if (element.style.height !== nextHeight) element.style.height = nextHeight;
    };
    const updateFloatPreview = (
      next: { panelId: WorkspacePanelId; rect: WorkspaceRect } | null,
    ) => {
      const previous = floatPreviewRef.current;
      if (
        previous === next ||
        (previous &&
          next &&
          previous.panelId === next.panelId &&
          previous.rect.left === next.rect.left &&
          previous.rect.top === next.rect.top &&
          previous.rect.width === next.rect.width &&
          previous.rect.height === next.rect.height)
      )
        return;
      floatPreviewRef.current = next;
      if (next && floatPreviewElRef.current) {
        applyFloatPreviewStyle(floatPreviewElRef.current, next.rect);
      }
      const nextPanelId = next?.panelId ?? null;
      if ((previous?.panelId ?? null) !== nextPanelId) {
        setFloatPreviewPanelId(nextPanelId);
      }
    };
    const recordFloatDragSource = (
      panelId: WorkspacePanelId,
      group: {
        api: { location: { type: string }; width: number; height: number };
        panels: unknown[];
        element: HTMLElement;
      },
    ) => {
      const spec =
        WORKBENCH_PANEL_REGISTRY[isDetachedPluginPanelId(panelId) ? "plugin-panel" : panelId];
      if (!spec.capabilities.float && panelId !== "camera-view") {
        floatDragSourceRef.current = null;
        return;
      }
      const canvasEl = api.groups.find((entry) => entry.id === "canvas")?.element;
      const hostRect = host.current?.getBoundingClientRect();
      const canvasRect = canvasEl?.getBoundingClientRect();
      if (
        !hostRect ||
        hostRect.width <= 0 ||
        hostRect.height <= 0 ||
        !canvasRect ||
        canvasRect.width <= 0 ||
        canvasRect.height <= 0
      ) {
        floatDragSourceRef.current = null;
        return;
      }
      const isStandaloneFloat = group.api.location.type === "floating" && group.panels.length === 1;
      let size: { width: number; height: number } | undefined;
      if (isStandaloneFloat) {
        const containerRect = group.element
          .closest<HTMLElement>(".dv-resize-container")
          ?.getBoundingClientRect();
        if (containerRect && containerRect.width > 0 && containerRect.height > 0) {
          size = {
            width: Math.round(containerRect.width),
            height: Math.round(containerRect.height),
          };
        } else if (group.api.width > 0 && group.api.height > 0) {
          size = { width: Math.round(group.api.width), height: Math.round(group.api.height) };
        }
      }
      floatDragSourceRef.current = {
        panelId,
        size,
        hostRect,
        canvasRect,
        workspaceBounds: bounds(),
      };
      updateFloatPreview(null);
    };
    const subscriptions = [
      api.onWillMutateLayout((event) => {
        if (
          !blocked() &&
          event.origin === "user" &&
          ["move", "float", "remove"].includes(event.kind)
        )
          restoreDragSizes ??= executor.current?.preserveGridSizes();
      }),
      api.onDidMutateLayout(() => {
        const restore = restoreDragSizes;
        restoreDragSizes = undefined;
        if (!restore) return;
        try {
          executor.current?.reassertReservedGroups();
          restore(movedPanel ? api.getPanel(movedPanel)?.group.id : movedGroup);
        } catch {
          latest.current.owner.failRestore();
        }
        movedPanel = movedGroup = undefined;
      }),
      api.onWillDragPanel((event) => {
        if (blocked() || event.panel.id === "canvas") {
          event.nativeEvent.preventDefault();
          return;
        }
        armOverlayPassthrough(event.nativeEvent);
        recordFloatDragSource(event.panel.id as WorkspacePanelId, event.panel.group);
      }),
      api.onWillDragGroup((event) => {
        if (blocked() || event.group.id === "canvas" || event.group.id === "parking") {
          event.nativeEvent.preventDefault();
          return;
        }
        armOverlayPassthrough(event.nativeEvent);
        const activeId = event.group.activePanel?.id as WorkspacePanelId | undefined;
        if (activeId && event.group.panels.length === 1) {
          recordFloatDragSource(activeId, event.group);
        } else {
          floatDragSourceRef.current = null;
          updateFloatPreview(null);
        }
      }),
      api.onWillShowOverlay((event) => {
        const isCanvasCenter = event.group?.id === "canvas" && event.position === "center";
        guardDrop(event);
        if (isCanvasCenter) return;
        handledDragOverEvent = event.nativeEvent;
        updateFloatPreview(null);
        if (event.defaultPrevented) return;
        const horizontal = event.position === "left" || event.position === "right";
        const width = defaultDockWidth(api.width);
        dropOverlays.content.size = horizontal
          ? { type: "pixels", value: width }
          : { type: "percentage", value: 50 };
        dropOverlays.edge.size = horizontal
          ? { type: "pixels", value: width }
          : { type: "pixels", value: 20 };
      }),
      api.onWillDrop((event) => {
        updateFloatPreview(null);
        guardDrop(event);
        if (!event.defaultPrevented) {
          restoreDragSizes ??= executor.current?.preserveGridSizes();
          const source = event.position !== "center" ? event.getData() : undefined;
          movedPanel = source?.panelId ?? undefined;
          movedGroup = source?.groupId;
        }
      }),
      api.onDidLayoutChange(persist),
      api.onDidActivePanelChange(persist),
      api.onDidMovePanel(persist),
    ];
    const clearDragState = () => {
      restoreDragSizes = undefined;
      movedPanel = movedGroup = undefined;
      handledDragOverEvent = null;
      pointerDown.current = false;
      setOverlayPassthrough(false);
      floatDragSourceRef.current = null;
      updateFloatPreview(null);
    };
    const handleWorkspaceDragOver = (event: DragEvent) => {
      const dragSource = floatDragSourceRef.current;
      if (blocked() || !dragSource) {
        updateFloatPreview(null);
        return;
      }
      if (event === handledDragOverEvent) {
        updateFloatPreview(null);
        return;
      }
      const { hostRect, canvasRect, workspaceBounds } = dragSource;
      const insideCanvas =
        event.clientX >= canvasRect.left &&
        event.clientX <= canvasRect.right &&
        event.clientY >= canvasRect.top &&
        event.clientY <= canvasRect.bottom;
      if (!insideCanvas) {
        updateFloatPreview(null);
        return;
      }
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
      const rect = resolveFloatingPanelRect(dragSource.panelId, workspaceBounds, {
        pointer: {
          left: event.clientX - hostRect.left,
          top: event.clientY - hostRect.top,
        },
        size: dragSource.size,
      });
      updateFloatPreview({ panelId: dragSource.panelId, rect });
    };
    const handleWorkspaceDragLeave = (event: DragEvent) => {
      if (workspaceHost && !workspaceHost.contains(event.relatedTarget as Node | null)) {
        updateFloatPreview(null);
      }
    };
    const release = (event?: Event) => {
      if (event?.type === "drop") {
        const preview = floatPreviewRef.current;
        if (preview && !blocked() && api.getPanel(preview.panelId)) {
          event.preventDefault();
          event.stopPropagation();
          clearDragState();
          if (preview.panelId === "camera-view") {
            run((engine) => engine.setCameraPresentation("floating"));
          } else {
            run((engine) => engine.float(preview.panelId, preview.rect));
          }
          return;
        }
      }
      clearDragState();
      persist();
    };
    workspaceHost?.addEventListener("dragover", handleWorkspaceDragOver);
    workspaceHost?.addEventListener("dragleave", handleWorkspaceDragLeave);
    window.addEventListener("pointerup", release);
    window.addEventListener("dragend", release);
    window.addEventListener("drop", release, true);
    return () => {
      subscriptions.forEach((subscription) => subscription.dispose());
      workspaceHost?.removeEventListener("dragover", handleWorkspaceDragOver);
      workspaceHost?.removeEventListener("dragleave", handleWorkspaceDragLeave);
      window.removeEventListener("pointerup", release);
      window.removeEventListener("dragend", release);
      window.removeEventListener("drop", release, true);
      workspaceHost?.removeEventListener("pointerdown", guardShiftFloat, true);
      setOverlayPassthrough(false);
      if (pendingFrame.current !== null) cancelAnimationFrame(pendingFrame.current);
    };
  }, [api, bounds, persist, dropOverlays, run]);

  useEffect(() => {
    if (!host.current || !api) return;
    const observer = new ResizeObserver(() => {
      if (executor.current?.isCompact()) executor.current.resizeCompact();
    });
    observer.observe(host.current);
    return () => observer.disconnect();
  }, [api]);
  useEffect(() => dismissUndo, [dismissUndo]);
  useLayoutEffect(() => {
    if (!api || !host.current || !context.endsWith(":3d")) return;
    const workspaceHost = host.current;
    const geometry = createWorkbenchViewportRegions(api, workspaceHost);
    regions.current = geometry;
    let frame: number | null = null;
    let disposed = false;
    let signature = "";
    const update = () => {
      frame = null;
      if (disposed) return;
      const next = JSON.stringify([
        api.groups.map((group) => {
          const rect = group.element.getBoundingClientRect();
          const floating = group.element.closest<HTMLElement>(".dv-resize-container");
          return [
            group.id,
            group.activePanel?.id,
            group.api.isVisible,
            rect.x,
            rect.y,
            rect.width,
            rect.height,
            floating?.style.zIndex,
          ];
        }),
        [...workspaceHost.querySelectorAll<HTMLElement>(".dv-render-overlay")]
          .filter((overlay) => !overlay.closest("[data-multimodal-canvas-dock]"))
          .map((overlay) => {
            const rect = overlay.getBoundingClientRect();
            return [
              rect.x,
              rect.y,
              rect.width,
              rect.height,
              overlay.style.display,
              overlay.style.zIndex,
            ];
          }),
      ]);
      if (signature === next) return;
      signature = next;
      geometry.update();
      setLayoutKey((value) => value + 1);
    };
    const schedule = () => {
      if (!disposed && frame === null) frame = requestAnimationFrame(update);
    };
    const subscriptions = [
      api.onDidLayoutChange(schedule),
      api.onDidActivePanelChange(schedule),
      api.onDidActiveGroupChange(schedule),
    ];
    const observer = new ResizeObserver(schedule);
    observer.observe(host.current);
    const movement = new MutationObserver((records) => {
      if (
        records.some(
          (record) =>
            !(
              record.target instanceof HTMLElement &&
              record.target.closest("[data-multimodal-canvas-dock]")
            ) &&
            (record.type === "childList" ||
              (record.target instanceof HTMLElement &&
                record.target.matches(".dv-resize-container, .dv-render-overlay"))),
        )
      )
        schedule();
    });
    movement.observe(host.current, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["style", "aria-level"],
    });
    window.addEventListener("resize", schedule);
    update();
    return () => {
      disposed = true;
      if (frame !== null) cancelAnimationFrame(frame);
      subscriptions.forEach((entry) => entry.dispose());
      observer.disconnect();
      movement.disconnect();
      window.removeEventListener("resize", schedule);
      geometry.dispose();
      regions.current = null;
    };
  }, [api, context]);
  useEffect(
    () =>
      useActiveIssueStore.subscribe((next, previous) => {
        if (next.tabRequestTick !== previous.tabRequestTick) commands.show("discussion");
      }),
    [commands],
  );

  const layoutItems: DropdownItem[] = [
    ...(Object.keys(PRESET_LABELS) as WorkspacePresetId[])
      .filter((id) => presetSupportsContext(id, context))
      .map((id) => ({
        id,
        label: id === "focus" && view.canvasMaximized ? "恢复画布布局" : `${PRESET_LABELS[id]}布局`,
        disabled: owner.readOnly || compact,
        onSelect: () => preset(id),
      })),
    { id: "separator", label: "", divider: true },
    ...(context.endsWith(":3d")
      ? [
          ...THREE_D_LAYOUT_PRESETS.map((entry) => ({
            id: `3d-${entry.id}`,
            label: entry.label,
            disabled: owner.readOnly || compact,
            onSelect: () =>
              run((engine) => {
                const before = engine.capture();
                engine.applyThreeDPreset(entry.id);
                undo.current = toast(`已切换到${entry.label}`, {
                  id: undo.current ?? undefined,
                  duration: 8000,
                  position: "bottom-center",
                  action: {
                    label: "撤销",
                    onClick: () => run((current) => current.restore(before)),
                  },
                });
              }),
          })),
          {
            id: "camera-presentation",
            label:
              view.cameraDisplayState === "docked" || view.cameraDisplayState === "docked-collapsed"
                ? "全部相机悬浮"
                : "全部相机停靠",
            disabled: owner.readOnly || compact,
            onSelect: () =>
              commands.setCameraPresentation(
                view.cameraDisplayState === "docked" ||
                  view.cameraDisplayState === "docked-collapsed"
                  ? "floating"
                  : "docked",
              ),
          },
          { id: "separator-3d", label: "", divider: true },
        ]
      : []),
    ...availablePanels.map((id) => ({
      id,
      label: workbenchPanelTitle(id, context),
      active: visiblePanels.includes(id),
      disabled: owner.readOnly,
      onSelect: () => commands.toggle(id),
    })),
    { id: "separator-reset", label: "", divider: true },
    ...(context.endsWith(":3d")
      ? [
          {
            id: "reset-cameras",
            label: "恢复相机排列",
            disabled: owner.readOnly || !threeDActions,
            onSelect: () => threeDActions?.resetCameras(),
          },
        ]
      : []),
    {
      id: "reset",
      label: "重置为标准布局",
      disabled: !owner.initialized || compact || owner.readOnlyReason === "newer-schema",
      onSelect: reset,
    },
  ];
  const menu = (
    <DropdownMenu
      content={({ close }) => (
        <WorkbenchLayoutQuickMenu
          items={layoutItems.filter((item) => ["standard", "focus"].includes(item.id))}
          activePreset={activePreset}
          namedPresets={namedPresetControls}
          close={close}
          onOpenSettings={props.onOpenLayoutSettings}
        />
      )}
      panelAriaLabel="布局快捷设置"
      panelClassName="min-w-[296px] p-0"
      trigger={(trigger) => (
        <button
          {...trigger}
          type="button"
          data-workbench-layout-control
          aria-label="布局"
          title="布局"
          className="inline-flex h-(--sc-ctrl-h-xs) shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 text-sm text-muted-foreground hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring @max-[1100px]:w-(--sc-ctrl-h-xs) @max-[1100px]:justify-center @max-[1100px]:p-0"
        >
          <span className="@max-[1100px]:hidden">布局</span>
          <Icon name="grid" size={14} className="hidden @max-[1100px]:block" />
          <Icon name="chevDown" size={12} className="@max-[1100px]:hidden" />
        </button>
      )}
    />
  );
  const hiddenPanels = useMemo(
    () => availablePanels.filter((id) => !visiblePanels.includes(id)),
    [availablePanels, visiblePanels],
  );
  return (
    <Workbench3DLayoutContext.Provider
      value={{
        renderSurface,
        targets,
        setTarget,
        panelVisible,
        setPanelVisible,
        layoutKey,
        getVisibleRegions,
        cameraPresentation: view.cameraPresentation,
        cameraDisplayState: view.cameraDisplayState,
        cameraVisible: view.cameraViewVisible,
        disabled: view.disabled || compact,
        commands,
        registerActions,
      }}
    >
      <SlotsContext.Provider value={slots}>
        <DetachedPluginRenderContext.Provider
          value={{
            render: props.renderDetachedPluginPanel,
            resolveTitle: props.resolveDetachedPluginTitle,
            availableKeys: props.availablePluginPanelKeys,
          }}
        >
          <PanelActionContext.Provider
            value={{
              hide: commands.hide,
              hiddenPanels,
              addPanel: (id, target) => {
                if (compact) commands.show(id);
                else run((engine) => engine.tab(id, target));
              },
              toggleFloat: (id, floating) => {
                if (id === "camera-view") commands.setCameraPresentation("floating");
                else run((engine) => (floating ? engine.redock(id) : engine.float(id)));
              },
              disabled: owner.readOnly,
              compact,
              context,
            }}
          >
            {renderTopbar(
              menu,
              view,
              <WorkbenchLayoutSettings
                items={layoutItems}
                activePreset={activePreset}
                namedPresets={namedPresetControls}
              />,
            )}
            {(owner.error || owner.readOnlyReason) && (
              <div
                role={owner.error ? "alert" : "status"}
                className="flex min-h-(--sc-ctrl-h-sm) shrink-0 items-center justify-between gap-2 border-b border-border bg-muted px-3 py-px text-sm text-muted-foreground"
              >
                <span>
                  {owner.error ? (
                    <CopyableError message={owner.error} />
                  ) : owner.readOnlyReason === "newer-schema" ? (
                    "此布局来自新版，当前使用只读标准布局。"
                  ) : (
                    "保存的布局无法恢复。"
                  )}
                </span>
                {!owner.error && owner.readOnlyReason !== "newer-schema" && !compact && (
                  <button
                    type="button"
                    onClick={reset}
                    className="inline-flex h-(--sc-ctrl-h-xs) shrink-0 items-center rounded-sm px-(--sc-ctrl-px-xs) text-xs leading-none text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                  >
                    重置为标准布局
                  </button>
                )}
              </div>
            )}
            <div
              ref={host}
              className={cn(
                "min-h-0 min-w-0 flex-1 overflow-clip",
                styles.workspace,
                owner.readOnly && styles.locked,
                compact && styles.compact,
              )}
              data-workbench-workspace
              data-shared-3d={context.endsWith(":3d")}
              data-compact={compact}
              onPointerDownCapture={(event) => {
                if ((event.target as HTMLElement).closest("[data-multimodal-canvas-dock]")) return;
                if (
                  (event.target as HTMLElement).closest(
                    '.dv-tab, .dv-tabs-and-actions-container, .dv-sash, [class*="dv-resize-handle-"]',
                  )
                ) {
                  pointerDown.current = true;
                  interaction.current = true;
                }
              }}
              onKeyDown={(event) => {
                if ((event.target as HTMLElement).closest("[data-multimodal-canvas-dock]")) return;
                if (
                  (event.target as HTMLElement).closest(
                    "[data-workbench-tool-menu], [data-workbench-tool-menu-trigger]",
                  )
                )
                  return;
                if (
                  (event.target as HTMLElement).closest(
                    '[role="tab"], [role="menu"], [role="menuitem"], [data-workbench-layout-control]',
                  )
                ) {
                  interaction.current = true;
                  persist();
                  event.stopPropagation();
                }
              }}
              onDoubleClick={(event) => {
                if (!(event.target as HTMLElement).closest("[data-workbench-canvas]"))
                  event.stopPropagation();
              }}
            >
              {context.endsWith(":3d") && (
                <div
                  ref={setRenderSurface}
                  className={styles.renderSurface}
                  aria-hidden="true"
                  data-workbench-render-surface
                />
              )}
              <DockviewReact
                components={components}
                defaultTabComponent={PanelTab}
                rightHeaderActionsComponent={PanelHeaderActions}
                theme={theme}
                onReady={(event) => setApi(event.api)}
                floatingGroupBounds="boundedWithinViewport"
                floatingGroupDragHandle="tabbar"
                dndEdges={dropOverlays.edge}
                dropOverlayModel={dropOverlayModel}
              />
              {floatPreviewPanelId && (
                <div
                  ref={(node) => {
                    floatPreviewElRef.current = node;
                    const current = floatPreviewRef.current;
                    if (node && current) {
                      node.style.transform = `translate3d(${current.rect.left}px, ${current.rect.top}px, 0)`;
                      node.style.width = `${current.rect.width}px`;
                      node.style.height = `${current.rect.height}px`;
                    }
                  }}
                  data-workbench-float-preview
                  data-panel-id={floatPreviewPanelId}
                  className={styles.floatDropPreview}
                  aria-hidden="true"
                >
                  <div className={styles.floatDropPreviewHeader}>
                    <Icon name="pictureInPicture2" size={14} />
                    <span className={styles.floatDropPreviewTitle}>
                      松开悬浮显示「{workbenchPanelTitle(floatPreviewPanelId, context)}」
                    </span>
                  </div>
                </div>
              )}
            </div>
          </PanelActionContext.Provider>
        </DetachedPluginRenderContext.Provider>
      </SlotsContext.Provider>
    </Workbench3DLayoutContext.Provider>
  );
}
