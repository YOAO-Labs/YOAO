import { Navigate, useParams, useSearchParams } from "react-router-dom";

import { Page } from "@/components/layout/Page";
import { ProjectPreannotateWorkspace } from "./components/ProjectPreannotateWorkspace";

export function ProjectPreannotatePage() {
  const { id, section } = useParams();
  const [searchParams] = useSearchParams();

  if (!id) {
    return <Navigate to="/ai-pre" replace />;
  }

  return (
    <Page layout="flow">
      <ProjectPreannotateWorkspace
        projectId={id}
        section={section}
        initialCatalogModelId={searchParams.get("catalog_model")}
        standalone
      />
    </Page>
  );
}
