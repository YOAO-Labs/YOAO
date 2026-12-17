import { Outlet, useLocation } from "react-router-dom";

import { Page, PageHeader } from "@/components/layout/Page";
import { NAV } from "@/components/shell/navigation";
import { Badge } from "@/components/ui/Badge";
import type { InfoHintItem } from "@/components/ui/InfoHint";
import { listStyles } from "@/components/ui/listStyles";

const VIEWS: Array<{
  path: string;
  label: string;
  layout: "fill" | "flow";
  hints?: readonly InfoHintItem[];
}> = [
  {
    path: "/ai-pre",
    label: "执行预标",
    layout: "fill",
    hints: [
      {
        kind: "help",
        label: "查看执行预标说明",
        content: "选择项目进入该项目的 AI 预标注独立工作区，按批次或单题批量生成待审候选。",
      },
    ],
  },
  {
    path: "/ai-pre/pipelines",
    label: "流水线编排",
    layout: "flow",
    hints: [
      {
        kind: "help",
        label: "查看流水线编排说明",
        content:
          "在编排库浏览、预览与套用已保存的多阶段预标模板；点击「新建编排」或「编辑」进入独立编排工作台。",
      },
    ],
  },
  {
    path: "/ai-pre/jobs",
    label: "队列与历史",
    layout: "fill",
    hints: [
      {
        kind: "help",
        label: "查看队列与历史说明",
        content: "跨项目巡检批量预标、单题重试、外部导入、工作台视频追踪作业以及已预标就绪批次。",
      },
    ],
  },
  {
    path: "/ai-pre/failures",
    label: "失败与导入",
    layout: "flow",
    hints: [
      {
        kind: "help",
        label: "查看失败与导入说明",
        content:
          "跨项目排查预标失败记录并批量重试或忽略，或选择目标项目离线导入 2D/3D 外部预测文件。",
      },
    ],
  },
];

export default function AIPreAnnotateLayout() {
  const { pathname } = useLocation();
  const cleanPath = pathname.replace(/\/+$/, "");
  const active =
    VIEWS.find(
      (view) =>
        view.path === cleanPath ||
        (view.path !== "/ai-pre" && cleanPath.startsWith(`${view.path}/`)),
    ) ?? VIEWS[0];

  const header = (
    <PageHeader
      title={NAV.aiPre.label}
      meta={<Badge variant="outline">{active.label}</Badge>}
      hints={active.hints}
    />
  );

  if (active.layout === "flow") {
    return (
      <Page layout="flow">
        {header}
        <div className="min-w-0 shrink-0">
          <Outlet />
        </div>
      </Page>
    );
  }

  return (
    <Page layout="fill">
      {header}
      <div className={listStyles.pane}>
        <Outlet />
      </div>
    </Page>
  );
}
