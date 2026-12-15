import { Navigate, useLocation, useParams } from "react-router-dom";
import {
  normalizeProjectSettingsSection,
  projectSettingsSectionUrl,
} from "./projectSettingsNavigation";

export function ProjectSettingsRoute() {
  const { id = "" } = useParams<{ id: string }>();
  const location = useLocation();
  const requested = new URLSearchParams(location.search).get("section");
  const section = normalizeProjectSettingsSection(requested) ?? "general";
  return <Navigate replace to={projectSettingsSectionUrl(id, section, location)} />;
}
