import { Outlet, useLocation } from "react-router-dom";
import { Page, PageHeader } from "@/components/layout/Page";
import { NAV } from "@/components/shell/navigation";
import { Badge } from "@/components/ui/Badge";
import type { InfoHintItem } from "@/components/ui/InfoHint";
import { listStyles } from "@/components/ui/listStyles";

const VIEWS: Array<{
  path: string;
  label: string;
  hints?: readonly InfoHintItem[];
}> = [
  {
    path: "/ai-pre",
    label: "执行预标注",
    hints: [
      {
        kind: "help",
        label: "查看执行预标注说明",
        content: "选择已接入推理服务的项目与批次，配置模型或编排后批量生成待审候选。",
      },
    ],
  },
  {
    path: "/ai-pre/pipelines",
    label: "编排库",
    hints: [
      {
        kind: "help",
        label: "查看编排库说明",
        content: "创建可复用的多阶段预标流程，保存后可在项目中套用并运行。",
      },
    ],
  },
  {
    path: "/ai-pre/jobs",
    label: "图像任务历史",
  },
];

export default function AIPreAnnotateLayout() {
  const { pathname, search } = useLocation();
  const cleanPath = pathname.replace(/\/+$/, "");
  const active = VIEWS.find((view) => view.path === cleanPath) ?? VIEWS[0];
  const params = new URLSearchParams(search);
  const viewLabel =
    active.path === "/ai-pre/jobs" && params.get("tab") === "video" ? "视频追踪历史" : active.label;
  const hasSelectedProject = Boolean(params.get("project") ?? params.get("project_id"));
  const listView =
    active.path === "/ai-pre/jobs" || (active.path === "/ai-pre" && !hasSelectedProject);

  const header = (
    <PageHeader
      title={NAV.aiPre.label}
      meta={<Badge variant="outline">{viewLabel}</Badge>}
      hints={active.hints}
    />
  );

  if (listView) {
    return (
      <Page layout="fill">
        {header}
        <div className={listStyles.pane}>
          <Outlet />
        </div>
      </Page>
    );
  }

  return (
    <Page layout="flow">
      {header}
      <div className="min-w-0 shrink-0">
        <Outlet />
      </div>
    </Page>
  );
}
