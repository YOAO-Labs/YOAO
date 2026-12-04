import { useParams, useSearchParams } from "react-router-dom";
import { Page } from "@/components/layout/Page";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/shadcn/ui/tabs";
import { ProjectModelsPanel } from "../Projects/ProjectModelsPanel";
import { ModelLineagePanel } from "./ModelLineagePage";
import { LineageOriginLink } from "./LineageOriginLink";

export function TrainingModelPage() {
  const { id = "", modelId = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const view = params.get("model_view") ?? "";
  const activeView = view === "records" || view === "notes" ? view : "details";
  return (
    <Page>
      <header className="mb-4">
        <h1 className="text-heading font-semibold">模型详情与操作</h1>
        <p className="mt-1 text-xs text-muted-foreground">
          查看评估结果、加载试用和发布，或核对模型来源、使用记录与人工备注。
        </p>
      </header>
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
          <LineageOriginLink projectId={id} returnTo={params.get("returnTo")} />
        </div>
        <TabsContent value="details">
          <ProjectModelsPanel projectId={id} classes={[]} mode="detail" initialModelId={modelId} />
        </TabsContent>
        <TabsContent value="records">
          <ModelLineagePanel projectId={id} modelId={modelId} view="records" />
        </TabsContent>
        <TabsContent value="notes">
          <ModelLineagePanel projectId={id} modelId={modelId} view="notes" />
        </TabsContent>
      </Tabs>
    </Page>
  );
}
