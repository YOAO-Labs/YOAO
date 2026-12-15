import { Navigate, useLocation, useParams } from "react-router-dom";
import type { DataManagerSection } from "./data-manager/dataManagerUrlState";

export function ProjectDataManagerRoute() {
  const { id = "" } = useParams<{ id: string }>();
  const location = useLocation();
  const params = new URLSearchParams(location.search);
  const rawSection = params.get("section");
  const section: DataManagerSection =
    rawSection === "overview" || rawSection === "members" || rawSection === "data"
      ? rawSection
      : "data";
  params.delete("section");
  const query = params.toString();
  return (
    <Navigate
      replace
      to={`/projects/${id}/data-manager/${section}${query ? `?${query}` : ""}${location.hash}`}
    />
  );
}
