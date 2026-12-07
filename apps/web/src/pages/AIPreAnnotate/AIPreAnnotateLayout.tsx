import { Outlet, useLocation } from "react-router-dom";
import { Page, PageHeader } from "@/components/layout/Page";
import { NAV } from "@/components/shell/navigation";
import { Badge } from "@/components/ui/Badge";
import { listStyles } from "@/components/ui/listStyles";

const VIEWS: Array<{
  path: string;
  label: string;
  description: string;
}> = [
  {
    path: "/ai-pre",
    label: "执行预标注",
    description: "选择项目与批次，配置模型或编排，批量生成待审候选。",
  },
  {
    path: "/ai-pre/pipelines",
    label: "编排库",
    description: "创建可复用的预标流程，供项目套用并运行。",
  },
  {
    path: "/ai-pre/jobs",
    label: "图像任务历史",
    description: "查看图片预标和视频追踪的运行进度、结果与失败记录。",
  },
];

export default function AIPreAnnotateLayout() {
  const { pathname, search } = useLocation();
  const cleanPath = pathname.replace(/\/+$/, "");
  const active = VIEWS.find((view) => view.path === cleanPath) ?? VIEWS[0];
  const params = new URLSearchParams(search);
  const viewLabel =
    active.path === "/ai-pre/jobs" && params.get("tab") === "video" ? "视频追踪历史" : active.label;
  const listView =
    active.path === "/ai-pre/jobs" || (active.path === "/ai-pre" && !params.get("project"));

  return (
    <Page layout="fill">
      <PageHeader
        title={NAV.aiPre.label}
        meta={<Badge variant="outline">{viewLabel}</Badge>}
        description={active.description}
      />
      <div className={listView ? listStyles.pane : "min-w-0 shrink-0"}>
        <Outlet />
      </div>
    </Page>
  );
}
