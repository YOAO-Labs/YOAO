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
  type DockviewGroupPanel,
  type DockviewWillDropEvent,
  type DockviewWillShowOverlayLocationEvent,
  type IDockviewHeaderActionsProps,
  type IDockviewPanel,
  type IDockviewPanelHeaderProps,
  type IDockviewPanelProps,
} from "dockview-react";
import { Columns2, MoreHorizontal } from "lucide-react";
import { DropdownMenu, type DropdownItem } from "@/components/ui/DropdownMenu";
import { Icon } from "@/components/ui/Icon";
import { cn } from "@/lib/utils";
import type { PointCloudCameraOut } from "@/types";
import { orderCamerasByOrientation } from "./multimodalAnnotations";
import {
  CANVAS_DOCK_3D_PANEL_ID,
  CANVAS_DOCK_3D_TITLE,
  CANVAS_DOCK_COMPONENT_3D,
  CANVAS_DOCK_COMPONENT_CAMERA,
  DEFAULT_MULTIMODAL_DOCK_STATE,
  activateThreeDInDock,
  buildDefaultCanvasDockLayout,
  cameraPanelId,
  collapseToSingleGroupInDock,
  cycleActiveGroupInDock,
  cycleCameraInDock,
  deriveCanvasDockState,
  isSameCanvasDockState,
  openCameraInDock,
  parseCanvasDockPanelId,
  readCanvasDockLayout,
  reconcileCamerasInDock,
  snapshotCanvasDockApi,
  splitGroupInDock,
  toggleSplitInDock,
  writeCanvasDockLayout,
  type MultimodalCanvasDockState,
} from "./multimodalCanvasDockLayout";
import styles from "./MultimodalCanvasDockview.module.css";

export interface MultimodalCanvasDockHandle {
  activateThreeD: () => void;
  openCamera: (role: string, options?: { split?: "right" | "below" | false }) => void;
  toggleSplit: (fallbackRole: string | null) => void;
  cycleActiveGroup: () => void;
  cycleCamera: (dir: 1 | -1) => void;
  resetLayout: () => void;
}

export interface MultimodalCanvasDockviewProps {
  dockRef?: Ref<MultimodalCanvasDockHandle>;
  containerRef?: Ref<HTMLDivElement>;
  cameras: readonly PointCloudCameraOut[];
  countsByRole: Readonly<Record<string, number>>;
  canSplit: boolean;
  splitDisabledReason?: string | null;
  contextKey: string;
  taskId: string | null;
  sceneId: string | null;
  isFrameLoaded?: boolean;
  onDockStateChange: (state: MultimodalCanvasDockState) => void;
  onMissingCameraFallback?: (missingRole: string, message: string) => void;
  onThreeDViewportResize?: () => void;
  onThreeDSlotMount?: (slot: HTMLDivElement | null) => void;
  renderThreeDPanel?: (params: { visible: boolean; focused: boolean }) => ReactNode;
  renderCameraPanel: (params: {
    camera: PointCloudCameraOut;
    visible: boolean;
    focused: boolean;
  }) => ReactNode;
  overlays?: ReactNode;
}

interface CanvasDockContextValue {
  orderedCameras: readonly PointCloudCameraOut[];
  cameraByRole: ReadonlyMap<string, PointCloudCameraOut>;
  countsByRole: Readonly<Record<string, number>>;
  dockState: MultimodalCanvasDockState;
  canSplit: boolean;
  splitDisabledReason: string | null;
  onThreeDSlotMount?: (slot: HTMLDivElement | null) => void;
  renderThreeDPanel?: (params: { visible: boolean; focused: boolean }) => ReactNode;
  renderCameraPanel: MultimodalCanvasDockviewProps["renderCameraPanel"];
  openCameraInGroup: (
    role: string,
    group: DockviewGroupPanel,
    split?: "right" | "below" | false,
  ) => void;
  closeCameraPanel: (panel: IDockviewPanel) => void;
  toggleSplit: () => void;
  splitGroup: (group: DockviewGroupPanel, direction: "right" | "below") => void;
  resetLayout: () => void;
}

const CanvasDockContext = createContext<CanvasDockContextValue | null>(null);

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (!ref) return;
  if (typeof ref === "function") {
    ref(value);
  } else {
    (ref as { current: T | null }).current = value;
  }
}

function isPanelVisibleInGroup(panelApi: IDockviewPanelProps["api"]): boolean {
  return Boolean(
    panelApi.group.activePanel?.id === panelApi.id &&
    panelApi.isVisible &&
    panelApi.group.api.isVisible,
  );
}

function isPanelFocusedInDock(
  panelApi: IDockviewPanelProps["api"],
  containerApi: DockviewApi,
): boolean {
  return Boolean(
    isPanelVisibleInGroup(panelApi) &&
    panelApi.isActive &&
    panelApi.isGroupActive &&
    containerApi.activePanel?.id === panelApi.id,
  );
}

function usePanelPresence(
  api: IDockviewPanelProps["api"],
  containerApi: DockviewApi,
): { visible: boolean; focused: boolean } {
  const [presence, setPresence] = useState(() => ({
    visible: isPanelVisibleInGroup(api),
    focused: isPanelFocusedInDock(api, containerApi),
  }));

  useEffect(() => {
    let disposed = false;
    const sync = () => {
      if (disposed) return;
      const visible = isPanelVisibleInGroup(api);
      const focused = isPanelFocusedInDock(api, containerApi);
      setPresence((prev) =>
        prev.visible === visible && prev.focused === focused ? prev : { visible, focused },
      );
    };
    let groupVisibility = api.group.api.onDidVisibilityChange(sync);
    const subscriptions = [
      api.onDidVisibilityChange(sync),
      api.onDidActiveChange(sync),
      api.onDidActiveGroupChange(sync),
      api.onDidGroupChange(() => {
        groupVisibility.dispose();
        groupVisibility = api.group.api.onDidVisibilityChange(sync);
        sync();
      }),
      containerApi.onDidLayoutChange(sync),
      containerApi.onDidActivePanelChange(sync),
      containerApi.onDidActiveGroupChange(sync),
      containerApi.onDidMaximizedGroupChange(sync),
    ];
    sync();
    return () => {
      disposed = true;
      groupVisibility.dispose();
      subscriptions.forEach((sub) => sub.dispose());
    };
  }, [api, containerApi]);

  return presence;
}

function useNativePointerFocus(
  ref: React.RefObject<HTMLDivElement | null>,
  api: IDockviewPanelProps["api"],
): void {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const handlePointerDown = () => {
      if (!api.isActive || !api.isGroupActive) {
        api.setActive();
      }
    };
    el.addEventListener("pointerdown", handlePointerDown, true);
    return () => {
      el.removeEventListener("pointerdown", handlePointerDown, true);
    };
  }, [api, ref]);
}

function ThreeDCanvasPanel({ api, containerApi }: IDockviewPanelProps) {
  const ctx = useContext(CanvasDockContext);
  const hostRef = useRef<HTMLDivElement>(null);
  const { visible, focused } = usePanelPresence(api, containerApi);
  useNativePointerFocus(hostRef, api);

  const onThreeDSlotMount = ctx?.onThreeDSlotMount;
  useLayoutEffect(() => {
    const node = hostRef.current;
    if (!onThreeDSlotMount) return;
    onThreeDSlotMount(node);
    return () => onThreeDSlotMount(null);
  }, [onThreeDSlotMount]);

  const multiGroup = (ctx?.dockState.groupCount ?? 1) > 1;

  return (
    <div
      ref={hostRef}
      data-testid="multimodal-split-pane-3d"
      data-canvas-panel={CANVAS_DOCK_3D_PANEL_ID}
      data-surface-active={focused ? "true" : "false"}
      className={cn(
        styles.panelThreeD,
        multiGroup && (focused ? "border-t-2 border-t-primary" : "border-t-2 border-t-transparent"),
      )}
    >
      {ctx?.renderThreeDPanel?.({ visible, focused })}
    </div>
  );
}

function CameraCanvasPanel({ api, containerApi }: IDockviewPanelProps) {
  const ctx = useContext(CanvasDockContext);
  const hostRef = useRef<HTMLDivElement>(null);
  const { visible, focused } = usePanelPresence(api, containerApi);
  useNativePointerFocus(hostRef, api);

  const parsed = parseCanvasDockPanelId(api.id);
  const role = parsed?.kind === "camera" ? parsed.role : null;
  const camera = role ? ctx?.cameraByRole.get(role) : undefined;
  if (!ctx || !role || !camera) return null;

  const multiGroup = ctx.dockState.groupCount > 1;
  const isPrimaryCameraPane =
    focused ||
    (ctx.dockState.activeSurface === "3d" && ctx.dockState.activeCameraRole === role) ||
    ctx.dockState.visibleCameraRoles.size <= 1;

  return (
    <div
      ref={hostRef}
      data-testid={
        isPrimaryCameraPane ? "multimodal-split-pane-2d" : `multimodal-split-pane-2d-${role}`
      }
      data-multimodal-camera-pane={role}
      data-canvas-panel={api.id}
      data-camera-role={role}
      data-surface-active={focused ? "true" : "false"}
      className={cn(
        styles.panelCamera,
        multiGroup && (focused ? "border-t-2 border-t-primary" : "border-t-2 border-t-transparent"),
      )}
    >
      {ctx.renderCameraPanel({ camera, visible, focused })}
    </div>
  );
}

function CanvasPanelTab({ api, containerApi }: IDockviewPanelHeaderProps) {
  const ctx = useContext(CanvasDockContext);
  const tabInnerRef = useRef<HTMLDivElement>(null);
  const [tabState, setTabState] = useState(() => ({
    isActive: api.isActive,
    isGroupActive: api.isGroupActive,
    groupCount: containerApi.groups.length,
  }));

  useLayoutEffect(() => {
    const dvTab = tabInnerRef.current?.closest<HTMLElement>(".dv-tab");
    if (dvTab) {
      dvTab.dataset.multimodalCanvasTab = "";
    }
  }, []);

  useEffect(() => {
    let disposed = false;
    const sync = () => {
      if (disposed) return;
      const next = {
        isActive: api.isActive,
        isGroupActive: api.isGroupActive,
        groupCount: containerApi.groups.length,
      };
      setTabState((prev) =>
        prev.isActive === next.isActive &&
        prev.isGroupActive === next.isGroupActive &&
        prev.groupCount === next.groupCount
          ? prev
          : next,
      );
    };
    const subscriptions = [
      api.onDidActiveChange(sync),
      api.onDidActiveGroupChange(sync),
      api.onDidGroupChange(sync),
      containerApi.onDidLayoutChange(sync),
      containerApi.onDidActivePanelChange(sync),
      containerApi.onDidActiveGroupChange(sync),
    ];
    sync();
    return () => {
      disposed = true;
      subscriptions.forEach((sub) => sub.dispose());
    };
  }, [api, containerApi]);

  const parsed = parseCanvasDockPanelId(api.id);
  const showFocusDot = tabState.groupCount > 1 && tabState.isActive && tabState.isGroupActive;

  if (!parsed || parsed.kind === "3d") {
    return (
      <div
        ref={tabInnerRef}
        className={styles.panelTab}
        data-testid="multimodal-tab-3d"
        data-multimodal-canvas-tab=""
        title="3D 点云视图 (Alt+0)"
        onClick={(event) => {
          if (!api.isActive || !api.isGroupActive) {
            api.setActive();
          }
          if (event.detail > 0) {
            tabInnerRef.current?.closest<HTMLElement>(".dv-tab")?.blur();
          }
        }}
      >
        {showFocusDot && (
          <span
            aria-hidden="true"
            data-testid="multimodal-tab-focus-dot-3d"
            className="size-1.5 shrink-0 rounded-full bg-primary"
          />
        )}
        <Icon name="cube" size={13} />
        <span className={styles.panelTabLabel}>{CANVAS_DOCK_3D_TITLE}</span>
      </div>
    );
  }

  const role = parsed.role;
  const camera = ctx?.cameraByRole.get(role);
  const label = camera?.name || role;
  const count = ctx?.countsByRole[role] ?? 0;
  const calibrated = Boolean(camera?.calibration);

  const handleClose = () => {
    const panel = containerApi.getPanel(api.id);
    if (panel) ctx?.closeCameraPanel(panel);
  };

  return (
    <div
      ref={tabInnerRef}
      className={styles.panelTab}
      data-testid={`multimodal-tab-${role}`}
      data-multimodal-canvas-tab=""
      title={`${label}${calibrated ? "" : "（未标定）"}`}
      onClick={(event) => {
        if (!api.isActive || !api.isGroupActive) {
          api.setActive();
        }
        if (event.detail > 0) {
          tabInnerRef.current?.closest<HTMLElement>(".dv-tab")?.blur();
        }
      }}
      onAuxClick={(event) => {
        if (event.button === 1) {
          event.preventDefault();
          event.stopPropagation();
          handleClose();
        }
      }}
    >
      {showFocusDot && (
        <span
          aria-hidden="true"
          data-testid={`multimodal-tab-focus-dot-${role}`}
          className="size-1.5 shrink-0 rounded-full bg-primary"
        />
      )}
      <Icon name="image" size={13} />
      <span className={styles.panelTabLabel}>{label}</span>
      <span
        data-testid={`multimodal-tab-count-${role}`}
        className={cn(
          "inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-sm px-1 font-sans text-xs leading-none tabular-nums",
          count > 0
            ? "bg-secondary font-medium text-foreground"
            : "bg-muted font-normal text-muted-foreground",
        )}
      >
        {count}
      </span>
      {!calibrated && (
        <span
          data-testid={`multimodal-tab-uncalibrated-${role}`}
          className="inline-flex h-4 shrink-0 items-center rounded-sm bg-status-caution-soft px-1 text-xs leading-none font-medium text-status-caution"
        >
          未标定
        </span>
      )}
      <button
        type="button"
        aria-label={`关闭${label}`}
        title={`关闭${label}`}
        data-testid={`multimodal-tab-close-${role}`}
        className={styles.panelTabClose}
        onPointerDown={(event) => event.stopPropagation()}
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          handleClose();
        }}
      >
        <Icon name="x" size={12} />
      </button>
    </div>
  );
}

function CanvasGroupHeaderActions({ group, containerApi }: IDockviewHeaderActionsProps) {
  const ctx = useContext(CanvasDockContext);
  const [snapshot, setSnapshot] = useState(() => ({
    activePanelId: group.activePanel?.id ?? null,
    panelCount: group.panels.length,
    isActiveGroup: containerApi.activeGroup?.id === group.id || containerApi.groups.length <= 1,
    totalGroups: containerApi.groups.length,
    isMaximized: group.api.isMaximized(),
    openPanelIds: new Set(containerApi.panels.map((panel) => panel.id)),
  }));

  useEffect(() => {
    let disposed = false;
    const sync = () => {
      if (disposed) return;
      const nextActivePanelId = group.activePanel?.id ?? null;
      const nextPanelCount = group.panels.length;
      const nextIsActiveGroup =
        containerApi.activeGroup?.id === group.id || containerApi.groups.length <= 1;
      const nextTotalGroups = containerApi.groups.length;
      const nextIsMaximized = group.api.isMaximized();
      const nextOpenIds = containerApi.panels.map((panel) => panel.id);
      setSnapshot((prev) => {
        if (
          prev.activePanelId === nextActivePanelId &&
          prev.panelCount === nextPanelCount &&
          prev.isActiveGroup === nextIsActiveGroup &&
          prev.totalGroups === nextTotalGroups &&
          prev.isMaximized === nextIsMaximized &&
          prev.openPanelIds.size === nextOpenIds.length &&
          nextOpenIds.every((id) => prev.openPanelIds.has(id))
        ) {
          return prev;
        }
        return {
          activePanelId: nextActivePanelId,
          panelCount: nextPanelCount,
          isActiveGroup: nextIsActiveGroup,
          totalGroups: nextTotalGroups,
          isMaximized: nextIsMaximized,
          openPanelIds: new Set(nextOpenIds),
        };
      });
    };
    const subscriptions = [
      group.api.onDidActivePanelChange(sync),
      group.model.onDidAddPanel(sync),
      group.model.onDidRemovePanel(sync),
      containerApi.onDidLayoutChange(sync),
      containerApi.onDidActiveGroupChange(sync),
      containerApi.onDidActivePanelChange(sync),
      containerApi.onDidMaximizedGroupChange(sync),
    ];
    sync();
    return () => {
      disposed = true;
      subscriptions.forEach((sub) => sub.dispose());
    };
  }, [containerApi, group]);

  if (!ctx) return null;

  const isSplit = snapshot.totalGroups > 1;
  const closedCameras = ctx.orderedCameras.filter(
    (cam) => !snapshot.openPanelIds.has(cameraPanelId(cam.role)),
  );
  const canSplitGroup = ctx.canSplit && (snapshot.panelCount > 1 || closedCameras.length > 0);
  const activeParsed = parseCanvasDockPanelId(snapshot.activePanelId);
  const canCloseActive = activeParsed?.kind === "camera";
  const showReset = isSplit || closedCameras.length > 0;
  const splitTitle = !ctx.canSplit
    ? (ctx.splitDisabledReason ?? "需要视口宽度 ≥ 1280px 以启用并排分屏")
    : isSplit
      ? "退出并排分屏 (Alt+S)"
      : "开启 3D | 2D 并排分屏 (Alt+S)";

  const menuItems: DropdownItem[] = [
    {
      id: "split-right",
      label: "向右拆分",
      disabled: !canSplitGroup,
      onSelect: () => ctx.splitGroup(group, "right"),
    },
    {
      id: "split-below",
      label: "向下拆分",
      disabled: !canSplitGroup,
      onSelect: () => ctx.splitGroup(group, "below"),
    },
    ...(isSplit
      ? [
          {
            id: "toggle-maximize",
            label: snapshot.isMaximized ? "还原窗格" : "最大化当前窗格",
            onSelect: () => {
              if (snapshot.isMaximized) group.api.exitMaximized();
              else group.api.maximize();
            },
          },
        ]
      : []),
    ...(showReset
      ? [
          { id: "divider-reset", label: "", divider: true },
          {
            id: "reset-layout",
            label: "重置画布布局",
            onSelect: () => ctx.resetLayout(),
          },
        ]
      : []),
    ...(canCloseActive
      ? [
          { id: "divider-close", label: "", divider: true },
          {
            id: "close-active-camera",
            label: "关闭当前相机",
            onSelect: () => {
              const panel = group.activePanel;
              if (panel) ctx.closeCameraPanel(panel);
            },
          },
        ]
      : []),
  ];

  return (
    <div
      className="flex h-(--sc-ctrl-h-sm) items-center gap-0.5 pe-1"
      onPointerDown={(event) => event.stopPropagation()}
    >
      <DropdownMenu
        align="end"
        panelAriaLabel="打开相机视图"
        panelClassName="min-w-56 p-1"
        content={({ close }) => (
          <div className="flex flex-col gap-0.5" data-testid="multimodal-add-camera-menu">
            {ctx.orderedCameras.map((camera) => {
              const label = camera.name || camera.role;
              const count = ctx.countsByRole[camera.role] ?? 0;
              const calibrated = Boolean(camera.calibration);
              const isOpen = snapshot.openPanelIds.has(cameraPanelId(camera.role));
              const isVisible = ctx.dockState.visibleCameraRoles.has(camera.role);
              return (
                <div
                  key={camera.role}
                  className="flex items-center gap-1 rounded-sm hover:bg-accent"
                >
                  <button
                    type="button"
                    data-testid={`multimodal-add-camera-item-${camera.role}`}
                    onClick={() => {
                      close();
                      ctx.openCameraInGroup(camera.role, group, false);
                    }}
                    className="flex h-(--sc-ctrl-h-sm) min-w-0 flex-1 items-center gap-1.5 rounded-sm px-2 text-left text-xs leading-none text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
                  >
                    <Icon name="image" size={13} className="text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate font-medium">{label}</span>
                    {!calibrated && (
                      <span className="inline-flex h-4 shrink-0 items-center rounded-sm bg-status-caution-soft px-1 text-xs leading-none font-medium text-status-caution">
                        未标定
                      </span>
                    )}
                    <span className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-sm bg-muted px-1 font-sans text-xs leading-none tabular-nums text-muted-foreground">
                      {count}
                    </span>
                    {isVisible ? (
                      <span className="shrink-0 text-xs leading-none text-primary">显示中</span>
                    ) : isOpen ? (
                      <span className="shrink-0 text-xs leading-none text-muted-foreground">
                        已打开
                      </span>
                    ) : null}
                  </button>
                  <button
                    type="button"
                    aria-label={`向右并排打开${label}`}
                    title={
                      ctx.canSplit
                        ? `向右并排打开${label}`
                        : (ctx.splitDisabledReason ?? "当前视口宽度不足，无法分屏")
                    }
                    disabled={!ctx.canSplit}
                    data-testid={`multimodal-add-camera-split-${camera.role}`}
                    onClick={() => {
                      close();
                      ctx.openCameraInGroup(camera.role, group, "right");
                    }}
                    className="me-1 inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-strong hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <Columns2 className="size-3.5" />
                  </button>
                </div>
              );
            })}
          </div>
        )}
        trigger={(trigger) => (
          <button
            {...trigger}
            type="button"
            aria-label="打开相机视图"
            title="打开相机视图"
            data-testid={
              snapshot.isActiveGroup
                ? "multimodal-add-camera-trigger"
                : `multimodal-add-camera-trigger-${group.id}`
            }
            className="inline-flex size-6 items-center justify-center rounded-sm text-muted-foreground hover:bg-strong hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            <Icon name="plus" size={13} />
          </button>
        )}
      />

      <button
        type="button"
        aria-pressed={isSplit}
        disabled={!ctx.canSplit}
        title={splitTitle}
        data-testid={
          snapshot.isActiveGroup
            ? "multimodal-split-toggle"
            : `multimodal-group-split-toggle-${group.id}`
        }
        onClick={(event) => {
          event.stopPropagation();
          ctx.toggleSplit();
          if (event.detail > 0) event.currentTarget.blur();
        }}
        className={cn(
          "inline-flex h-(--sc-ctrl-h-xs) shrink-0 items-center gap-1 rounded-sm px-(--sc-ctrl-px-xs-icon) text-xs leading-none font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-45",
          isSplit
            ? "bg-selected text-foreground"
            : "text-muted-foreground hover:bg-strong hover:text-foreground",
        )}
      >
        <Columns2 className="size-3.5 shrink-0" />
        <span>并排</span>
      </button>

      <DropdownMenu
        align="end"
        items={menuItems}
        panelAriaLabel="画布窗格操作"
        trigger={(trigger) => (
          <button
            {...trigger}
            type="button"
            aria-label="画布窗格操作"
            title="窗格操作"
            data-testid={
              snapshot.isActiveGroup
                ? "multimodal-group-menu-trigger"
                : `multimodal-group-menu-trigger-${group.id}`
            }
            className="inline-flex size-6 items-center justify-center rounded-sm text-muted-foreground hover:bg-strong hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            <MoreHorizontal className="size-3.5" />
          </button>
        )}
      />
    </div>
  );
}

const CANVAS_DOCK_COMPONENTS = {
  [CANVAS_DOCK_COMPONENT_3D]: ThreeDCanvasPanel,
  [CANVAS_DOCK_COMPONENT_CAMERA]: CameraCanvasPanel,
};

const CANVAS_DOCK_THEME = {
  name: "multimodal-canvas",
  className: "multimodal-canvas-dock-theme",
};

function findDirectHeaderElement(groupElement: HTMLElement): HTMLElement | null {
  for (let i = 0; i < groupElement.children.length; i += 1) {
    const child = groupElement.children[i];
    if (child instanceof HTMLElement && child.classList.contains("dv-tabs-and-actions-container")) {
      return child;
    }
  }
  return null;
}

export function MultimodalCanvasDockview({
  dockRef,
  containerRef,
  cameras,
  countsByRole,
  canSplit,
  splitDisabledReason = null,
  contextKey,
  taskId,
  sceneId,
  isFrameLoaded = true,
  onDockStateChange,
  onMissingCameraFallback,
  onThreeDViewportResize,
  onThreeDSlotMount,
  renderThreeDPanel,
  renderCameraPanel,
  overlays,
}: MultimodalCanvasDockviewProps) {
  const orderedCameras = useMemo(() => orderCamerasByOrientation(cameras), [cameras]);
  const cameraByRole = useMemo(
    () => new Map(orderedCameras.map((camera) => [camera.role, camera])),
    [orderedCameras],
  );

  const [api, setApi] = useState<DockviewApi | null>(null);
  const [dockState, setDockState] = useState<MultimodalCanvasDockState>(
    DEFAULT_MULTIMODAL_DOCK_STATE,
  );

  const rootRef = useRef<HTMLDivElement | null>(null);
  const setRootRef = useCallback(
    (node: HTMLDivElement | null) => {
      rootRef.current = node;
      assignRef(containerRef, node);
    },
    [containerRef],
  );

  const orderedCamerasRef = useRef(orderedCameras);
  orderedCamerasRef.current = orderedCameras;
  const cameraByRoleRef = useRef(cameraByRole);
  cameraByRoleRef.current = cameraByRole;
  const canSplitRef = useRef(canSplit);
  canSplitRef.current = canSplit;
  const contextKeyRef = useRef(contextKey);
  contextKeyRef.current = contextKey;
  const taskIdRef = useRef(taskId);
  taskIdRef.current = taskId;
  const sceneIdRef = useRef(sceneId);
  sceneIdRef.current = sceneId;

  const onDockStateChangeRef = useRef(onDockStateChange);
  onDockStateChangeRef.current = onDockStateChange;
  const onMissingCameraFallbackRef = useRef(onMissingCameraFallback);
  onMissingCameraFallbackRef.current = onMissingCameraFallback;
  const onThreeDViewportResizeRef = useRef(onThreeDViewportResize);
  onThreeDViewportResizeRef.current = onThreeDViewportResize;

  const lastEmittedStateRef = useRef<MultimodalCanvasDockState>(DEFAULT_MULTIMODAL_DOCK_STATE);
  const lastCameraRoleRef = useRef<string | null>(null);
  const userClosedRolesRef = useRef<Set<string>>(new Set());
  const lastFrameContextRef = useRef<{
    taskId: string | null;
    sceneId: string | null;
    contextKey: string;
  } | null>(null);
  const suppressPersistRef = useRef(false);
  const persistTimerRef = useRef<number | null>(null);
  const resizeRafRef = useRef<number | null>(null);

  const schedulePersist = useCallback((targetApi: DockviewApi) => {
    if (suppressPersistRef.current) return;
    if (persistTimerRef.current !== null) {
      window.clearTimeout(persistTimerRef.current);
    }
    persistTimerRef.current = window.setTimeout(() => {
      persistTimerRef.current = null;
      if (targetApi.panels.length === 0) return;
      writeCanvasDockLayout(contextKeyRef.current, targetApi.toJSON());
    }, 120);
  }, []);

  const scheduleThreeDResize = useCallback(() => {
    onThreeDViewportResizeRef.current?.();
    if (typeof window === "undefined") return;
    if (resizeRafRef.current !== null) {
      window.cancelAnimationFrame(resizeRafRef.current);
    }
    resizeRafRef.current = window.requestAnimationFrame(() => {
      resizeRafRef.current = null;
      onThreeDViewportResizeRef.current?.();
    });
  }, []);

  const syncDomAndState = useCallback(
    (targetApi: DockviewApi, persist: boolean) => {
      const activeGroupId = targetApi.activeGroup?.id ?? targetApi.groups[0]?.id ?? null;
      for (const group of targetApi.groups) {
        group.element.dataset.workbenchGpuGroup = String(
          group.activePanel?.id === CANVAS_DOCK_3D_PANEL_ID,
        );
        const header = findDirectHeaderElement(group.element);
        if (header) {
          if (group.id === activeGroupId) {
            header.setAttribute("data-testid", "multimodal-canvas-tab-bar");
          } else if (header.getAttribute("data-testid") === "multimodal-canvas-tab-bar") {
            header.removeAttribute("data-testid");
          }
        }
      }

      const nextState = deriveCanvasDockState(snapshotCanvasDockApi(targetApi));
      if (nextState.activeCameraRole) {
        lastCameraRoleRef.current = nextState.activeCameraRole;
      }
      if (!isSameCanvasDockState(lastEmittedStateRef.current, nextState)) {
        lastEmittedStateRef.current = nextState;
        setDockState(nextState);
        onDockStateChangeRef.current(nextState);
      }
      scheduleThreeDResize();
      if (persist) {
        schedulePersist(targetApi);
      }
    },
    [schedulePersist, scheduleThreeDResize],
  );

  useEffect(
    () => () => {
      if (persistTimerRef.current !== null) {
        window.clearTimeout(persistTimerRef.current);
      }
      if (resizeRafRef.current !== null) {
        window.cancelAnimationFrame(resizeRafRef.current);
      }
    },
    [],
  );

  const handleReady = useCallback(
    (event: { api: DockviewApi }) => {
      const readyApi = event.api;
      suppressPersistRef.current = true;
      try {
        const saved = readCanvasDockLayout(
          contextKeyRef.current,
          orderedCamerasRef.current,
          canSplitRef.current,
        );
        let restored = false;
        if (saved) {
          try {
            readyApi.fromJSON(saved);
            const threeD = readyApi.getPanel(CANVAS_DOCK_3D_PANEL_ID);
            if (threeD) {
              threeD.api.setRenderer("always");
              for (const panel of readyApi.panels) {
                if (panel.id !== CANVAS_DOCK_3D_PANEL_ID) {
                  panel.api.setRenderer("onlyWhenVisible");
                }
              }
              const closed = new Set<string>();
              for (const cam of orderedCamerasRef.current) {
                if (!readyApi.getPanel(cameraPanelId(cam.role))) {
                  closed.add(cam.role);
                }
              }
              userClosedRolesRef.current = closed;
              restored = true;
            }
          } catch {
            restored = false;
          }
        }
        if (!restored) {
          userClosedRolesRef.current = new Set();
          buildDefaultCanvasDockLayout(readyApi, orderedCamerasRef.current);
        }
        lastFrameContextRef.current = {
          taskId: taskIdRef.current,
          sceneId: sceneIdRef.current,
          contextKey: contextKeyRef.current,
        };
      } finally {
        suppressPersistRef.current = false;
      }
      setApi(readyApi);
      syncDomAndState(readyApi, false);
    },
    [syncDomAndState],
  );

  useEffect(() => {
    if (!api) return;
    const guardDrop = (event: DockviewWillDropEvent | DockviewWillShowOverlayLocationEvent) => {
      const source = event.getData();
      if (source && source.viewId !== api.id) {
        event.preventDefault();
        return;
      }
      if (!canSplitRef.current && event.position !== "center") {
        event.preventDefault();
      }
    };
    const handleSync = () => syncDomAndState(api, true);
    const subscriptions = [
      api.onWillShowOverlay(guardDrop),
      api.onWillDrop(guardDrop),
      api.onDidLayoutChange(handleSync),
      api.onDidActivePanelChange(handleSync),
      api.onDidActiveGroupChange(handleSync),
      api.onDidMovePanel(handleSync),
      api.onDidAddPanel(handleSync),
      api.onDidRemovePanel(handleSync),
      api.onDidMaximizedGroupChange(handleSync),
    ];
    syncDomAndState(api, false);
    return () => subscriptions.forEach((sub) => sub.dispose());
  }, [api, syncDomAndState]);

  useEffect(() => {
    if (!api || !isFrameLoaded) return;
    const prev = lastFrameContextRef.current;
    const taskChanged = Boolean(prev && prev.taskId !== taskId);
    const sameScene = Boolean(prev && prev.sceneId !== null && prev.sceneId === sceneId);
    const contextReset = taskChanged && !sameScene;

    suppressPersistRef.current = true;
    try {
      if (contextReset) {
        userClosedRolesRef.current = new Set();
        buildDefaultCanvasDockLayout(api, orderedCameras);
        lastFrameContextRef.current = { taskId, sceneId, contextKey };
      } else {
        const result = reconcileCamerasInDock(api, orderedCameras, userClosedRolesRef.current);
        lastFrameContextRef.current = { taskId, sceneId, contextKey };
        if (result.fallbackMissingRole) {
          onMissingCameraFallbackRef.current?.(
            result.fallbackMissingRole,
            `当前帧缺少「${result.fallbackMissingRole}」相机，已切回 3D 点云视角`,
          );
        }
      }
    } finally {
      suppressPersistRef.current = false;
    }
    syncDomAndState(api, contextReset);
  }, [api, contextKey, isFrameLoaded, orderedCameras, sceneId, syncDomAndState, taskId]);

  useEffect(() => {
    if (!api) return;
    if (!canSplit && api.groups.length > 1) {
      collapseToSingleGroupInDock(api, orderedCamerasRef.current);
      syncDomAndState(api, true);
    }
  }, [api, canSplit, syncDomAndState]);

  const activateThreeD = useCallback(() => {
    if (!api) return;
    activateThreeDInDock(api);
    syncDomAndState(api, true);
  }, [api, syncDomAndState]);

  const openCamera = useCallback(
    (role: string, options?: { split?: "right" | "below" | false }) => {
      if (!api) return;
      const camera = cameraByRoleRef.current.get(role);
      if (!camera) return;
      userClosedRolesRef.current.delete(role);
      openCameraInDock(api, camera, orderedCamerasRef.current, {
        split: options?.split ?? false,
        canSplit: canSplitRef.current,
      });
      syncDomAndState(api, true);
    },
    [api, syncDomAndState],
  );

  const openCameraInGroup = useCallback(
    (role: string, group: DockviewGroupPanel, split: "right" | "below" | false = false) => {
      if (!api) return;
      const camera = cameraByRoleRef.current.get(role);
      if (!camera) return;
      userClosedRolesRef.current.delete(role);
      openCameraInDock(api, camera, orderedCamerasRef.current, {
        split,
        targetGroup: group,
        canSplit: canSplitRef.current,
      });
      syncDomAndState(api, true);
    },
    [api, syncDomAndState],
  );

  const closeCameraPanel = useCallback(
    (panel: IDockviewPanel) => {
      if (!api) return;
      const parsed = parseCanvasDockPanelId(panel.id);
      if (!parsed || parsed.kind !== "camera") return;
      userClosedRolesRef.current.add(parsed.role);
      api.removePanel(panel);
      syncDomAndState(api, true);
    },
    [api, syncDomAndState],
  );

  const syncUserClosedWithOpenPanels = useCallback((targetApi: DockviewApi) => {
    for (const panel of targetApi.panels) {
      const parsed = parseCanvasDockPanelId(panel.id);
      if (parsed?.kind === "camera") {
        userClosedRolesRef.current.delete(parsed.role);
      }
    }
  }, []);

  const toggleSplit = useCallback(
    (fallbackRole: string | null = lastCameraRoleRef.current) => {
      if (!api) return;
      const targetFallback = fallbackRole ?? lastCameraRoleRef.current;
      const changed = toggleSplitInDock(
        api,
        orderedCamerasRef.current,
        targetFallback,
        canSplitRef.current,
      );
      if (changed) {
        syncUserClosedWithOpenPanels(api);
        syncDomAndState(api, true);
      }
    },
    [api, syncDomAndState, syncUserClosedWithOpenPanels],
  );

  const splitGroup = useCallback(
    (group: DockviewGroupPanel, direction: "right" | "below") => {
      if (!api) return;
      const changed = splitGroupInDock(
        api,
        group,
        direction,
        orderedCamerasRef.current,
        canSplitRef.current,
      );
      if (changed) {
        syncUserClosedWithOpenPanels(api);
        syncDomAndState(api, true);
      }
    },
    [api, syncDomAndState, syncUserClosedWithOpenPanels],
  );

  const cycleActiveGroup = useCallback(() => {
    if (!api) return;
    if (cycleActiveGroupInDock(api)) {
      syncDomAndState(api, true);
    }
  }, [api, syncDomAndState]);

  const cycleCamera = useCallback(
    (dir: 1 | -1) => {
      if (!api) return;
      const nextRole = cycleCameraInDock(api, orderedCamerasRef.current, dir);
      if (nextRole) {
        userClosedRolesRef.current.delete(nextRole);
        syncDomAndState(api, true);
      }
    },
    [api, syncDomAndState],
  );

  const resetLayout = useCallback(() => {
    if (!api) return;
    userClosedRolesRef.current = new Set();
    buildDefaultCanvasDockLayout(api, orderedCamerasRef.current);
    syncDomAndState(api, true);
  }, [api, syncDomAndState]);

  useImperativeHandle(
    dockRef,
    () => ({
      activateThreeD,
      openCamera,
      toggleSplit,
      cycleActiveGroup,
      cycleCamera,
      resetLayout,
    }),
    [activateThreeD, cycleActiveGroup, cycleCamera, openCamera, resetLayout, toggleSplit],
  );

  const contextValue = useMemo<CanvasDockContextValue>(
    () => ({
      orderedCameras,
      cameraByRole,
      countsByRole,
      dockState,
      canSplit,
      splitDisabledReason,
      onThreeDSlotMount,
      renderThreeDPanel,
      renderCameraPanel,
      openCameraInGroup,
      closeCameraPanel,
      toggleSplit: () => toggleSplit(lastCameraRoleRef.current),
      splitGroup,
      resetLayout,
    }),
    [
      cameraByRole,
      canSplit,
      closeCameraPanel,
      countsByRole,
      dockState,
      onThreeDSlotMount,
      openCameraInGroup,
      orderedCameras,
      renderCameraPanel,
      renderThreeDPanel,
      resetLayout,
      splitDisabledReason,
      splitGroup,
      toggleSplit,
    ],
  );

  return (
    <CanvasDockContext.Provider value={contextValue}>
      <div
        ref={setRootRef}
        data-multimodal-canvas-dock=""
        data-testid="multimodal-canvas-split-container"
        data-canvas-mode={dockState.canvasView.mode}
        data-canvas-multi-group={dockState.groupCount > 1 ? "true" : "false"}
        className={styles.canvasDock}
      >
        <DockviewReact
          components={CANVAS_DOCK_COMPONENTS}
          defaultTabComponent={CanvasPanelTab}
          rightHeaderActionsComponent={CanvasGroupHeaderActions}
          theme={CANVAS_DOCK_THEME}
          disableFloatingGroups
          onReady={handleReady}
        />
        {overlays}
      </div>
    </CanvasDockContext.Provider>
  );
}
