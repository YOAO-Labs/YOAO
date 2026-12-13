import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { clsx } from "clsx";
import { Columns2 } from "lucide-react";
import { Icon } from "@/components/ui/Icon";
import type { PointCloudCameraOut } from "@/types";
import {
  SPLIT_RATIO_DEFAULT,
  getMultimodalActiveSurface,
  selectCameraTabInView,
  toggleSplitView,
  type MultimodalCanvasView,
} from "../../state/useWorkbenchState";
import { orderCamerasByOrientation } from "./multimodalAnnotations";

export interface MultimodalCanvasTabBarProps {
  cameras: readonly PointCloudCameraOut[];
  canvasView: MultimodalCanvasView;
  countsByRole: Readonly<Record<string, number>>;
  onSelectView: (view: MultimodalCanvasView) => void;
  canSplit?: boolean;
  splitDisabledReason?: string | null;
  onToggleSplit?: () => void;
}

const PINNED_3D_ESTIMATE_PX = 104;
const SPLIT_TOGGLE_ESTIMATE_PX = 108;
const OVERFLOW_TRIGGER_RESERVE_PX = 96;
const TAB_GAP_PX = 4;
const BAR_HORIZONTAL_PADDING_PX = 16;

function estimateCameraTabWidth(camera: PointCloudCameraOut, count: number): number {
  const label = camera.name || camera.role;
  const baseTextPx = Math.min(200, Math.max(48, label.length * 8));
  const countBadgePx = count >= 100 ? 32 : count >= 10 ? 26 : 20;
  const uncalibratedPx = camera.calibration ? 0 : 48;
  return baseTextPx + countBadgePx + uncalibratedPx + 28;
}

export function computeVisibleCameraTabs(
  orderedCameras: readonly PointCloudCameraOut[],
  activeCameraRole: string | null,
  availableWidth: number,
  pinnedWidth: number,
  tabWidths: ReadonlyMap<string, number>,
  countsByRole: Readonly<Record<string, number>>,
  trailingReservedWidth = 0,
): { visible: PointCloudCameraOut[]; overflow: PointCloudCameraOut[] } {
  if (orderedCameras.length === 0) return { visible: [], overflow: [] };
  if (availableWidth <= 0) {
    return { visible: [...orderedCameras], overflow: [] };
  }

  const widthOf = (cam: PointCloudCameraOut) =>
    tabWidths.get(cam.role) ?? estimateCameraTabWidth(cam, countsByRole[cam.role] ?? 0);

  const budgetWithoutOverflow = Math.max(
    0,
    availableWidth - pinnedWidth - trailingReservedWidth - BAR_HORIZONTAL_PADDING_PX,
  );
  let totalAll = 0;
  for (let i = 0; i < orderedCameras.length; i += 1) {
    totalAll += widthOf(orderedCameras[i]) + TAB_GAP_PX;
  }
  if (totalAll <= budgetWithoutOverflow) {
    return { visible: [...orderedCameras], overflow: [] };
  }

  const budgetWithOverflow = Math.max(0, budgetWithoutOverflow - OVERFLOW_TRIGGER_RESERVE_PX);
  const visible: PointCloudCameraOut[] = [];
  const overflow: PointCloudCameraOut[] = [];
  let used = 0;
  for (const cam of orderedCameras) {
    const w = widthOf(cam) + TAB_GAP_PX;
    if (visible.length === 0 || used + w <= budgetWithOverflow) {
      visible.push(cam);
      used += w;
    } else {
      overflow.push(cam);
    }
  }

  if (activeCameraRole && overflow.some((cam) => cam.role === activeCameraRole)) {
    const activeCam = overflow.find((cam) => cam.role === activeCameraRole)!;
    const remainingOverflow = overflow.filter((cam) => cam.role !== activeCameraRole);
    if (visible.length > 0) {
      const displaced = visible[visible.length - 1];
      visible[visible.length - 1] = activeCam;
      remainingOverflow.unshift(displaced);
    } else {
      visible.push(activeCam);
    }
    return { visible, overflow: remainingOverflow };
  }

  return { visible, overflow };
}

export function MultimodalCanvasTabBar({
  cameras,
  canvasView,
  countsByRole,
  onSelectView,
  canSplit = true,
  splitDisabledReason = null,
  onToggleSplit,
}: MultimodalCanvasTabBarProps) {
  const orderedCameras = useMemo(() => orderCamerasByOrientation(cameras), [cameras]);
  const barRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef<HTMLButtonElement>(null);
  const splitToggleRef = useRef<HTMLButtonElement>(null);
  const measureRowRef = useRef<HTMLDivElement>(null);
  const overflowTriggerRef = useRef<HTMLButtonElement>(null);
  const overflowMenuRef = useRef<HTMLDivElement>(null);

  const [containerWidth, setContainerWidth] = useState(0);
  const [pinnedWidth, setPinnedWidth] = useState(PINNED_3D_ESTIMATE_PX);
  const [splitToggleWidth, setSplitToggleWidth] = useState(SPLIT_TOGGLE_ESTIMATE_PX);
  const [tabWidths, setTabWidths] = useState<Map<string, number>>(() => new Map());
  const [overflowOpen, setOverflowOpen] = useState(false);

  const measureLayout = useCallback(() => {
    const bar = barRef.current;
    if (bar) {
      setContainerWidth(bar.clientWidth);
    }
    const pinned = pinnedRef.current;
    if (pinned && pinned.offsetWidth > 0) {
      setPinnedWidth(pinned.offsetWidth);
    }
    const splitToggle = splitToggleRef.current;
    if (splitToggle && splitToggle.offsetWidth > 0) {
      setSplitToggleWidth(splitToggle.offsetWidth);
    }
    const measureRow = measureRowRef.current;
    if (measureRow) {
      const next = new Map<string, number>();
      const items = measureRow.querySelectorAll<HTMLElement>("[data-measure-role]");
      items.forEach((node) => {
        const role = node.dataset.measureRole;
        if (role && node.offsetWidth > 0) {
          next.set(role, node.offsetWidth);
        }
      });
      setTabWidths((prev) => {
        if (prev.size === next.size) {
          let same = true;
          for (const [k, v] of next) {
            if (prev.get(k) !== v) {
              same = false;
              break;
            }
          }
          if (same) return prev;
        }
        return next;
      });
    }
  }, []);

  useLayoutEffect(() => {
    if (orderedCameras.length === 0) return;
    measureLayout();
    const bar = barRef.current;
    if (!bar || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) {
        const measured = Math.round(entry.contentRect.width);
        setContainerWidth(measured > 0 ? measured : bar.clientWidth);
      } else {
        measureLayout();
      }
    });
    ro.observe(bar);
    return () => ro.disconnect();
  }, [orderedCameras, countsByRole, measureLayout]);

  useEffect(() => {
    if (!overflowOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (
        overflowMenuRef.current?.contains(target) ||
        overflowTriggerRef.current?.contains(target)
      ) {
        return;
      }
      setOverflowOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOverflowOpen(false);
        overflowTriggerRef.current?.focus();
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [overflowOpen]);

  const activeCameraRole = canvasView.mode === "3d" ? null : canvasView.role;
  const isSplit = canvasView.mode === "split";
  const activeSurface = getMultimodalActiveSurface(canvasView);

  const { visible, overflow } = useMemo(
    () =>
      computeVisibleCameraTabs(
        orderedCameras,
        activeCameraRole,
        containerWidth,
        pinnedWidth,
        tabWidths,
        countsByRole,
        splitToggleWidth + TAB_GAP_PX * 3 + 2,
      ),
    [
      orderedCameras,
      activeCameraRole,
      containerWidth,
      pinnedWidth,
      tabWidths,
      countsByRole,
      splitToggleWidth,
    ],
  );

  useEffect(() => {
    if (overflow.length === 0 && overflowOpen) {
      setOverflowOpen(false);
    }
  }, [overflow.length, overflowOpen]);

  if (orderedCameras.length === 0) return null;

  const is3DSelected = canvasView.mode === "3d" || (isSplit && activeSurface === "3d");
  const is3DPaired = isSplit && activeSurface !== "3d";
  const splitTitle = !canSplit
    ? (splitDisabledReason ?? "需要视口宽度 ≥ 1280px 以启用并排分屏")
    : isSplit
      ? "退出 3D | 2D 并排分屏 (Alt+S)"
      : "开启 3D | 2D 并排分屏 (Alt+S)";

  return (
    <div
      ref={barRef}
      role="tablist"
      aria-label="多模态画布视图"
      data-testid="multimodal-canvas-tab-bar"
      className="relative z-local-3 flex shrink-0 items-center gap-1 border-b border-border bg-card px-2 py-1 select-none"
    >
      <button
        ref={pinnedRef}
        type="button"
        role="tab"
        aria-selected={is3DSelected}
        data-testid="multimodal-tab-3d"
        data-multimodal-canvas-tab=""
        title="3D 点云视图 (Alt+0)"
        onClick={(e) => {
          onSelectView({ mode: "3d" });
          if (e.detail > 0) e.currentTarget.blur();
        }}
        className={clsx(
          "inline-flex h-(--sc-ctrl-h-sm) shrink-0 items-center gap-1.5 rounded-sm px-2.5 text-xs leading-none font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
          is3DSelected
            ? "bg-selected text-foreground"
            : is3DPaired
              ? "bg-muted/60 text-foreground hover:bg-hover"
              : "text-muted-foreground hover:bg-hover hover:text-foreground",
        )}
      >
        {isSplit && activeSurface === "3d" && (
          <span
            aria-hidden="true"
            data-testid="multimodal-tab-focus-dot-3d"
            className="size-1.5 shrink-0 rounded-full bg-primary"
          />
        )}
        <Icon name="cube" size={14} />
        <span>3D 点云</span>
      </button>

      <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-border" />

      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
        {visible.map((camera) => {
          const isRoleDisplayed = activeCameraRole === camera.role;
          const isCameraFocused =
            isRoleDisplayed && (canvasView.mode === "camera-2d" || activeSurface === "camera-2d");
          const isCameraPaired = isSplit && isRoleDisplayed && activeSurface !== "camera-2d";
          const count = countsByRole[camera.role] ?? 0;
          const label = camera.name || camera.role;
          const calibrated = Boolean(camera.calibration);
          return (
            <button
              key={camera.role}
              type="button"
              role="tab"
              aria-selected={isCameraFocused}
              data-testid={`multimodal-tab-${camera.role}`}
              data-multimodal-canvas-tab=""
              title={`${label}${calibrated ? "" : "（未标定）"}`}
              onClick={(e) => {
                onSelectView(selectCameraTabInView(canvasView, camera.role));
                if (e.detail > 0) e.currentTarget.blur();
              }}
              className={clsx(
                "inline-flex h-(--sc-ctrl-h-sm) shrink-0 items-center gap-1.5 rounded-sm px-2.5 text-xs leading-none font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
                isCameraFocused
                  ? "bg-selected text-foreground"
                  : isCameraPaired
                    ? "bg-muted/60 text-foreground hover:bg-hover"
                    : "text-muted-foreground hover:bg-hover hover:text-foreground",
              )}
            >
              {isSplit && isCameraFocused && (
                <span
                  aria-hidden="true"
                  data-testid={`multimodal-tab-focus-dot-${camera.role}`}
                  className="size-1.5 shrink-0 rounded-full bg-primary"
                />
              )}
              <Icon name="image" size={14} />
              <span className="max-w-36 truncate">{label}</span>
              <span
                data-testid={`multimodal-tab-count-${camera.role}`}
                className={clsx(
                  "inline-flex h-4 min-w-4 items-center justify-center rounded-sm px-1 font-sans text-xs leading-none tabular-nums",
                  count > 0
                    ? "bg-secondary text-foreground font-medium"
                    : "bg-muted text-muted-foreground font-normal",
                )}
              >
                {count}
              </span>
              {!calibrated && (
                <span
                  data-testid={`multimodal-tab-uncalibrated-${camera.role}`}
                  className="inline-flex h-4 items-center rounded-sm bg-status-warning-soft px-1 text-xs leading-none font-medium text-status-warning"
                >
                  未标定
                </span>
              )}
            </button>
          );
        })}
      </div>

      {overflow.length > 0 && (
        <div className="relative shrink-0">
          <button
            ref={overflowTriggerRef}
            type="button"
            aria-haspopup="menu"
            aria-expanded={overflowOpen}
            data-testid="multimodal-tab-overflow-trigger"
            onClick={() => setOverflowOpen((open) => !open)}
            className="inline-flex h-(--sc-ctrl-h-sm) items-center gap-1 rounded-sm px-2 text-xs leading-none font-medium text-muted-foreground transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
          >
            <span className="font-sans tabular-nums">+{overflow.length} 相机</span>
            <Icon name="chevDown" size={12} />
          </button>

          {overflowOpen && (
            <div
              ref={overflowMenuRef}
              role="menu"
              aria-label="更多相机视角"
              data-testid="multimodal-tab-overflow-menu"
              className="absolute right-0 top-full z-popover mt-1 min-w-48 rounded-md border border-border bg-card p-1 shadow-md"
            >
              {overflow.map((camera) => {
                const count = countsByRole[camera.role] ?? 0;
                const label = camera.name || camera.role;
                const calibrated = Boolean(camera.calibration);
                return (
                  <button
                    key={camera.role}
                    type="button"
                    role="menuitem"
                    data-testid={`multimodal-overflow-item-${camera.role}`}
                    onClick={() => {
                      setOverflowOpen(false);
                      onSelectView(selectCameraTabInView(canvasView, camera.role));
                    }}
                    className="flex h-(--sc-ctrl-h-sm) w-full items-center gap-2 rounded-sm px-2 text-left text-xs leading-none text-foreground transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
                  >
                    <Icon name="image" size={14} className="text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate font-medium">{label}</span>
                    {!calibrated && (
                      <span className="inline-flex h-4 items-center rounded-sm bg-status-warning-soft px-1 text-xs leading-none font-medium text-status-warning">
                        未标定
                      </span>
                    )}
                    <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-sm bg-muted px-1 font-sans text-xs leading-none tabular-nums text-muted-foreground">
                      {count}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-border" />

      <button
        ref={splitToggleRef}
        type="button"
        aria-pressed={isSplit}
        disabled={!canSplit}
        data-testid="multimodal-split-toggle"
        title={splitTitle}
        onClick={(e) => {
          if (onToggleSplit) {
            onToggleSplit();
          } else {
            onSelectView(
              toggleSplitView(
                canvasView,
                orderedCameras[0]?.role ?? null,
                SPLIT_RATIO_DEFAULT,
                canSplit,
              ),
            );
          }
          if (e.detail > 0) e.currentTarget.blur();
        }}
        className={clsx(
          "inline-flex h-(--sc-ctrl-h-sm) shrink-0 items-center gap-1.5 rounded-sm px-2.5 text-xs leading-none font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-45",
          isSplit
            ? "bg-selected text-foreground"
            : "text-muted-foreground hover:bg-hover hover:text-foreground",
        )}
      >
        <Columns2 className="size-3.5 shrink-0" />
        <span>3D | 2D 并排</span>
      </button>

      <div
        ref={measureRowRef}
        aria-hidden="true"
        className="pointer-events-none invisible fixed -top-96 left-0 flex items-center gap-1 whitespace-nowrap"
      >
        {orderedCameras.map((camera) => {
          const count = countsByRole[camera.role] ?? 0;
          const label = camera.name || camera.role;
          return (
            <div
              key={camera.role}
              data-measure-role={camera.role}
              className="inline-flex h-(--sc-ctrl-h-sm) shrink-0 items-center gap-1.5 px-2.5 text-xs leading-none font-medium"
            >
              <Icon name="image" size={14} />
              <span className="max-w-36 truncate">{label}</span>
              <span className="inline-flex h-4 min-w-4 items-center justify-center px-1 font-sans text-xs leading-none tabular-nums">
                {count}
              </span>
              {!camera.calibration && (
                <span className="inline-flex h-4 items-center px-1 text-xs leading-none">
                  未标定
                </span>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
