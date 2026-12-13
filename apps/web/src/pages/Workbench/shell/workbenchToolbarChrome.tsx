import {
  createContext,
  useContext,
  useEffect,
  useId,
  useMemo,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import { Lock, X } from "lucide-react";
import { Button } from "@/components/shadcn/ui/button";
import { cn } from "@/lib/utils";
import { WorkbenchSwitch } from "../components/WorkbenchSwitch";
import {
  WorkbenchToolIcon,
  type WorkbenchToolAccentGroup,
  type WorkbenchToolIconId,
} from "./WorkbenchToolIcon";

export const TOOLBAR_FIELD_LABEL_CLASS = "shrink-0 whitespace-nowrap text-xs text-muted-foreground";

export const TOOLBAR_SELECT_CLASS =
  "h-(--sc-ctrl-h-sm) min-w-0 w-full rounded-lg border border-border bg-muted/40 px-2 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50";

export function StaticToolIcon({
  id,
  group,
  size = 15,
  className,
}: {
  id: WorkbenchToolIconId;
  group: WorkbenchToolAccentGroup;
  size?: number;
  className?: string;
}) {
  return (
    <WorkbenchToolIcon
      id={id}
      group={group}
      size={size}
      hovered={false}
      active={false}
      className={className}
    />
  );
}

interface ContextToolbarRailContextValue {
  activeQuickId: string | null;
  activePanelId: string | null;
  canvasPointerActive: boolean;
  setActiveQuickId: Dispatch<SetStateAction<string | null>>;
  setActivePanelId: Dispatch<SetStateAction<string | null>>;
}

const ContextToolbarRailContext = createContext<ContextToolbarRailContextValue | null>(null);

export function useContextToolbarRail() {
  return useContext(ContextToolbarRailContext);
}

export function ContextToolbarRail({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  const [activeQuickId, setActiveQuickId] = useState<string | null>(null);
  const [activePanelId, setActivePanelId] = useState<string | null>(null);
  const [canvasPointerActive, setCanvasPointerActive] = useState(false);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("[data-workbench-context-capsule], [data-workbench-context-toolbar]")) {
        return;
      }
      setActiveQuickId(null);
      setCanvasPointerActive(true);
    };
    const clearCanvasPointer = () => setCanvasPointerActive(false);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("pointerup", clearCanvasPointer, true);
    window.addEventListener("pointercancel", clearCanvasPointer, true);
    window.addEventListener("blur", clearCanvasPointer);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("pointerup", clearCanvasPointer, true);
      window.removeEventListener("pointercancel", clearCanvasPointer, true);
      window.removeEventListener("blur", clearCanvasPointer);
    };
  }, []);

  const value = useMemo(
    () => ({
      activeQuickId,
      activePanelId,
      canvasPointerActive,
      setActiveQuickId,
      setActivePanelId,
    }),
    [activeQuickId, activePanelId, canvasPointerActive],
  );
  return (
    <ContextToolbarRailContext.Provider value={value}>
      <div
        data-workbench-context-toolbar-rail
        data-canvas-pointer-active={canvasPointerActive ? "true" : undefined}
        className={cn("pointer-events-none absolute inset-0 z-local-5", className)}
      >
        <div
          className={cn(
            "flex max-w-[calc(100%-0.75rem)] items-start gap-2 pl-3 pt-3 transition-opacity duration-(--sc-duration-swap) motion-reduce:transition-none",
            canvasPointerActive && "pointer-events-none opacity-55",
          )}
        >
          {children}
        </div>
      </div>
    </ContextToolbarRailContext.Provider>
  );
}

export function ToolPanelHeader({
  icon,
  title,
  subtitle,
  badge,
  badgeTone = "neutral",
  hotkey,
  closeAriaLabel,
  closeTitle = "收起设置，继续标注",
  testId,
  onClose,
}: {
  icon: ReactNode;
  title: string;
  subtitle?: string;
  badge?: string;
  badgeTone?: "neutral" | "caution" | "info" | "positive" | "danger";
  hotkey?: string;
  closeAriaLabel: string;
  closeTitle?: string;
  testId?: string;
  onClose: () => void;
}) {
  const badgeClass =
    badgeTone === "caution"
      ? "bg-status-caution-soft text-status-caution"
      : badgeTone === "info"
        ? "bg-status-info-soft text-status-info"
        : badgeTone === "positive"
          ? "bg-status-positive-soft text-status-positive"
          : badgeTone === "danger"
            ? "bg-status-danger-soft text-status-danger"
            : "bg-muted text-muted-foreground";

  return (
    <div
      data-testid={testId}
      className={cn("flex gap-2.5", subtitle ? "items-start" : "items-center")}
    >
      <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted text-foreground">
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex min-h-(--sc-ctrl-h-sm) flex-wrap items-center gap-1.5">
          <h2 className="m-0 text-sm font-semibold leading-none text-foreground">{title}</h2>
          {hotkey && (
            <kbd className="inline-flex h-5 items-center justify-center rounded border border-border bg-muted px-1.5 font-mono text-xs leading-none text-muted-foreground">
              {hotkey}
            </kbd>
          )}
          {badge && (
            <span
              className={cn(
                "inline-flex h-5 items-center rounded-full px-2 text-xs font-medium leading-none",
                badgeClass,
              )}
            >
              {badge}
            </span>
          )}
        </div>
        {subtitle && <p className="mb-0 mt-0.5 text-xs text-muted-foreground">{subtitle}</p>}
      </div>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        className={cn("shrink-0 rounded-full text-muted-foreground", subtitle && "mt-0.5")}
        aria-label={closeAriaLabel}
        title={closeTitle}
        onClick={onClose}
      >
        <X />
      </Button>
    </div>
  );
}

export function ToolPanelSection({
  title,
  hint,
  scope,
  children,
  first = false,
}: {
  title?: string;
  hint?: string;
  scope?: "session" | "preference" | "locked";
  children: ReactNode;
  first?: boolean;
}) {
  return (
    <section
      className={cn("flex min-w-0 flex-col gap-2", !first && "border-t border-border/60 pt-2.5")}
    >
      {(title || hint || scope) && (
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div className="flex items-center gap-1.5">
            {title && <h3 className="m-0 text-xs font-medium text-muted-foreground">{title}</h3>}
            {scope === "preference" && (
              <span className="rounded bg-muted px-1.5 py-0.5 text-xs leading-none text-muted-foreground">
                同步工作台偏好
              </span>
            )}
            {scope === "locked" && (
              <span className="inline-flex items-center gap-1 rounded bg-status-caution-soft px-1.5 py-0.5 text-xs leading-none text-status-caution">
                <Lock className="size-2.5" aria-hidden="true" />
                项目已锁定
              </span>
            )}
          </div>
          {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
        </div>
      )}
      {children}
    </section>
  );
}

export function ToolPanelFooter({
  hint,
  hintTestId,
  testId,
  children,
}: {
  hint: ReactNode;
  hintTestId?: string;
  testId?: string;
  children?: ReactNode;
}) {
  return (
    <div
      data-testid={testId}
      className="flex min-h-(--sc-ctrl-h-sm) flex-wrap items-center gap-x-3 gap-y-2 border-t border-border/70"
    >
      <div
        role="status"
        aria-live="polite"
        data-testid={hintTestId}
        className="min-w-0 flex-1 text-xs text-muted-foreground"
      >
        {hint}
      </div>
      {children && (
        <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">{children}</div>
      )}
    </div>
  );
}

export function ToolNoticeBanner({
  tone,
  children,
  action,
  testId,
}: {
  tone: "info" | "caution" | "danger";
  children: ReactNode;
  action?: ReactNode;
  testId?: string;
}) {
  const toneClass =
    tone === "danger"
      ? "bg-status-danger-soft text-status-danger"
      : tone === "caution"
        ? "bg-status-caution-soft text-status-caution"
        : "bg-status-info-soft text-status-info";
  return (
    <div
      data-testid={testId}
      role={tone === "danger" ? "alert" : "status"}
      className={cn(
        "flex min-h-(--sc-ctrl-h-sm) min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg px-2.5 text-xs",
        toneClass,
      )}
    >
      <span className="min-w-0 flex-1 break-words">{children}</span>
      {action}
    </div>
  );
}

export function ToolSwitchRow({
  label,
  description,
  checked,
  onCheckedChange,
  disabled,
  testId,
}: {
  label: string;
  description?: string;
  checked: boolean;
  onCheckedChange: (next: boolean) => void;
  disabled?: boolean;
  testId?: string;
}) {
  const id = useId();
  return (
    <div className="flex items-center justify-between gap-3">
      <div className="min-w-0 flex-1">
        <label htmlFor={id} className="block cursor-pointer text-sm text-foreground">
          {label}
        </label>
        {description && <p className="m-0 text-xs text-muted-foreground">{description}</p>}
      </div>
      <WorkbenchSwitch
        id={id}
        size="sm"
        checked={checked}
        onCheckedChange={onCheckedChange}
        disabled={disabled}
        data-testid={testId}
      />
    </div>
  );
}

export function ToolParamSlider({
  label,
  value,
  min,
  max,
  step = 1,
  unit = "",
  format,
  onChange,
  disabled,
  inputId,
  inputTestId,
  ariaLabel,
  title,
  trailing,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  unit?: string;
  format?: (value: number) => string;
  onChange: (value: number) => void;
  disabled?: boolean;
  inputId?: string;
  inputTestId?: string;
  ariaLabel?: string;
  title?: string;
  trailing?: ReactNode;
}) {
  const generatedId = useId();
  const id = inputId ?? generatedId;
  const display = format ? format(value) : `${value}${unit}`;
  return (
    <div className="flex min-w-0 items-center gap-2">
      <label htmlFor={id} className="shrink-0 whitespace-nowrap text-xs text-muted-foreground">
        {label}
      </label>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        aria-label={ariaLabel}
        title={title}
        data-testid={inputTestId}
        onChange={(event) => onChange(Number(event.target.value))}
        className="h-4 min-w-14 flex-1 cursor-pointer accent-primary disabled:cursor-not-allowed disabled:opacity-40"
      />
      <span className="min-w-10 text-right font-sans text-xs leading-none tabular-nums text-foreground">
        {display}
      </span>
      {trailing}
    </div>
  );
}
