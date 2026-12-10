import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import {
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { ChevronDown, Ellipsis } from "lucide-react";
import { DeferredPopup } from "@/components/ui/DeferredPopup";
import { cn } from "@/lib/utils";
import styles from "./ContextToolbar.module.css";
import { useContextToolbarRail } from "./workbenchToolbarChrome";

const ContextToolbarPanel = lazy(() => import("./ContextToolbarPanel"));

export interface ContextToolbarAction {
  id: string;
  label: string;
  shortLabel?: string;
  icon: ReactNode;
  onSelect: () => void;
  active?: boolean;
  disabled?: boolean;
}

interface ContextToolbarProps {
  id: string;
  label: string;
  summary: ReactNode;
  summaryLabel: string;
  summaryTitle?: string;
  quickActions: readonly ContextToolbarAction[];
  primaryContent?: ReactNode;
  panelSize?: "compact" | "wide";
  children: (close: () => void) => ReactNode;
}

export function ContextToolbar({
  id,
  label,
  summary,
  summaryLabel,
  summaryTitle,
  quickActions,
  primaryContent,
  panelSize = "wide",
  children,
}: ContextToolbarProps) {
  const rail = useContextToolbarRail();
  const [panelState, setPanelState] = useState<"untouched" | "open" | "closed">("untouched");
  const open = panelState === "open";
  const [quickOpen, setQuickOpen] = useState(false);
  const summaryRef = useRef<HTMLButtonElement>(null);
  const summaryContentRef = useRef<HTMLSpanElement>(null);
  const [compactWidth, setCompactWidth] = useState<number>();
  const hiddenBySiblingPanel =
    rail !== null && rail.activePanelId !== null && rail.activePanelId !== id;

  useEffect(() => {
    if (!rail) return;
    if (rail.activeQuickId !== null && rail.activeQuickId !== id && quickOpen) {
      setQuickOpen(false);
    }
    if (rail.activePanelId !== null && rail.activePanelId !== id && open) {
      setPanelState("closed");
      setQuickOpen(false);
    }
  }, [rail, id, quickOpen, open]);

  useEffect(() => {
    return () => {
      if (!rail) return;
      if (rail.activeQuickId === id) rail.setActiveQuickId(null);
      if (rail.activePanelId === id) rail.setActivePanelId(null);
    };
  }, [rail, id]);

  const setQuick = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      setQuickOpen((prev) => {
        const resolved = typeof next === "function" ? next(prev) : next;
        if (rail) {
          if (resolved) rail.setActiveQuickId(id);
          else if (rail.activeQuickId === id) rail.setActiveQuickId(null);
        }
        return resolved;
      });
    },
    [rail, id],
  );

  useLayoutEffect(() => {
    const content = summaryContentRef.current;
    if (!content) return;
    const measure = () => {
      const width = content.getBoundingClientRect().width;
      if (width > 0) setCompactWidth(Math.min(240, Math.ceil(width) + 26));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(content);
    return () => observer.disconnect();
  }, []);
  const returnFocus = useRef(false);
  const capsuleRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (panelState === "closed" && returnFocus.current) {
      summaryRef.current?.focus({ preventScroll: true });
      setQuick(false);
    }
  }, [panelState, setQuick]);
  const sourceRef = useRef<DOMRect | null>(null);

  const prepareMotion = useCallback((opening: boolean, compactWidth?: number | null) => {
    const panel = panelRef.current;
    const source = opening ? sourceRef.current : capsuleRef.current?.getBoundingClientRect();
    const target = panel?.getBoundingClientRect();
    if (!panel || !source || !target || !target.width || !target.height) return;
    const sourceWidth =
      !opening && compactWidth != null ? Math.min(compactWidth, source.width) : source.width;
    const capsuleTransform = `translate(${source.x - target.x}px, ${source.y - target.y}px) scale(${sourceWidth / target.width}, ${source.height / target.height})`;
    const interrupted = panel.getAttribute("data-motion-ready") === "true";
    const current = getComputedStyle(panel);
    const from = interrupted ? current.transform : capsuleTransform;
    const opacity = interrupted ? current.opacity : "0.25";
    const radius = interrupted ? current.borderRadius : "999px";
    panel.style.setProperty("--toolbar-from", from);
    panel.style.setProperty("--toolbar-from-opacity", opacity);
    panel.style.setProperty("--toolbar-from-radius", radius);
    panel.style.setProperty("--toolbar-target", capsuleTransform);
    panel.setAttribute("data-motion-ready", "true");
  }, []);
  const prepareOpenMotion = useCallback(() => prepareMotion(true), [prepareMotion]);

  function changeOpen(next: boolean, restoreFocus = true) {
    if (next) {
      sourceRef.current = capsuleRef.current?.getBoundingClientRect() ?? null;
      returnFocus.current = false;
      if (rail) {
        rail.setActivePanelId(id);
        rail.setActiveQuickId(null);
      }
    } else {
      returnFocus.current = restoreFocus;
      if (rail && rail.activePanelId === id) {
        rail.setActivePanelId(null);
      }
    }
    prepareMotion(next, compactWidth);
    setPanelState(next ? "open" : "closed");
  }

  return (
    <>
      <div
        ref={capsuleRef}
        data-testid={`${id}-tool-capsule`}
        data-workbench-context-quick-tools={quickOpen ? "" : undefined}
        data-expanded={quickOpen}
        data-panel-open={open || hiddenBySiblingPanel}
        aria-hidden={open || hiddenBySiblingPanel}
        // eslint-disable-next-line no-restricted-syntax -- Intrinsic text measurement supplies a dynamic CSS width variable.
        style={
          {
            "--toolbar-compact-width": compactWidth == null ? undefined : `${compactWidth}px`,
          } as CSSProperties
        }
        className={cn(
          rail
            ? "pointer-events-auto relative h-9 shrink-0 max-w-full"
            : "absolute left-3 top-3 z-local-5 h-9 max-w-[calc(100%-1.5rem)]",
          styles.capsule,
        )}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (event.key === "Escape" && (open || quickOpen)) {
            event.preventDefault();
            event.stopPropagation();
            if (open) changeOpen(false);
            else setQuick(false);
          }
        }}
        onPointerEnter={(event) => {
          if (event.pointerType === "mouse" && event.buttons === 0) setQuick(true);
        }}
        onPointerLeave={(event) => {
          if (
            event.pointerType === "mouse" &&
            !event.currentTarget.querySelector(":focus-visible")
          ) {
            setQuick(false);
          }
        }}
        onFocusCapture={() => setQuick(true)}
        onBlurCapture={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setQuick(false);
        }}
        onPointerDown={(event) => event.stopPropagation()}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="overflow-hidden rounded-[1.125rem] border border-border/60 bg-card/95 shadow-sm backdrop-blur-md">
          <div className="flex h-[34px] min-w-0 items-center">
            <button
              ref={summaryRef}
              type="button"
              data-workbench-context-toolbar-trigger
              data-testid={`${id}-settings-trigger`}
              aria-label={summaryLabel}
              aria-expanded={quickOpen}
              title={summaryTitle}
              className="flex h-full w-full min-w-0 items-center gap-2 overflow-hidden whitespace-nowrap rounded-full px-3 text-sm leading-none text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              onClick={() => setQuick((prev) => !prev)}
            >
              <span
                ref={summaryContentRef}
                className="flex w-max shrink-0 items-center gap-2 leading-none [&>span]:inline-flex [&>span]:items-center [&>span]:leading-none"
              >
                {summary}
              </span>
              <ChevronDown
                aria-hidden
                className={cn(
                  "absolute right-3 size-3.5 text-muted-foreground transition-[transform,opacity] duration-(--sc-duration-swap) motion-reduce:transition-none",
                  quickOpen ? "rotate-180 opacity-100" : "opacity-0",
                )}
              />
            </button>
          </div>
          <div
            data-testid={`${id}-quick-disclosure`}
            aria-hidden={!quickOpen}
            inert={!quickOpen}
            className={cn(styles.quickDisclosure, quickOpen && styles.quickDisclosureOpen)}
          >
            <div className="min-h-0 overflow-hidden">
              <ScrollArea
                className={cn(
                  "flex max-h-[min(24rem,60vh)] flex-col gap-2 overflow-y-auto overscroll-contain px-2 pb-2 pt-1",
                  styles.quickContent,
                )}
              >
                <div
                  data-testid={`${id}-quick-tools`}
                  aria-hidden={!quickOpen}
                  className="flex flex-col gap-0.5"
                >
                  {quickActions.map((action) => (
                    <button
                      key={action.id}
                      type="button"
                      aria-label={action.label}
                      title={action.label}
                      aria-pressed={action.active}
                      disabled={action.disabled}
                      tabIndex={quickOpen ? 0 : -1}
                      className={cn(
                        "relative flex h-7 w-full shrink-0 items-center gap-2 rounded-lg px-2 text-sm leading-none transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-40 motion-reduce:transition-none",
                        action.active
                          ? "bg-primary/10 text-primary"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                      onClick={action.onSelect}
                    >
                      <span className="flex size-4 shrink-0 items-center justify-center">
                        {action.icon}
                      </span>
                      <span className="min-w-0 truncate">{action.shortLabel ?? action.label}</span>
                    </button>
                  ))}
                </div>
                {!open && primaryContent && (
                  <div
                    data-workbench-context-primary
                    className="flex min-w-0 flex-wrap items-center gap-1.5 [&_input]:max-w-full [&_select]:max-w-full"
                  >
                    {primaryContent}
                  </div>
                )}
                <button
                  type="button"
                  aria-haspopup="dialog"
                  aria-expanded={open}
                  aria-controls={open ? `${id}-settings-panel` : undefined}
                  onClick={() => changeOpen(true)}
                  aria-label={`更多 ${label} 工具`}
                  title="更多工具与设置"
                  tabIndex={quickOpen ? 0 : -1}
                  className="flex h-7 w-full shrink-0 items-center gap-2 rounded-lg px-2 text-sm leading-none text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                >
                  <Ellipsis className="size-4" />
                  <span>更多设置</span>
                </button>
              </ScrollArea>
            </div>
          </div>
        </div>
      </div>
      <div ref={anchorRef} className="pointer-events-none absolute inset-x-0 top-3 h-0" />
      {panelState !== "untouched" && (
        <DeferredPopup cancel={() => changeOpen(false, false)}>
          <ContextToolbarPanel
            id={id}
            open={open}
            anchor={anchorRef.current}
            label={label}
            panelRef={panelRef}
            compact={panelSize === "compact"}
            onClose={(restoreFocus) => changeOpen(false, restoreFocus)}
            onReady={prepareOpenMotion}
          >
            {children(() => changeOpen(false))}
          </ContextToolbarPanel>
        </DeferredPopup>
      )}
    </>
  );
}
