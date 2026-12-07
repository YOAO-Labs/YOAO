import { Link } from "react-router-dom";
import { Page, PageHeader } from "@/components/layout/Page";
import { buttonVariants } from "@/components/shadcn/ui/button";
import { NAV } from "@/components/shell/navigation";
import { Button } from "@/components/ui/Button";
import { StatCard, StatStrip } from "@/components/ui/StatCard";
import { useProjectStats } from "@/hooks/useProjects";

export function ProjectOverview() {
  const { data, isError, refetch } = useProjectStats();

  return (
    <Page width="full">
      <PageHeader
        title={NAV.overview.label}
        description="查看你有权访问的项目进度与标注统计。"
        actions={
          <Link to={NAV.projects.path} className={buttonVariants()}>
            查看项目
          </Link>
        }
      />
      {data ? (
        <StatStrip className="max-lg:[&>*:nth-child(odd)]:ps-0">
          <StatCard icon="layers" label="任务总量" value={data.total_data} animateValue />
          <StatCard icon="check" label="已完成" value={data.completed} animateValue />
          <StatCard icon="clipboardCheck" label="待审核" value={data.pending_review} animateValue />
          <StatCard icon="sparkles" label="AI 接管率" value={`${data.ai_rate}%`} animateValue />
        </StatStrip>
      ) : isError ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 border-y border-border py-3">
          <p className="text-sm text-muted-foreground">项目统计暂时无法加载。</p>
          <Button size="xs" variant="ghost" onClick={() => void refetch()}>
            重新加载
          </Button>
        </div>
      ) : (
        <p role="status" className="text-sm text-muted-foreground">
          正在加载项目统计…
        </p>
      )}
    </Page>
  );
}
