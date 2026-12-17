import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import { Link } from "react-router-dom";
import { AnimatePresence, m } from "motion/react";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible";
import * as SidebarPrimitive from "@animate-ui/react/primitives/sidebar";
import {
  blur,
  transition as motionTransition,
  useShouldReduceMotion,
  useTempoTransition,
} from "@animate-ui/react/utils/motion";
import { useAppMotion } from "@/components/motion/MotionRuntimeContext";
import { Icon, type IconName } from "@/components/ui/Icon";
import { cn } from "@/lib/utils";
import styles from "./SidebarTreeNav.module.css";

export interface SidebarBadge {
  text: string;
  srLabel?: string;
  tone: "neutral" | "info" | "danger";
}

export interface SidebarTreeSubItem {
  id: string;
  label: string;
  to: string;
  active: boolean;
  replace?: boolean;
  testId?: string;
  badge?: SidebarBadge;
}

export interface SidebarTreeItem {
  id: string;
  label: string;
  icon?: IconName;
  to: string;
  active: boolean;
  allowReselect?: boolean;
  replace?: boolean;
  external?: boolean;
  testId?: string;
  badges?: SidebarBadge[];
  hideBadgesWhenOpen?: boolean;
  children?: SidebarTreeSubItem[];
}

export const SIDEBAR_PARENT_ROW_CLASS =
  "sc-press relative flex min-h-(--sc-ctrl-h-md) min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1 text-start text-sm text-secondary-foreground no-underline hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring";

const SUB_ROW_CLASS =
  "sc-press relative flex min-h-(--sc-ctrl-h-sm) min-w-0 w-full items-center gap-2 rounded-md px-2 py-1 text-start text-sm text-secondary-foreground no-underline hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring";

const ROW_ACTIVE_CLASS =
  "bg-selected font-medium text-foreground hover:bg-selected before:absolute before:inset-y-1.5 before:start-0 before:w-0.5 before:rounded-full before:bg-foreground";

const SUB_ROW_ACTIVE_CLASS =
  "bg-selected font-medium text-foreground hover:bg-selected before:absolute before:inset-y-1 before:-start-[11px] before:w-0.5 before:rounded-full before:bg-foreground";

const CHEVRON_BTN_CLASS =
  "sc-press inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring";

const BADGE_CLASS =
  "inline-flex items-center whitespace-nowrap rounded-md px-1.5 py-0.5 text-xs leading-none font-medium tabular-nums";

function badgeClass(tone: SidebarBadge["tone"]) {
  if (tone === "info") return cn(BADGE_CLASS, "bg-status-info-soft text-status-info");
  if (tone === "danger") return cn(BADGE_CLASS, "bg-status-danger-soft text-status-danger");
  return cn(BADGE_CLASS, "bg-muted text-secondary-foreground");
}

function isPlainLeftClick(event: MouseEvent<HTMLAnchorElement>) {
  return event.button === 0 && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
}

export function SidebarSubmenuMotion({ open, children }: { open: boolean; children: ReactNode }) {
  const appMotion = useAppMotion();
  const reduced = useShouldReduceMotion();
  const disclosure = useTempoTransition(motionTransition.disclosure);
  const fade = useTempoTransition(motionTransition.swap);
  const innerRef = useRef<HTMLDivElement>(null);
  const wasOpenRef = useRef(open);

  useLayoutEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    const el = innerRef.current;
    if (!appMotion || !el || !justOpened || reduced || typeof el.animate !== "function") return;
    const rows = [...el.querySelectorAll<HTMLElement>('[data-slot="sidebar-menu-sub-item"]')];
    if (!rows.length) return;
    const dir = getComputedStyle(el).direction === "rtl" ? -1 : 1;
    const animations = rows.map((row, index) =>
      row.animate(
        [
          { opacity: 0, filter: blur.icon, translate: `${8 * dir}px 0` },
          { opacity: 1, filter: "blur(0px)", translate: "0 0" },
        ],
        {
          duration: 240,
          easing: "cubic-bezier(0.215, 0.61, 0.355, 1)",
          delay: index * 33,
          fill: "backwards",
        },
      ),
    );
    return () => {
      for (const anim of animations) anim.cancel();
    };
  }, [appMotion, open, reduced]);

  if (!appMotion) {
    return open ? (
      <CollapsiblePanel keepMounted className={styles.submenuPanel}>
        <div ref={innerRef} data-slot="sidebar-menu-sub">
          {children}
        </div>
      </CollapsiblePanel>
    ) : null;
  }

  return (
    <AnimatePresence initial={false}>
      {open ? (
        <CollapsiblePanel
          keepMounted
          render={
            <m.div
              className={styles.submenuPanel}
              initial={
                reduced ? { opacity: 0 } : { height: 0, opacity: 0, filter: blur.disclosure }
              }
              animate={
                reduced
                  ? { opacity: 1, transition: fade }
                  : {
                      height: "auto",
                      opacity: 1,
                      filter: "blur(0px)",
                      transitionEnd: { filter: "none" },
                      transition: disclosure,
                    }
              }
              exit={
                reduced
                  ? { opacity: 0, transition: fade }
                  : {
                      height: 0,
                      opacity: 0,
                      filter: blur.disclosure,
                      transition: disclosure,
                    }
              }
            />
          }
        >
          <div ref={innerRef} data-slot="sidebar-menu-sub">
            {children}
          </div>
        </CollapsiblePanel>
      ) : null}
    </AnimatePresence>
  );
}

interface SidebarExpandedGroupsContextValue {
  expandedIds: ReadonlySet<string>;
  setGroupOpen: (id: string, open: boolean) => void;
  openGroups: (ids: readonly string[]) => void;
}

const SidebarExpandedGroupsContext = createContext<SidebarExpandedGroupsContextValue | null>(null);

function readStoredExpandedIds(storageKey: string): Set<string> {
  try {
    const raw = sessionStorage.getItem(storageKey);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item): item is string => typeof item === "string"));
  } catch {
    return new Set();
  }
}

export function SidebarExpandedGroupsProvider({
  storageKey = "anno.sidebar-expanded",
  children,
}: {
  storageKey?: string;
  children: ReactNode;
}) {
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() =>
    readStoredExpandedIds(storageKey),
  );

  useEffect(() => {
    try {
      sessionStorage.setItem(storageKey, JSON.stringify([...expandedIds]));
    } catch {
      return;
    }
  }, [expandedIds, storageKey]);

  const setGroupOpen = useCallback((id: string, open: boolean) => {
    setExpandedIds((prev) => {
      if (prev.has(id) === open) return prev;
      const next = new Set(prev);
      if (open) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const openGroups = useCallback((ids: readonly string[]) => {
    if (ids.length === 0) return;
    setExpandedIds((prev) => {
      if (ids.every((id) => prev.has(id))) return prev;
      const next = new Set(prev);
      for (const id of ids) next.add(id);
      return next;
    });
  }, []);

  const value = useMemo<SidebarExpandedGroupsContextValue>(
    () => ({ expandedIds, setGroupOpen, openGroups }),
    [expandedIds, openGroups, setGroupOpen],
  );

  return (
    <SidebarExpandedGroupsContext.Provider value={value}>
      {children}
    </SidebarExpandedGroupsContext.Provider>
  );
}

export function useSidebarExpandedGroups(
  items: readonly SidebarTreeItem[],
  initialOpenIds: readonly string[] = [],
) {
  const shared = useContext(SidebarExpandedGroupsContext);
  const activeGroupIds = useMemo(
    () => items.filter((item) => item.children?.length && item.active).map((item) => item.id),
    [items],
  );
  const activeKey = activeGroupIds.join("|");
  const [localExpandedIds, setLocalExpandedIds] = useState<Set<string>>(
    () => new Set([...initialOpenIds, ...activeGroupIds]),
  );
  const [syncedState, setSyncedState] = useState<{ initialized: boolean; activeKey: string }>({
    initialized: false,
    activeKey: "",
  });

  const baseExpandedIds = shared ? shared.expandedIds : localExpandedIds;
  const pendingIds = useMemo(() => {
    if (!syncedState.initialized) return [...initialOpenIds, ...activeGroupIds];
    if (syncedState.activeKey !== activeKey) return activeGroupIds;
    return [];
  }, [activeGroupIds, activeKey, initialOpenIds, syncedState.activeKey, syncedState.initialized]);

  const expandedIds = useMemo<ReadonlySet<string>>(() => {
    if (pendingIds.length === 0 || pendingIds.every((id) => baseExpandedIds.has(id))) {
      return baseExpandedIds;
    }
    const next = new Set(baseExpandedIds);
    for (const id of pendingIds) next.add(id);
    return next;
  }, [baseExpandedIds, pendingIds]);

  const openGroups = useCallback(
    (ids: readonly string[]) => {
      if (ids.length === 0) return;
      if (shared) {
        shared.openGroups(ids);
        return;
      }
      setLocalExpandedIds((prev) => {
        if (ids.every((id) => prev.has(id))) return prev;
        const next = new Set(prev);
        for (const id of ids) next.add(id);
        return next;
      });
    },
    [shared],
  );

  useLayoutEffect(() => {
    if (!syncedState.initialized || syncedState.activeKey !== activeKey) {
      openGroups(pendingIds);
      setSyncedState({ initialized: true, activeKey });
    }
  }, [activeKey, openGroups, pendingIds, syncedState.activeKey, syncedState.initialized]);

  const setGroupOpen = useCallback(
    (id: string, open: boolean) => {
      if (shared) {
        shared.setGroupOpen(id, open);
        return;
      }
      setLocalExpandedIds((prev) => {
        if (prev.has(id) === open) return prev;
        const next = new Set(prev);
        if (open) next.add(id);
        else next.delete(id);
        return next;
      });
    },
    [shared],
  );

  const toggleGroup = useCallback(
    (id: string) => {
      setGroupOpen(id, !expandedIds.has(id));
    },
    [expandedIds, setGroupOpen],
  );

  const openGroup = useCallback(
    (id: string) => {
      setGroupOpen(id, true);
    },
    [setGroupOpen],
  );

  return { expandedIds, setGroupOpen, toggleGroup, openGroup };
}

export function SidebarHighlightScope({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  const canAnimate =
    typeof Element !== "undefined" && typeof Element.prototype.animate === "function";
  if (!canAnimate) {
    return <div className={className}>{children}</div>;
  }
  return <SidebarPrimitive.Highlight className={className}>{children}</SidebarPrimitive.Highlight>;
}

export function SidebarTreeNav({
  items,
  expandedIds,
  onToggleGroup,
  onSetGroupOpen,
  onOpenGroup,
  onDismiss,
}: {
  items: readonly SidebarTreeItem[];
  expandedIds: ReadonlySet<string>;
  onToggleGroup: (id: string) => void;
  onSetGroupOpen?: (id: string, open: boolean) => void;
  onOpenGroup?: (id: string) => void;
  onDismiss?: () => void;
}) {
  return (
    <ul className="space-y-0.5">
      {items.map((item) => {
        const hasChildren = Boolean(item.children?.length);
        const open = expandedIds.has(item.id);
        const activeChild = item.children?.find((child) => child.active);
        const highlightParent = item.active && (!hasChildren || !open || !activeChild);

        if (!hasChildren) {
          return (
            <li key={item.id} className="relative">
              <Link
                to={item.to}
                replace={item.replace}
                data-sidebar="menu-button"
                data-testid={item.testId}
                aria-current={item.active ? "page" : undefined}
                onClick={(event) => {
                  if (!isPlainLeftClick(event)) return;
                  if (item.active && !item.allowReselect) {
                    event.preventDefault();
                  }
                  onDismiss?.();
                }}
                className={cn(SIDEBAR_PARENT_ROW_CLASS, "w-full", item.active && ROW_ACTIVE_CLASS)}
              >
                {item.icon && <Icon name={item.icon} size={15} className="shrink-0" />}
                <span className="min-w-0 flex-1 truncate">{item.label}</span>
                {item.external && (
                  <Icon
                    name="arrowRight"
                    size={13}
                    className="shrink-0 text-muted-foreground -rotate-45 rtl:rotate-[225deg]"
                  />
                )}
                {item.badges && item.badges.length > 0 && (
                  <span className="ms-auto inline-flex shrink-0 items-center gap-1">
                    {item.badges.map((badge) => (
                      <span
                        key={`${badge.tone}-${badge.text}-${badge.srLabel ?? ""}`}
                        className={badgeClass(badge.tone)}
                      >
                        {badge.text}
                        {badge.srLabel && <span className="sr-only"> {badge.srLabel}</span>}
                      </span>
                    ))}
                  </span>
                )}
              </Link>
            </li>
          );
        }

        return (
          <li key={item.id}>
            <Collapsible
              open={open}
              onOpenChange={(nextOpen) => {
                if (onSetGroupOpen) onSetGroupOpen(item.id, nextOpen);
                else if (nextOpen !== open) onToggleGroup(item.id);
              }}
            >
              <div className="relative flex items-center gap-0.5">
                <Link
                  to={item.to}
                  replace={item.replace}
                  data-sidebar="menu-button"
                  data-testid={item.testId}
                  aria-current={highlightParent ? "page" : undefined}
                  onClick={(event) => {
                    if (!isPlainLeftClick(event)) return;
                    onOpenGroup?.(item.id);
                    if (item.active && !activeChild) {
                      event.preventDefault();
                      onDismiss?.();
                    } else {
                      onDismiss?.();
                    }
                  }}
                  className={cn(
                    SIDEBAR_PARENT_ROW_CLASS,
                    highlightParent && ROW_ACTIVE_CLASS,
                    item.active && open && "font-medium text-foreground",
                  )}
                >
                  {item.icon && <Icon name={item.icon} size={15} className="shrink-0" />}
                  <span className="min-w-0 flex-1 truncate">{item.label}</span>
                  {item.badges && item.badges.length > 0 && !(item.hideBadgesWhenOpen && open) && (
                    <span className="ms-auto inline-flex shrink-0 items-center gap-1">
                      {item.badges.map((badge) => (
                        <span
                          key={`${badge.tone}-${badge.text}-${badge.srLabel ?? ""}`}
                          className={badgeClass(badge.tone)}
                        >
                          {badge.text}
                          {badge.srLabel && <span className="sr-only"> {badge.srLabel}</span>}
                        </span>
                      ))}
                    </span>
                  )}
                </Link>
                <CollapsibleTrigger
                  aria-label={`${open ? "收起" : "展开"} ${item.label} 子菜单`}
                  className={CHEVRON_BTN_CLASS}
                >
                  <Icon
                    name="chevRight"
                    size={14}
                    className={cn(styles.chevron, open && styles.chevronOpen)}
                  />
                </CollapsibleTrigger>
              </div>
              <SidebarSubmenuMotion open={open}>
                <ul className="ms-3.5 mt-0.5 space-y-0.5 border-s border-border ps-2.5 pb-1">
                  {item.children!.map((sub) => (
                    <li key={sub.id} data-slot="sidebar-menu-sub-item" className="relative">
                      <Link
                        to={sub.to}
                        replace={sub.replace}
                        data-sidebar="menu-sub-button"
                        data-testid={sub.testId}
                        aria-current={sub.active ? "page" : undefined}
                        onClick={(event) => {
                          if (!isPlainLeftClick(event)) return;
                          if (sub.active) {
                            event.preventDefault();
                            onDismiss?.();
                          } else {
                            onDismiss?.();
                          }
                        }}
                        className={cn(SUB_ROW_CLASS, sub.active && SUB_ROW_ACTIVE_CLASS)}
                      >
                        <span className="min-w-0 flex-1 truncate">{sub.label}</span>
                        {sub.badge && (
                          <span className={badgeClass(sub.badge.tone)}>
                            {sub.badge.text}
                            {sub.badge.srLabel && (
                              <span className="sr-only"> {sub.badge.srLabel}</span>
                            )}
                          </span>
                        )}
                      </Link>
                    </li>
                  ))}
                </ul>
              </SidebarSubmenuMotion>
            </Collapsible>
          </li>
        );
      })}
    </ul>
  );
}
