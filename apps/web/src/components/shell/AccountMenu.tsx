import { NavLink } from "react-router-dom";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/shadcn/ui/dropdown-menu";
import { getDesktopBridge, requestOpenDesktopDiagnostics } from "@/api/desktopBridge";
import { Icon, type IconName } from "@/components/ui/Icon";
import { UserAvatar } from "@/components/ui/UserAvatar";
import { ROLE_LABELS } from "@/constants/roles";
import { useLogout } from "@/hooks/useAuth";
import { usePermissions } from "@/hooks/usePermissions";
import { useAuthStore } from "@/stores/authStore";
import { LogoutOfflineDialog } from "./LogoutOfflineDialog";
import { RailDrawerPage, RailUtilityTrigger, useRailUtility } from "./RailUtilities";

const roleLabels: Readonly<Partial<Record<string, string>>> = ROLE_LABELS;

const ACCOUNT_SHORTCUTS: ReadonlyArray<{ path: string; label: string; icon: IconName }> = [
  { path: "/settings/profile", label: "个人资料", icon: "user" },
  { path: "/settings/apikeys", label: "API 密钥", icon: "key" },
];

const DRAWER_ITEM =
  "flex min-h-11 w-full items-center gap-2 rounded-md px-2 text-start text-sm text-secondary-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring";

export function AccountMenu() {
  const user = useAuthStore((s) => s.user);
  const { canAccessPage } = usePermissions();
  const { mode, open, setOpen, dismissNavigation } = useRailUtility("account");
  const logout = useLogout();

  if (!user) return null;

  const shortcuts = canAccessPage("settings") ? ACCOUNT_SHORTCUTS : [];
  const inDrawer = mode === "drawer";
  const rtl = typeof document !== "undefined" && document.documentElement.dir === "rtl";
  const triggerProps = {
    utility: "account" as const,
    label: `账户菜单，${user.name}`,
    shortLabel: "账户",
    open,
    active: false,
  };
  const isPersonal = user.edition === "personal";
  const hasDesktopDiagnostics = Boolean(getDesktopBridge()?.openRedactedDiagnostics);
  const avatar = <UserAvatar user={user} size="sm" />;
  const identity = (
    <div className="flex min-w-0 items-center gap-2.5 px-2 py-1.5">
      <UserAvatar user={user} size="sm" />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-foreground">{user.name}</p>
        <p className="truncate text-xs text-muted-foreground">
          {isPersonal ? "个人版" : (roleLabels[user.role] ?? user.role)}
        </p>
      </div>
    </div>
  );

  const handleLogout = () => {
    setOpen(false);
    dismissNavigation();
    void logout.requestLogout();
  };

  if (inDrawer) {
    return (
      <>
        <RailUtilityTrigger {...triggerProps} onClick={() => setOpen(!open)}>
          {avatar}
        </RailUtilityTrigger>
        {open && (
          <RailDrawerPage>
            <div className="px-2 py-2">{identity}</div>
            <div aria-hidden="true" className="mx-3 h-px bg-border/70" />
            <nav aria-label="账户操作" className="space-y-0.5 p-2">
              {shortcuts.map(({ path, label, icon }) => (
                <NavLink key={path} to={path} onClick={dismissNavigation} className={DRAWER_ITEM}>
                  <Icon name={icon} size={16} className="shrink-0 text-muted-foreground" />
                  <span>{label}</span>
                </NavLink>
              ))}
              {hasDesktopDiagnostics && (
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    dismissNavigation();
                    requestOpenDesktopDiagnostics();
                  }}
                  className={DRAWER_ITEM}
                >
                  <Icon name="activity" size={16} className="shrink-0 text-muted-foreground" />
                  <span>桌面诊断与信息</span>
                </button>
              )}
              {shortcuts.length > 0 && (
                <div aria-hidden="true" className="my-1.5 h-px bg-border/70" />
              )}
              <button
                type="button"
                disabled={logout.isLoggingOut}
                onClick={handleLogout}
                className="flex min-h-11 w-full items-center gap-2 rounded-md px-2 text-start text-sm text-status-danger hover:bg-status-danger-soft focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
              >
                <Icon name="logout" size={16} className="shrink-0" />
                <span>退出登录</span>
              </button>
            </nav>
          </RailDrawerPage>
        )}
        <LogoutOfflineDialog logout={logout} />
      </>
    );
  }

  return (
    <>
      <DropdownMenu open={open} onOpenChange={setOpen} modal={false}>
        <DropdownMenuTrigger render={<RailUtilityTrigger {...triggerProps} hasPopup="menu" />}>
          {avatar}
        </DropdownMenuTrigger>
        <DropdownMenuContent
          side={rtl ? "left" : "right"}
          align="end"
          sideOffset={8}
          collisionPadding={8}
          className="w-52"
        >
          {identity}
          {shortcuts.length > 0 && (
            <>
              <DropdownMenuSeparator />
              {shortcuts.map(({ path, label, icon }) => (
                <DropdownMenuItem
                  key={path}
                  value={path}
                  render={<NavLink to={path} onClick={dismissNavigation} />}
                >
                  <Icon name={icon} size={15} className="text-muted-foreground" />
                  <span>{label}</span>
                </DropdownMenuItem>
              ))}
              {hasDesktopDiagnostics && (
                <DropdownMenuItem
                  value="desktop-diagnostics"
                  onClick={() => {
                    setOpen(false);
                    dismissNavigation();
                    requestOpenDesktopDiagnostics();
                  }}
                >
                  <Icon name="activity" size={15} className="text-muted-foreground" />
                  <span>桌面诊断与信息</span>
                </DropdownMenuItem>
              )}
            </>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            value="logout"
            disabled={logout.isLoggingOut}
            onClick={handleLogout}
            className="text-status-danger focus:bg-status-danger-soft focus:text-status-danger data-highlighted:bg-status-danger-soft data-highlighted:text-status-danger"
          >
            <Icon name="logout" size={15} />
            <span>退出登录</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <LogoutOfflineDialog logout={logout} />
    </>
  );
}
