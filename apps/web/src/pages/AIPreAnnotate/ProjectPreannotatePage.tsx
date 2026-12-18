import { Navigate, useNavigate, useParams, useSearchParams } from "react-router-dom";

import { Page } from "@/components/layout/Page";
import { ProjectPreannotateWorkspace } from "./components/ProjectPreannotateWorkspace";

export interface ProjectPreannotatePageProps {
  forcedSection?: "run" | "pipeline" | "jobs" | "failures";
  initialPipelineModalMode?: "create" | "edit";
}

export function ProjectPreannotatePage({
  forcedSection,
  initialPipelineModalMode,
}: ProjectPreannotatePageProps = {}) {
  const { id, section, pipelineId } = useParams();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();

  if (!id) {
    return <Navigate to="/ai-pre" replace />;
  }

  return (
    <Page layout="flow">
      <ProjectPreannotateWorkspace
        projectId={id}
        section={forcedSection ?? section}
        initialCatalogModelId={searchParams.get("catalog_model")}
        initialBackendId={searchParams.get("backend")}
        initialPipelineModalMode={initialPipelineModalMode}
        initialPipelineModalId={pipelineId}
        initialPipelineFromId={searchParams.get("from")}
        initialPipelineFromDefault={searchParams.get("from_project_default") === "1"}
        onExitPipelineModalRoute={
          initialPipelineModalMode
            ? () =>
                navigate(`/projects/${encodeURIComponent(id)}/preannotate/pipeline`, {
                  replace: true,
                })
            : undefined
        }
        standalone
      />
    </Page>
  );
}
