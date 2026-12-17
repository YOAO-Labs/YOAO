import { useParams, useSearchParams } from "react-router-dom";
import type { LineageNode } from "@/api/modelLineage";
import { Page } from "@/components/layout/Page";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/shadcn/ui/tabs";
import { ProjectModelsPanel } from "../Projects/ProjectModelsPanel";
import { ModelLineagePanel } from "./ModelLineagePage";
import { LineageOriginLink } from "./LineageOriginLink";

export function TrainingModelDetailBody({
  projectId,
  modelId,
  showOriginLink = true,
  buildLineageNodeHref,
}: {
  projectId: string;
  modelId: string;
  showOriginLink?: boolean;
  buildLineageNodeHref?: (node: LineageNode) => string;
}) {
  const [params, setParams] = useSearchParams();
  const view = params.get("model_view") ?? "";
  const activeView = view === "records" || view === "notes" ? view : "details";
  return (
    <Tabs
      value={activeView}
      onValueChange={(value) =>
        setParams((previous) => {
          const next = new URLSearchParams(previous);
          if (value === "details") next.delete("model_view");
          else next.set("model_view", value);
          return next;
        })
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <TabsList aria-label="模型详情分区" className="max-w-full">
          <TabsTrigger className="text-xs" value="details">
            评估与发布
          </TabsTrigger>
          <TabsTrigger className="text-xs" value="records">
            来源与使用
          </TabsTrigger>
          <TabsTrigger className="text-xs" value="notes">
            标记与备注
          </TabsTrigger>
        </TabsList>
        {showOriginLink && (
          <LineageOriginLink projectId={projectId} returnTo={params.get("returnTo")} />
        )}
      </div>
      <TabsContent value="details">
        <ProjectModelsPanel
          projectId={projectId}
          classes={[]}
          mode="detail"
          initialModelId={modelId}
        />
      </TabsContent>
      <TabsContent value="records">
        <ModelLineagePanel
          projectId={projectId}
          modelId={modelId}
          view="records"
          buildNodeHref={buildLineageNodeHref}
        />
      </TabsContent>
      <TabsContent value="notes">
        <ModelLineagePanel
          projectId={projectId}
          modelId={modelId}
          view="notes"
          buildNodeHref={buildLineageNodeHref}
        />
      </TabsContent>
    </Tabs>
  );
}

export function TrainingModelPage() {
  const { id = "", modelId = "" } = useParams();
  return (
    <Page>
      <header className="mb-4">
        <h1 className="text-heading font-semibold">模型详情与操作</h1>
      </header>
      <TrainingModelDetailBody projectId={id} modelId={modelId} />
    </Page>
  );
}
