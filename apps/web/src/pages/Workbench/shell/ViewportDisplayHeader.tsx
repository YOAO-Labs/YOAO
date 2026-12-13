import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ChevronDown,
  Maximize,
  Pin,
  PinOff,
  RotateCcw,
  SlidersHorizontal,
  ZoomIn,
  ZoomOut,
} from "lucide-react";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/shadcn/ui/popover";
import { Switch } from "@/components/shadcn/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/shadcn/ui/tabs";
import { cn } from "@/lib/utils";
import { isWorkbenchInteractionBlocked } from "../state/workbenchInteractionGuards";
import { toggleOrReshuffleObjectColorMode } from "../state/objectColorModeStore";
import {
  controlsForSurface,
  defaultPinsForSurface,
  getViewportDisplayControlLayout,
  getViewportDisplayGroupLabel,
  getViewportDisplayGroupOrder,
  loadViewportDisplayPins,
  saveViewportDisplayPins,
  selectVisibleControlIds,
  type ViewportDisplayControlId,
  type ViewportDisplayControlSpec,
  type ViewportDisplayGroup,
  type ViewportDisplayPinMap,
  type ViewportDisplaySurface,
} from "./viewportDisplayRegistry";

const BAR_CLASS =
  "@container/viewport-header flex h-(--sc-ctrl-h-sm) w-full shrink-0 min-w-0 items-center gap-(--sc-ctrl-gap-xs) border-b border-border bg-card px-2 text-xs leading-none text-foreground select-none";

const ICON_BTN_CLASS =
  "inline-flex h-(--sc-ctrl-h-xs) shrink-0 items-center justify-center gap-(--sc-ctrl-gap-xs) rounded-sm px-(--sc-ctrl-px-xs-icon) text-xs leading-none font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-45";

const ACTIVE_BTN_CLASS = "bg-accent text-foreground";

const SURFACE_TOOLBAR_LABELS: Record<ViewportDisplaySurface, string> = {
  image: "图像视口显示控制栏",
  video: "视频视口显示控制栏",
  "3d": "3D 视口显示控制栏",
  "camera-2d": "相机 2D 视口显示控制栏",
  "camera-subview": "相机子视图显示控制栏",
};

const SLOT_WIDTH_PX = 86;
const DEFAULT_CONTEXT_BUDGET_PX = 160;

export interface ViewportDisplayControlRenderContext {
  inPopover: boolean;
  controlId?: string;
}

export interface ViewportDisplayHeaderProps {
  surface: ViewportDisplaySurface;
  userId?: string | null;
  renderControl: (
    controlId: ViewportDisplayControlId,
    context: ViewportDisplayControlRenderContext,
  ) => ReactNode | null;
  leadingSlot?: ReactNode;
  contextSlot?: ReactNode;
  trailingSlot?: ReactNode;
  className?: string;
}

export function ViewportDisplayHeader({
  surface,
  userId,
  renderControl,
  leadingSlot,
  contextSlot,
  trailingSlot,
  className,
}: ViewportDisplayHeaderProps) {
  const idPrefix = useId();
  const controls = useMemo(() => controlsForSurface(surface), [surface]);
  const [pins, setPins] = useState<ViewportDisplayPinMap>(() =>
    loadViewportDisplayPins(userId, surface),
  );
  const [barWidth, setBarWidth] = useState<number>(1280);
  const [reservedWidth, setReservedWidth] = useState<number>(180);
  const [contextBudget, setContextBudget] = useState<number>(DEFAULT_CONTEXT_BUDGET_PX);
  const barRef = useRef<HTMLDivElement>(null);
  const leadingRef = useRef<HTMLDivElement>(null);
  const contextRef = useRef<HTMLDivElement>(null);
  const trailingRef = useRef<HTMLDivElement>(null);
  const hasLeading = Boolean(leadingSlot);
  const hasContext = Boolean(contextSlot);
  const hasTrailing = Boolean(trailingSlot);

  useEffect(() => {
    setPins(loadViewportDisplayPins(userId, surface));
  }, [userId, surface]);

  useEffect(() => {
    if (surface === "camera-subview" || surface === "camera-2d") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isWorkbenchInteractionBlocked(e)) return;
      if (!e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key.toLowerCase() !== "h") return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      toggleOrReshuffleObjectColorMode();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [surface]);

  useLayoutEffect(() => {
    const el = barRef.current;
    if (!el) return;
    const syncWidth = () => {
      const w = el.getBoundingClientRect().width;
      if (w > 0) setBarWidth((prev) => (prev === w ? prev : w));
      const leadingW = leadingRef.current?.getBoundingClientRect().width ?? 0;
      const trailingW = trailingRef.current?.getBoundingClientRect().width ?? 0;
      if (leadingW > 0 || trailingW > 0) {
        const nextReserved = Math.max(112, Math.ceil(leadingW + trailingW + 52));
        setReservedWidth((prev) => (prev === nextReserved ? prev : nextReserved));
      } else {
        setReservedWidth((prev) => (prev === 168 ? prev : 168));
      }
      if (hasContext) {
        const ctxEl = contextRef.current;
        const inner = ctxEl?.firstElementChild as HTMLElement | null;
        const intrinsic = inner
          ? Math.max(inner.scrollWidth, inner.getBoundingClientRect().width)
          : 0;
        const nextContext =
          intrinsic > 0
            ? Math.min(220, Math.max(152, Math.ceil(intrinsic + 16)))
            : DEFAULT_CONTEXT_BUDGET_PX;
        setContextBudget((prev) => (prev === nextContext ? prev : nextContext));
      }
    };
    syncWidth();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncWidth);
    observer.observe(el);
    if (leadingRef.current) observer.observe(leadingRef.current);
    if (contextRef.current) observer.observe(contextRef.current);
    if (trailingRef.current) observer.observe(trailingRef.current);
    return () => observer.disconnect();
  }, [hasContext, hasLeading, hasTrailing]);

  const updatePins = useCallback(
    (next: ViewportDisplayPinMap) => {
      setPins(next);
      saveViewportDisplayPins(userId, surface, next);
    },
    [surface, userId],
  );

  const togglePin = useCallback(
    (id: ViewportDisplayControlId) => {
      updatePins({ ...pins, [id]: !(pins[id] === true) });
    },
    [pins, updatePins],
  );

  const pinAll = useCallback(() => {
    const next: ViewportDisplayPinMap = {};
    for (const spec of controls) next[spec.id] = true;
    updatePins(next);
  }, [controls, updatePins]);

  const resetPins = useCallback(() => {
    updatePins(defaultPinsForSurface(surface));
  }, [surface, updatePins]);

  const availableControls = useMemo(
    () =>
      controls
        .map((spec) => ({ spec, inlineNode: renderControl(spec.id, { inPopover: false }) }))
        .filter((item) => item.inlineNode !== null),
    [controls, renderControl],
  );

  const effectiveContextBudget = hasContext
    ? Math.min(contextBudget, Math.floor(barWidth * 0.46))
    : 0;
  const availableForControls = barWidth - reservedWidth - effectiveContextBudget;
  const maxSlots = hasContext
    ? Math.max(0, Math.floor(availableForControls / SLOT_WIDTH_PX))
    : Math.max(1, Math.floor(Math.max(120, availableForControls) / SLOT_WIDTH_PX));
  const visibleIds = useMemo(
    () =>
      new Set(
        selectVisibleControlIds(
          availableControls.map((item) => item.spec),
          pins,
          maxSlots,
        ),
      ),
    [availableControls, maxSlots, pins],
  );

  const visibleItems = useMemo(
    () => availableControls.filter((item) => visibleIds.has(item.spec.id)),
    [availableControls, visibleIds],
  );

  const groupedForPopover = useMemo(() => {
    const map = new Map<
      ViewportDisplayGroup,
      Array<{ spec: ViewportDisplayControlSpec; node: ReactNode; controlId: string }>
    >();
    for (const { spec } of availableControls) {
      const controlId = `${idPrefix}-${spec.id}`;
      const node = renderControl(spec.id, { inPopover: true, controlId });
      if (node === null) continue;
      const bucket = map.get(spec.group) ?? [];
      bucket.push({ spec, node, controlId });
      map.set(spec.group, bucket);
    }
    return [...map.entries()].sort(
      ([a], [b]) =>
        getViewportDisplayGroupOrder(a, surface) - getViewportDisplayGroupOrder(b, surface),
    );
  }, [availableControls, idPrefix, renderControl, surface]);

  const [selectedTab, setSelectedTab] = useState<ViewportDisplayGroup | null>(null);
  const activeTab: ViewportDisplayGroup | null =
    selectedTab && groupedForPopover.some(([group]) => group === selectedTab)
      ? selectedTab
      : (groupedForPopover[0]?.[0] ?? null);

  const hiddenPinnedCount = availableControls.filter(
    (item) => pins[item.spec.id] === true && !visibleIds.has(item.spec.id),
  ).length;

  return (
    <div
      ref={barRef}
      role="toolbar"
      aria-label={SURFACE_TOOLBAR_LABELS[surface]}
      data-testid={`viewport-display-header-${surface}`}
      className={cn(BAR_CLASS, className)}
    >
      {leadingSlot && (
        <div ref={leadingRef} className="flex shrink-0 items-center gap-(--sc-ctrl-gap-xs)">
          {leadingSlot}
          <span className="h-3.5 w-px shrink-0 bg-border" aria-hidden="true" />
        </div>
      )}

      <Popover>
        <PopoverTrigger
          type="button"
          className={cn(ICON_BTN_CLASS, hiddenPinnedCount > 0 && "text-foreground")}
          title="显示设置与顶栏置顶"
          aria-label="显示项与置顶配置"
          data-testid="viewport-display-pin-trigger"
        >
          <SlidersHorizontal className="size-3.5" aria-hidden="true" />
          {hiddenPinnedCount > 0 && (
            <span className="font-sans text-xs leading-none tabular-nums">
              +{hiddenPinnedCount}
            </span>
          )}
        </PopoverTrigger>
        <PopoverContent align="start" className="w-80 max-w-[calc(100vw-1rem)] overflow-hidden p-0">
          <div className="flex items-center justify-between px-(--sc-pad-box-x) pt-2.5 pb-1.5">
            <span className="text-sm font-medium text-foreground">显示设置</span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={pinAll}
                className={ICON_BTN_CLASS}
                title="将本工作台全部显示项置顶到顶栏"
              >
                全部置顶
              </button>
              <button
                type="button"
                onClick={resetPins}
                className={cn(ICON_BTN_CLASS, "size-6 px-0")}
                title="恢复默认置顶项"
                aria-label="恢复默认置顶项"
              >
                <RotateCcw className="size-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>

          {activeTab && groupedForPopover.length > 0 && (
            <Tabs value={activeTab} onValueChange={setSelectedTab} className="flex flex-col gap-0">
              <div className="border-b border-border px-(--sc-pad-box-x)">
                <TabsList aria-label="显示设置分组" className="gap-4 border-b-0 bg-transparent p-0">
                  {groupedForPopover.map(([group]) => (
                    <TabsTrigger
                      key={group}
                      value={group}
                      data-testid={`viewport-display-tab-${group}`}
                      className="h-(--sc-ctrl-h-sm) px-0.5 text-xs"
                    >
                      {getViewportDisplayGroupLabel(group, surface)}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </div>
              {groupedForPopover.map(([group, items]) => (
                <TabsContent
                  key={group}
                  value={group}
                  className="max-h-[56vh] overflow-y-auto overscroll-contain px-(--sc-pad-box-x) py-2.5"
                >
                  <div className="flex flex-col gap-2.5">
                    {items.map(({ spec, node, controlId }, idx) => {
                      const isPinned = pins[spec.id] === true;
                      const layout = getViewportDisplayControlLayout(spec, surface);
                      const pinButton = (
                        <button
                          type="button"
                          onClick={() => togglePin(spec.id)}
                          aria-pressed={isPinned}
                          aria-label={`${isPinned ? "取消置顶" : "置顶"}${spec.label}`}
                          title={isPinned ? "从顶栏取消置顶" : "置顶到视口顶栏"}
                          className={cn(
                            ICON_BTN_CLASS,
                            "size-6 px-0",
                            isPinned && ACTIVE_BTN_CLASS,
                          )}
                        >
                          {isPinned ? (
                            <Pin className="size-3.5" aria-hidden="true" />
                          ) : (
                            <PinOff className="size-3.5" aria-hidden="true" />
                          )}
                        </button>
                      );

                      if (layout === "section") {
                        return (
                          <div
                            key={spec.id}
                            className={cn(
                              "flex flex-col gap-2",
                              idx > 0 && "border-t border-border pt-2.5",
                            )}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-xs font-medium text-foreground">
                                {spec.label}
                              </span>
                              {pinButton}
                            </div>
                            <div className="flex flex-col gap-2">{node}</div>
                          </div>
                        );
                      }

                      return (
                        <div
                          key={spec.id}
                          className={cn(
                            "flex items-center justify-between gap-2",
                            idx > 0 &&
                              getViewportDisplayControlLayout(items[idx - 1].spec, surface) ===
                                "section" &&
                              "border-t border-border pt-2.5",
                          )}
                        >
                          <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
                            <label
                              htmlFor={controlId}
                              className="min-w-0 cursor-pointer truncate text-xs text-foreground"
                            >
                              {spec.label}
                            </label>
                            <div className="flex shrink-0 items-center justify-end">{node}</div>
                          </div>
                          {pinButton}
                        </div>
                      );
                    })}
                  </div>
                </TabsContent>
              ))}
            </Tabs>
          )}
        </PopoverContent>
      </Popover>

      {visibleItems.length > 0 && (
        <div
          className={cn(
            "flex items-center gap-(--sc-ctrl-gap-xs) overflow-hidden",
            hasContext ? "shrink-0" : "min-w-0 flex-1",
          )}
        >
          {visibleItems.map((item, idx) => {
            const prevGroup = idx > 0 ? visibleItems[idx - 1].spec.group : null;
            const groupChanged = prevGroup !== null && prevGroup !== item.spec.group;
            return (
              <div
                key={item.spec.id}
                className={cn(
                  "flex shrink-0 items-center gap-(--sc-ctrl-gap-xs)",
                  groupChanged && "ml-1.5",
                )}
              >
                {item.inlineNode}
              </div>
            );
          })}
        </div>
      )}
      {!hasContext && visibleItems.length === 0 && <div className="min-w-0 flex-1" />}

      {contextSlot && (
        <div
          ref={contextRef}
          className="flex h-full min-w-0 flex-1 items-center gap-(--sc-ctrl-gap-xs) overflow-x-clip"
        >
          <span className="h-3.5 w-px shrink-0 bg-border" aria-hidden="true" />
          {contextSlot}
        </div>
      )}

      {trailingSlot && (
        <div ref={trailingRef} className="flex shrink-0 items-center gap-(--sc-ctrl-gap-xs)">
          <span className="h-3.5 w-px shrink-0 bg-border" aria-hidden="true" />
          {trailingSlot}
        </div>
      )}
    </div>
  );
}

export interface DisplaySwitchRowProps {
  label: string;
  description?: string;
  checked: boolean;
  disabled?: boolean;
  title?: string;
  onCheckedChange: (checked: boolean) => void;
  testId?: string;
  trailing?: ReactNode;
}

export function DisplaySwitchRow({
  label,
  description,
  checked,
  disabled = false,
  title,
  onCheckedChange,
  testId,
  trailing,
}: DisplaySwitchRowProps) {
  const id = useId();
  const descId = description ? `${id}-desc` : undefined;
  return (
    <div className="flex items-center justify-between gap-2" title={title}>
      <div className="min-w-0 flex-1">
        <label
          htmlFor={id}
          className={cn(
            "block text-xs text-foreground",
            disabled ? "cursor-not-allowed opacity-55" : "cursor-pointer",
          )}
        >
          {label}
        </label>
        {description && (
          <p id={descId} className="mt-0.5 text-xs leading-normal text-muted-foreground">
            {description}
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {trailing}
        <Switch
          id={id}
          size="sm"
          checked={checked}
          disabled={disabled}
          aria-describedby={descId}
          onCheckedChange={onCheckedChange}
          data-testid={testId}
        />
      </div>
    </div>
  );
}

export interface DisplaySegmentedOption<T extends string | number> {
  value: T;
  label: string;
  disabled?: boolean;
  title?: string;
}

export function DisplaySegmentedChoice<T extends string | number>({
  ariaLabel,
  value,
  options,
  onChange,
  fullWidth = true,
  columns,
}: {
  ariaLabel: string;
  value: T;
  options: readonly DisplaySegmentedOption<T>[];
  onChange: (next: T) => void;
  fullWidth?: boolean;
  columns?: 2 | 3 | 4;
}) {
  const gridColsClass =
    columns === 2
      ? "grid grid-cols-2"
      : columns === 3
        ? "grid grid-cols-3"
        : columns === 4
          ? "grid grid-cols-4"
          : fullWidth
            ? "flex w-full"
            : "inline-flex";

  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className={cn(
        gridColsClass,
        "items-center gap-0.5 rounded-md bg-muted p-0.5 dark:bg-background",
      )}
    >
      {options.map((opt) => {
        const selected = opt.value === value;
        return (
          <button
            key={String(opt.value)}
            type="button"
            disabled={opt.disabled}
            aria-pressed={selected}
            title={opt.title}
            onClick={() => onChange(opt.value)}
            className={cn(
              "inline-flex h-5 items-center justify-center rounded-sm px-2 text-xs leading-none font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-45",
              fullWidth && !columns && "min-w-0 flex-1",
              selected
                ? "bg-card text-foreground shadow-xs dark:bg-accent"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <span className="truncate">{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
}

export interface ViewportHeaderToggleProps {
  active: boolean;
  onClick: () => void;
  title?: string;
  ariaLabel: string;
  disabled?: boolean;
  children: ReactNode;
  testId?: string;
}

export function ViewportHeaderToggle({
  active,
  onClick,
  title,
  ariaLabel,
  disabled = false,
  children,
  testId,
}: ViewportHeaderToggleProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-pressed={active}
      aria-label={ariaLabel}
      title={title ?? ariaLabel}
      data-testid={testId}
      className={cn(ICON_BTN_CLASS, active && ACTIVE_BTN_CLASS)}
    >
      {children}
    </button>
  );
}

export interface ViewportHeaderScrubControlProps {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  formatValue: (value: number) => string;
  onChange: (value: number) => void;
  icon?: ReactNode;
  disabled?: boolean;
  inPopover?: boolean;
  controlId?: string;
  popoverFooter?: ReactNode;
}

export function ViewportHeaderScrubControl({
  label,
  value,
  min,
  max,
  step,
  formatValue,
  onChange,
  icon,
  disabled = false,
  inPopover = false,
  controlId,
  popoverFooter,
}: ViewportHeaderScrubControlProps) {
  const [open, setOpen] = useState(false);
  const dragRef = useRef<{
    startX: number;
    startValue: number;
    moved: boolean;
    pointerId: number;
  } | null>(null);
  const suppressNextClickRef = useRef(false);

  const clampAndRound = useCallback(
    (raw: number) => {
      const clamped = Math.min(max, Math.max(min, raw));
      const snapped = Math.round(clamped / step) * step;
      return Number(snapped.toFixed(4));
    },
    [max, min, step],
  );

  if (inPopover) {
    if (popoverFooter) {
      return (
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <input
              id={controlId}
              type="range"
              aria-label={label}
              min={min}
              max={max}
              step={step}
              value={value}
              disabled={disabled}
              onChange={(e) => onChange(clampAndRound(Number(e.target.value)))}
              className="h-1.5 min-w-0 flex-1 accent-foreground"
            />
            <span className="w-10 shrink-0 text-right font-sans text-xs leading-none tabular-nums text-muted-foreground">
              {formatValue(value)}
            </span>
          </div>
          {popoverFooter}
        </div>
      );
    }

    return (
      <div className="flex items-center gap-2">
        <input
          id={controlId}
          type="range"
          aria-label={label}
          min={min}
          max={max}
          step={step}
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(clampAndRound(Number(e.target.value)))}
          className="h-1.5 w-24 accent-foreground"
        />
        <span className="w-10 text-right font-sans text-xs leading-none tabular-nums text-muted-foreground">
          {formatValue(value)}
        </span>
      </div>
    );
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next && suppressNextClickRef.current) {
          suppressNextClickRef.current = false;
          return;
        }
        setOpen(next);
      }}
    >
      <PopoverTrigger
        type="button"
        disabled={disabled}
        title={`${label}（左右拖拽微调，或点击打开滑块）`}
        aria-label={label}
        onPointerDown={(e) => {
          if (disabled || e.button !== 0) return;
          suppressNextClickRef.current = false;
          dragRef.current = {
            startX: e.clientX,
            startValue: value,
            moved: false,
            pointerId: e.pointerId,
          };
        }}
        onPointerMove={(e) => {
          const drag = dragRef.current;
          if (!drag) return;
          const dx = e.clientX - drag.startX;
          if (!drag.moved) {
            if (Math.abs(dx) < 4) return;
            drag.moved = true;
            try {
              e.currentTarget.setPointerCapture(drag.pointerId);
            } catch {
              void 0;
            }
          }
          const span = max - min;
          const next = clampAndRound(drag.startValue + (dx / 140) * span);
          if (next !== value) onChange(next);
        }}
        onPointerUp={(e) => {
          const drag = dragRef.current;
          dragRef.current = null;
          if (drag?.moved) {
            suppressNextClickRef.current = true;
            try {
              if (e.currentTarget.hasPointerCapture(drag.pointerId)) {
                e.currentTarget.releasePointerCapture(drag.pointerId);
              }
            } catch {
              void 0;
            }
          }
        }}
        onPointerCancel={() => {
          dragRef.current = null;
        }}
        className={cn(ICON_BTN_CLASS, "cursor-ew-resize", open && ACTIVE_BTN_CLASS)}
      >
        {icon}
        <span className="font-sans text-xs leading-none tabular-nums">{formatValue(value)}</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-56 p-(--sc-pad-box-x)">
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-foreground">{label}</span>
            <span className="font-sans tabular-nums text-muted-foreground">
              {formatValue(value)}
            </span>
          </div>
          <input
            type="range"
            aria-label={label}
            min={min}
            max={max}
            step={step}
            value={value}
            disabled={disabled}
            onChange={(e) => onChange(clampAndRound(Number(e.target.value)))}
            className="h-1.5 w-full accent-foreground"
          />
          {popoverFooter}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export interface ViewportZoomControlProps {
  scale: number;
  onZoomOut: () => void;
  onZoomIn: () => void;
  onFit: () => void;
  onZoomPreset?: (scale: number) => void;
}

const ZOOM_PRESETS = [0.5, 1, 2, 4] as const;

export function ViewportZoomControl({
  scale,
  onZoomOut,
  onZoomIn,
  onFit,
  onZoomPreset,
}: ViewportZoomControlProps) {
  const pct = `${Math.round(scale * 100)}%`;
  return (
    <div
      className="flex shrink-0 items-center gap-0.5"
      role="group"
      aria-label="画布缩放"
      data-testid="viewport-zoom-control"
    >
      <button
        type="button"
        onClick={onZoomOut}
        className={cn(
          ICON_BTN_CLASS,
          "size-6 px-0",
          onZoomPreset && "hidden @[340px]/viewport-header:inline-flex",
        )}
        title="缩小"
        aria-label="缩小"
      >
        <ZoomOut className="size-3.5" aria-hidden="true" />
      </button>
      {onZoomPreset ? (
        <Popover>
          <PopoverTrigger
            type="button"
            className={cn(ICON_BTN_CLASS, "justify-center px-1.5 font-sans tabular-nums")}
            title="选择缩放比例"
            aria-label={`当前缩放 ${pct}`}
          >
            <span>{pct}</span>
            <ChevronDown className="size-3" aria-hidden="true" />
          </PopoverTrigger>
          <PopoverContent align="end" className="w-36 p-1">
            <div className="flex flex-col gap-0.5">
              <div className="flex items-center justify-between gap-1 border-b border-border px-1 pb-1 @[340px]/viewport-header:hidden">
                <button
                  type="button"
                  onClick={onZoomOut}
                  className={cn(ICON_BTN_CLASS, "flex-1")}
                  aria-label="缩小画布"
                >
                  <ZoomOut className="size-3.5" aria-hidden="true" />
                </button>
                <span className="font-sans text-xs tabular-nums text-muted-foreground">{pct}</span>
                <button
                  type="button"
                  onClick={onZoomIn}
                  className={cn(ICON_BTN_CLASS, "flex-1")}
                  aria-label="放大画布"
                >
                  <ZoomIn className="size-3.5" aria-hidden="true" />
                </button>
              </div>
              <button
                type="button"
                onClick={onFit}
                className={cn(ICON_BTN_CLASS, "w-full justify-between px-2")}
              >
                <span>适应视口</span>
                <span className="text-muted-foreground">Fit</span>
              </button>
              {ZOOM_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => onZoomPreset(preset)}
                  className={cn(
                    ICON_BTN_CLASS,
                    "w-full justify-between px-2 font-sans tabular-nums",
                  )}
                >
                  <span>{preset === 1 ? "原始大小" : `${preset * 100}%`}</span>
                  <span className="text-muted-foreground">{preset * 100}%</span>
                </button>
              ))}
            </div>
          </PopoverContent>
        </Popover>
      ) : (
        <span className="min-w-10 text-center font-sans text-xs leading-none font-medium tabular-nums text-foreground">
          {pct}
        </span>
      )}
      <button
        type="button"
        onClick={onZoomIn}
        className={cn(
          ICON_BTN_CLASS,
          "size-6 px-0",
          onZoomPreset && "hidden @[340px]/viewport-header:inline-flex",
        )}
        title="放大"
        aria-label="放大"
      >
        <ZoomIn className="size-3.5" aria-hidden="true" />
      </button>
      <button
        type="button"
        onClick={onFit}
        className={cn(ICON_BTN_CLASS, "size-6 px-0")}
        title="适应视口（双击空白）"
        aria-label="适应视口"
      >
        <Maximize className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}
