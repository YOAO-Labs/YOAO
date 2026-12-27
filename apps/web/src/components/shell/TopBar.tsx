import { useUserPreferences } from "@/pages/Workbench/state/useUserPreferences";
import { shortcutMode } from "@/pages/Workbench/state/shortcutMode";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useQueryClient, useIsFetching } from "@tanstack/react-query";
import { formatForAria, matchesKeyboardEvent } from "@tanstack/hotkeys";
import { clsx } from "clsx";
import { useAppMotion } from "@/components/motion/MotionRuntimeContext";
import { Icon } from "@/components/ui/Icon";
import { Tooltip } from "@/components/ui/Tooltip";
import { useTheme, type Resolved } from "@/hooks/useTheme";
import { usePermissions } from "@/hooks/usePermissions";
import type { IconName } from "@/components/ui/Icon";
import { HistoryNavigation } from "./HistoryNavigation";
import { useWhatsNewStore } from "./WhatsNewDialog";
import { appVersion } from "@/utils/releaseNotes";

const CommandPalette = lazy(() =>
  import("@/components/CommandPalette").then((module) => ({ default: module.CommandPalette })),
);

const NotificationsPopover = lazy(() =>
  import("./NotificationsPopover").then((module) => ({ default: module.NotificationsPopover })),
);

const SEARCH_KEY = "K";
const SIDEBAR_KEY = "B";
const EDITABLE_SELECTOR =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"]';

function shortcutLabel(key: typeof SEARCH_KEY | typeof SIDEBAR_KEY) {
  return formatForAria({ default: { key, ctrl: true }, alternates: [{ key, meta: true }] });
}

const ICON_BTN_CLASS =
  "inline-flex size-(--sc-ctrl-h-sm) cursor-pointer appearance-none items-center justify-center rounded-md border border-transparent bg-transparent text-muted-foreground sc-press hover:bg-accent hover:text-foreground";
const WHATS_NEW_LABEL = `YOAO：查看 v${appVersion} 更新内容`;

export interface SidebarToggleProps {
  collapsed: boolean;
  controlsId: string;
  onToggle: () => void;
}

interface TopBarProps {
  showHamburger?: boolean;
  drawerOpen?: boolean;
  onOpenDrawer?: () => void;
  sidebarToggle?: SidebarToggleProps;
}

export function TopBar({
  showHamburger = false,
  drawerOpen = false,
  onOpenDrawer,
  sidebarToggle,
}: TopBarProps) {
  const qc = useQueryClient();
  const isFetching = useIsFetching();
  const searchTrigger = useRef<HTMLButtonElement>(null);
  const [searchOpener, setSearchOpener] = useState<HTMLElement | null>(null);
  const { resolved, setTheme } = useTheme();
  const { isPersonal } = usePermissions();
  const appMotion = useAppMotion();
  const [themeSwap, setThemeSwap] = useState<{
    prev: Resolved;
    tick: number;
    direction: "to-dark" | "to-light";
  }>({ prev: resolved, tick: 0, direction: "to-dark" });
  if (themeSwap.prev !== resolved) {
    setThemeSwap({
      prev: resolved,
      tick: themeSwap.tick + 1,
      direction: resolved === "dark" ? "to-dark" : "to-light",
    });
  }

  const { prefs } = useUserPreferences();
  const physical = shortcutMode(prefs?.workbench?.shortcuts) === "physical";
  const toggleSidebar = sidebarToggle?.onToggle;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.repeat || event.defaultPrevented || !(event.ctrlKey || event.metaKey)) return;
      if (
        event.getModifierState?.("AltGraph") ||
        ["Dead", "Process", "Unidentified"].includes(event.key)
      )
        return;
      const letter = physical ? event.code : event.key.toUpperCase();
      const sidebar = letter === (physical ? "KeyB" : SIDEBAR_KEY);
      if (!sidebar && letter !== (physical ? "KeyK" : SEARCH_KEY)) return;
      const chord = physical
        ? { code: sidebar ? ("KeyB" as const) : ("KeyK" as const) }
        : ({ key: sidebar ? SIDEBAR_KEY : SEARCH_KEY } as const);
      if (
        !matchesKeyboardEvent(event, {
          ...chord,
          ctrl: event.ctrlKey,
          meta: event.metaKey,
          alt: !sidebar && event.altKey,
          shift: !sidebar && event.shiftKey,
        })
      )
        return;
      const active = document.activeElement;
      if (
        active?.closest(EDITABLE_SELECTOR) ||
        active?.closest('dialog[open], [role="dialog"], [role="alertdialog"], [role="menu"]') ||
        event
          .composedPath()
          .some((node) => node instanceof Element && node.matches(EDITABLE_SELECTOR))
      )
        return;
      if (sidebar) {
        if (!toggleSidebar) return;
        event.preventDefault();
        toggleSidebar();
        return;
      }
      event.preventDefault();
      setSearchOpener(
        active instanceof HTMLElement && active !== document.body ? active : searchTrigger.current,
      );
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [physical, toggleSidebar]);

  const handleRefresh = () => {
    qc.invalidateQueries();
  };

  const nextTheme = resolved === "dark" ? "light" : "dark";
  const themeIcon: IconName = nextTheme === "dark" ? "moon" : "sun";
  const themeActionLabel = nextTheme === "dark" ? "切到夜间" : "切到日间";
  const themeTitle = `当前${resolved === "dark" ? "夜间" : "日间"}，${themeActionLabel}`;
  const sidebarToggleLabel = sidebarToggle?.collapsed ? "展开侧边栏" : "收起侧边栏";

  return (
    <>
      <header
        data-app-topbar=""
        className="surface-shadow-sm z-base col-[1/-1] flex min-h-11 items-center justify-between border-b border-border bg-card/95 px-4 py-1.5 backdrop-blur supports-[backdrop-filter]:bg-card/85 max-sm:flex-wrap max-sm:gap-x-2 max-sm:gap-y-1 max-sm:px-1 max-sm:py-1"
      >
        <div className="flex min-w-0 shrink-0 items-center gap-6 max-sm:gap-1">
          {showHamburger && (
            <button
              type="button"
              id="shell-navigation-trigger"
              title="打开导航菜单"
              aria-label="打开导航菜单"
              aria-haspopup="dialog"
              aria-expanded={drawerOpen}
              aria-controls={drawerOpen ? "shell-navigation-drawer" : undefined}
              onClick={onOpenDrawer}
              className={ICON_BTN_CLASS}
            >
              <Icon name="menu" size={16} />
            </button>
          )}
          <button
            type="button"
            title={WHATS_NEW_LABEL}
            aria-label={WHATS_NEW_LABEL}
            aria-haspopup="dialog"
            onClick={() => useWhatsNewStore.getState().openManually()}
            className="inline-flex min-h-8 min-w-8 shrink-0 cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-md px-1 text-sm font-semibold tracking-[0.01em] hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring sm:pe-1.5"
          >
            <img src="/ai-annotation-platform-icon.svg" alt="" className="size-[22px] shrink-0" />
            <span className="max-sm:sr-only">YOAO</span>
          </button>
          <div className="flex shrink-0 items-center gap-2">
            <HistoryNavigation />
            {!showHamburger && sidebarToggle && (
              <Tooltip
                name={sidebarToggleLabel}
                hotkey={physical ? "Ctrl/⌘ B（美式键位）" : "Ctrl/⌘ B"}
                side="bottom"
              >
                <button
                  type="button"
                  aria-label={sidebarToggleLabel}
                  aria-expanded={!sidebarToggle.collapsed}
                  aria-controls={sidebarToggle.controlsId}
                  aria-keyshortcuts={physical ? undefined : shortcutLabel(SIDEBAR_KEY)}
                  onClick={sidebarToggle.onToggle}
                  className={ICON_BTN_CLASS}
                >
                  <Icon
                    name={sidebarToggle.collapsed ? "panelLeft" : "panelLeftFilled"}
                    size={16}
                  />
                </button>
              </Tooltip>
            )}
          </div>
        </div>

        <div className={showHamburger ? "shrink-0" : "flex min-w-0 flex-1 justify-center px-3"}>
          <button
            ref={searchTrigger}
            type="button"
            aria-label="全局搜索"
            aria-haspopup="dialog"
            aria-expanded={searchOpener !== null}
            aria-keyshortcuts={physical ? undefined : shortcutLabel(SEARCH_KEY)}
            title={physical ? "全局搜索 (Ctrl+K / ⌘K，美式键位)" : "全局搜索 (Ctrl+K / ⌘K)"}
            onClick={(event) => setSearchOpener(event.currentTarget)}
            className={
              showHamburger
                ? ICON_BTN_CLASS
                : "surface-shadow-sm flex h-(--sc-ctrl-h-sm) w-full max-w-[360px] cursor-pointer items-center gap-(--sc-ctrl-gap-sm) rounded-md border border-input bg-card px-(--sc-ctrl-px-sm) py-0 text-sm leading-none text-muted-foreground hover:border-strong hover:bg-accent"
            }
          >
            <Icon name="search" size={showHamburger ? 16 : 14} />
            {!showHamburger && (
              <>
                <span className="flex-1 truncate text-left">
                  {isPersonal ? "搜索项目、任务、数据集…" : "搜索项目、任务、数据集、成员…"}
                </span>
                <kbd className="inline-flex h-5 items-center rounded border border-border bg-muted px-1.5 font-mono text-xs leading-none">
                  Ctrl/⌘ K
                </kbd>
              </>
            )}
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-2 max-sm:ms-auto max-sm:max-w-full max-sm:flex-wrap max-sm:justify-end max-sm:gap-0.5">
          {appMotion ? (
            <appMotion.AnimateIcon animateOnHover={isFetching === 0} asChild>
              <button type="button" title="刷新" onClick={handleRefresh} className={ICON_BTN_CLASS}>
                <appMotion.RefreshCwIcon
                  size={15}
                  className={
                    isFetching > 0 ? "animate-spin motion-reduce:animate-pulse" : undefined
                  }
                  aria-hidden
                />
              </button>
            </appMotion.AnimateIcon>
          ) : (
            <button type="button" title="刷新" onClick={handleRefresh} className={ICON_BTN_CLASS}>
              <Icon
                name="refresh"
                size={15}
                className={isFetching > 0 ? "animate-spin motion-reduce:animate-pulse" : undefined}
              />
            </button>
          )}

          <button
            type="button"
            title={themeTitle}
            aria-label={themeTitle}
            onClick={(event) => setTheme(nextTheme, { origin: event.currentTarget })}
            className={clsx(ICON_BTN_CLASS, "text-foreground")}
          >
            <span className="sc-theme-icon-stage" aria-hidden="true">
              <span
                key={themeSwap.tick}
                className="sc-theme-icon-glyph"
                data-entering={themeSwap.tick > 0 ? "true" : undefined}
                data-direction={themeSwap.direction}
              >
                <Icon name={themeIcon} size={15} />
              </span>
            </span>
          </button>

          <Suspense
            fallback={
              <button
                type="button"
                aria-label="通知加载中"
                disabled
                className={clsx(ICON_BTN_CLASS, "disabled:cursor-not-allowed disabled:opacity-50")}
              >
                <Icon name="bell" size={15} />
              </button>
            }
          >
            <NotificationsPopover />
          </Suspense>
        </div>
      </header>
      {searchOpener && (
        <Suspense fallback={null}>
          <CommandPalette opener={searchOpener} onClose={() => setSearchOpener(null)} />
        </Suspense>
      )}
    </>
  );
}
