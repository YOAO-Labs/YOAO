import { NavLink, matchPath, useLocation } from "react-router-dom";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/shadcn/ui/dropdown-menu";
import { Icon } from "@/components/ui/Icon";
import { UserAvatar } from "@/components/ui/UserAvatar";
import { ROLE_LABELS } from "@/constants/roles";
import { usePermissions } from "@/hooks/usePermissions";
import { useAuthStore } from "@/stores/authStore";
import { RailDrawerPage, RailUtilityTrigger, useRailUtility } from "./RailUtilities";
import { ACCOUNT_DESTINATIONS } from "./navigation";

const roleLabels: Readonly<Partial<Record<string, string>>> = ROLE_LABELS;
const DRAWER_ITEM =
  "flex min-h-11 w-full items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring";

export function AccountMenu() {
  const location = useLocation();
  const user = useAuthStore((s) => s.user);
  const { role, canAccessPage } = usePermissions();
  const { mode, open, setOpen, dismissNavigation } = useRailUtility("account");

  if (!user) return null;

  const destinations = ACCOUNT_DESTINATIONS.filter(
    ({ page }) => canAccessPage(page) && (page !== "bugs" || role === "super_admin"),
  );
  const onAccountRoute = destinations.some(({ path }) =>
    matchPath({ path, end: false }, location.pathname),
  );
  const inDrawer = mode === "drawer";
  const triggerProps = {
    utility: "account" as const,
    label: `账户菜单，${user.name}`,
    shortLabel: "账户",
    open,
    active: onAccountRoute,
  };
  const avatar = <UserAvatar user={user} size="sm" />;
  const identity = (
    <div className="min-w-0 px-2 py-2">
      <p className="break-words text-sm font-medium">{user.name}</p>
      <p className="text-xs text-muted-foreground">{roleLabels[user.role] ?? user.role}</p>
    </div>
  );

  if (inDrawer) {
    return (
      <>
        <RailUtilityTrigger {...triggerProps} onClick={() => setOpen(!open)}>
          {avatar}
        </RailUtilityTrigger>
        {open && (
          <RailDrawerPage>
            {identity}
            <nav aria-label="管理与设置">
              {destinations.map(({ path, label, icon }) => (
                <NavLink
                  key={path}
                  to={path}
                  onClick={dismissNavigation}
                  className={`${DRAWER_ITEM} aria-[current=page]:bg-selected`}
                >
                  <Icon name={icon} size={16} />
                  {label}
                </NavLink>
              ))}
            </nav>
          </RailDrawerPage>
        )}
      </>
    );
  }

  return (
    <DropdownMenu open={open} onOpenChange={setOpen} modal={false}>
      <DropdownMenuTrigger render={<RailUtilityTrigger {...triggerProps} hasPopup="menu" />}>
        {avatar}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side="right"
        align="end"
        sideOffset={8}
        collisionPadding={8}
        className="w-48"
      >
        {identity}
        <DropdownMenuSeparator />
        {destinations.map(({ path, label, icon }) => (
          <DropdownMenuItem
            key={path}
            value={path}
            className="aria-[current=page]:bg-selected"
            render={<NavLink to={path} onClick={dismissNavigation} />}
          >
            <Icon name={icon} size={16} />
            {label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
