import { useMemo, useState } from "react";
import { Navigate, useNavigate, useSearchParams } from "react-router-dom";

import { Input } from "@/components/shadcn/ui/input";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { InfoHint } from "@/components/ui/InfoHint";
import { listStyles } from "@/components/ui/listStyles";
import { useAIPreProjectSummary } from "@/hooks/useBulkPreannotateActions";
import { ProjectCardGrid } from "./components/ProjectCardGrid";

export default function AIPreAnnotatePage() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const selectedProjectId = params.get("project") ?? params.get("project_id");
  const summaryQ = useAIPreProjectSummary({ enabled: !selectedProjectId });
  const items = useMemo(() => summaryQ.data?.items ?? [], [summaryQ.data?.items]);

  const [search, setSearch] = useState("");

  const filteredItems = useMemo(() => {
    const query = search.trim().toLocaleLowerCase();
    return query
      ? items.filter((item) =>
          [item.project_name, item.project_display_id, item.ml_backend_name].some((value) =>
            value?.toLocaleLowerCase().includes(query),
          ),
        )
      : items;
  }, [items, search]);

  if (selectedProjectId) {
    const rawTab = params.get("tab");
    const subSection =
      rawTab === "pipeline" || rawTab === "jobs" || rawTab === "failures" ? rawTab : "run";
    const forwarded = new URLSearchParams();
    const batchVal = params.get("batch") ?? params.get("batch_id");
    if (batchVal) forwarded.set("batch_id", batchVal);
    const catalogVal = params.get("catalog_model");
    if (catalogVal) forwarded.set("catalog_model", catalogVal);
    const qs = forwarded.toString();
    return (
      <Navigate
        to={`/projects/${encodeURIComponent(selectedProjectId)}/preannotate/${subSection}${qs ? `?${qs}` : ""}`}
        replace
      />
    );
  }

  const topTab = params.get("tab");
  if (topTab === "pipeline" || topTab === "pipelines") {
    return <Navigate to="/ai-pre/pipelines" replace />;
  }
  if (topTab === "jobs") {
    return <Navigate to="/ai-pre/jobs" replace />;
  }
  if (topTab === "failures") {
    return <Navigate to="/ai-pre/failures" replace />;
  }

  return (
    <section className={`${listStyles.pane} gap-4`} aria-labelledby="ai-pre-projects-title">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1.5">
          <h2 id="ai-pre-projects-title" className="text-sm font-semibold">
            选择项目
          </h2>
          <InfoHint
            kind="caution"
            label="查看项目显示条件"
            content="仅展示已接入推理服务的项目；3D 点云项目与未启用推理服务的项目可直接从项目管理进入项目侧栏「AI 预标注」导入外部预测。"
          />
        </div>
        <div className="flex w-full min-w-0 items-center gap-2 sm:w-auto">
          <Input
            type="search"
            aria-label="搜索预标项目"
            placeholder="搜索项目、编号或推理服务"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className="h-(--sc-ctrl-h-sm) sm:w-64"
          />
          <Button
            size="sm"
            variant="ghost"
            aria-label="刷新项目列表"
            title="刷新项目列表"
            disabled={summaryQ.isFetching}
            onClick={() => void summaryQ.refetch()}
          >
            <Icon
              name="refresh"
              size={14}
              className={
                summaryQ.isFetching ? "animate-spin motion-reduce:animate-none" : undefined
              }
            />
          </Button>
        </div>
      </div>
      {summaryQ.isError && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 p-4">
          <div>
            <p className="text-sm font-medium text-status-danger">项目列表加载失败</p>
            <p className="mt-1 text-xs text-muted-foreground">
              请检查网络连接，或稍后重新加载项目列表。
            </p>
          </div>
          <Button size="sm" disabled={summaryQ.isFetching} onClick={() => void summaryQ.refetch()}>
            重新加载
          </Button>
        </div>
      )}
      {!summaryQ.isLoading && !summaryQ.isError && items.length > 0 && (
        <p className="text-xs tabular-nums text-muted-foreground" role="status">
          {search.trim()
            ? `匹配 ${filteredItems.length} / ${items.length} 个项目`
            : `共 ${items.length} 个项目`}
        </p>
      )}
      {items.length > 0 && filteredItems.length === 0 ? (
        <div className={listStyles.viewport}>
          <div className="space-y-2 px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
            <p className="text-sm font-medium">没有匹配的项目</p>
            <p className="text-xs text-muted-foreground">
              换一个项目名称、编号或推理服务名称试试。
            </p>
            <Button size="sm" onClick={() => setSearch("")}>
              清除搜索
            </Button>
          </div>
        </div>
      ) : (
        (!summaryQ.isError || items.length > 0) && (
          <ProjectCardGrid
            items={filteredItems}
            isLoading={summaryQ.isLoading}
            onSelect={(id) => navigate(`/projects/${encodeURIComponent(id)}/preannotate/run`)}
          />
        )
      )}
    </section>
  );
}
