import type { RefObject } from "react";
import { Navigate, useLocation, useParams, useSearchParams } from "react-router-dom";
import { trainingRecordPath } from "../Training/TrainingListControls";
import { ProjectLearningExperimentsPage } from "./ProjectLearningExperimentsPage";

export type ProjectLearningOutletContext = {
  createButtonRef: RefObject<HTMLButtonElement | null>;
};

export function ProjectLearningPage() {
  const { id = "" } = useParams();
  const [params] = useSearchParams();
  const location = useLocation();

  if (params.get("new") === "1") {
    const next = new URLSearchParams();
    const framework = params.get("framework");
    if (framework === "ultralytics" || framework === "libreyolo") next.set("framework", framework);
    if (params.get("run")) next.set("return_run", params.get("run")!);
    return <Navigate replace to={`/projects/${id}/learning/new${next.size ? `?${next}` : ""}`} />;
  }

  if (location.pathname.endsWith("/new")) {
    return <ProjectLearningExperimentsPage />;
  }

  const activeTab = params.get("tab");
  if (activeTab === "models" && params.get("model")) {
    return <Navigate replace to={trainingRecordPath(id, "models", params.get("model")!, params)} />;
  }
  if (activeTab === "data" && params.get("dataset")) {
    return <Navigate replace to={trainingRecordPath(id, "data", params.get("dataset")!, params)} />;
  }
  const selectedRun = params.get("run") ?? params.get("return_run");
  if (selectedRun && (!activeTab || activeTab === "training")) {
    return <Navigate replace to={trainingRecordPath(id, "experiments", selectedRun, params)} />;
  }

  const next = new URLSearchParams(params);
  next.delete("tab");
  const segment =
    activeTab === "data" || activeTab === "models" || activeTab === "automation"
      ? activeTab
      : "experiments";
  return (
    <Navigate replace to={`/projects/${id}/learning/${segment}${next.size ? `?${next}` : ""}`} />
  );
}
