import { Outlet, useLocation } from "react-router-dom";
import { Page, PageHeader } from "@/components/layout/Page";
import { PageNavTabs } from "@/components/layout/PageTabs";
import { NAV } from "@/components/shell/navigation";
import { listStyles } from "@/components/ui/listStyles";
import { type IconName } from "@/components/ui/Icon";

const VIEWS: Array<{
  path: string;
  label: string;
  title: string;
  description: string;
  icon: IconName;
}> = [
  {
    path: "/ai-pre",
    label: "执行预标",
    title: "AI 预标",
    icon: "wandSparkles",
    description: "选择项目与批次，配置模型或编排，批量生成待审候选。",
  },
  {
    path: "/ai-pre/pipelines",
    label: "编排库",
    title: "编排库",
    icon: "layers",
    description: "创建可复用的预标流程，供项目套用并运行。",
  },
  {
    path: "/ai-pre/jobs",
    label: "完整历史",
    title: "AI 任务历史",
    icon: "history",
    description: "查看图片预标和视频追踪的运行进度、结果与失败记录。",
  },
];

export default function AIPreAnnotateLayout() {
  const { pathname, search } = useLocation();
  const active = VIEWS.find((view) => view.path === pathname.replace(/\/+$/, "")) ?? VIEWS[0];
  const listView =
    active.path === "/ai-pre/jobs" ||
    (active.path === "/ai-pre" && !new URLSearchParams(search).get("project"));
  return (
    <Page layout={listView ? "fill" : "flow"}>
      <PageHeader
        title={NAV.aiPre.label}
        description="选择项目与批次，配置模型或编排，批量生成待审候选。"
      />
      <PageNavTabs
        label="AI 预标视图"
        items={VIEWS.map((view) => ({
          to: view.path,
          label: view.label,
          icon: view.icon,
          active: active.path === view.path,
        }))}
      />
      <div className={listView ? listStyles.pane : "min-w-0"}>
        <Outlet />
      </div>
    </Page>
  );
}
