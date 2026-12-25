import { useMemo } from "react";
import { useAuthStore } from "@/stores/authStore";
import {
  getAllowedPagesForEdition,
  PERSONAL_DISABLED_PAGES,
  PERSONAL_DISABLED_PERMISSIONS,
  ROLE_PERMISSIONS,
  type Permission,
} from "@/constants/permissions";
import type { PlatformRole, PageKey } from "@/types";

export function usePermissions() {
  const user = useAuthStore((s) => s.user);
  const role = (user?.role ?? "viewer") as PlatformRole;
  const edition = user?.edition ?? "team";
  const isPersonal = edition === "personal";

  const allowedPages = useMemo(() => getAllowedPagesForEdition(role, edition), [role, edition]);

  const canAccessPage = (page: PageKey): boolean => {
    if (isPersonal && PERSONAL_DISABLED_PAGES.has(page)) return false;
    return allowedPages.includes(page);
  };

  const hasPermission = (perm: Permission): boolean => {
    if (isPersonal && PERSONAL_DISABLED_PERMISSIONS.has(perm)) return false;
    if (role === "super_admin") return true;
    return ROLE_PERMISSIONS[role]?.includes(perm) ?? false;
  };

  const hasAnyPermission = (...perms: Permission[]): boolean =>
    perms.some((perm) => hasPermission(perm));

  return {
    role,
    edition,
    isPersonal,
    isEmployee: role === "employee",
    isManager: role === "super_admin" || role === "project_admin",
    canAccessPage,
    hasPermission,
    hasAnyPermission,
    allowedPages,
  };
}
