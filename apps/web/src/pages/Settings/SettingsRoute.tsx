import { Navigate, useLocation } from "react-router-dom";
import { getSettingsNavigation, settingsSectionPath } from "@/components/shell/navigation";
import { usePermissions } from "@/hooks/usePermissions";

export function SettingsRoute() {
  const { role } = usePermissions();
  const { search, hash } = useLocation();
  const { selected } = getSettingsNavigation(role, search);
  return <Navigate replace to={settingsSectionPath(selected.key, search, hash)} />;
}
