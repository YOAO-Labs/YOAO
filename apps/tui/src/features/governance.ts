import { audit, archives, monthly } from "./audit.ts";
import { reports } from "./bug-reports.ts";
import { deployers, remoteNodes } from "./deployments.ts";
import type { Identity } from "../runtime/session.ts";
import type { Route } from "./desk.ts";
import { formats, trainers } from "./extensions.ts";
import {
  governancePage,
  permits,
  sections,
  type Scope,
  type Section,
} from "./governance-access.ts";
import { performance, services } from "./health.ts";
import { analytics } from "./insights-analytics.ts";
import { people } from "./insights.ts";
import { organization } from "./organization.ts";
import { pluginInstances, plugins } from "./plugins.ts";
import { apiKeys, notificationSettings, profile, systemSettings } from "./settings.ts";

const directory: [string, Scope, string, string, string, () => Route][] = [
  ["plugins", "all", "插件", "插件市场", "目录、能力与来源", plugins],
  ["formats", "all", "插件", "格式能力", "内置格式与适配器", formats],
  ["instances", "manager", "插件", "插件实例", "安装状态与可用范围", pluginInstances],
  ["trainers", "root", "插件", "训练器插件", "版本、能力与试用记录", trainers],
  ["deployers", "root", "运维", "插件部署器", "部署节点、作业与更新", deployers],
  ["nodes", "root", "运维", "远端节点", "连接、算力与数据通道", remoteNodes],
  ["health", "root", "运维", "服务健康", "服务状态与依赖", services],
  ["performance", "manager", "运维", "平台性能", "资源、负载与观测时间", performance],
  ["organization", "teamManager", "组织", "用户与权限", "成员、角色、用户组与邀请", organization],
  ["people", "teamManager", "组织", "标注员绩效", "产出、耗时和质量", people],
  ["analytics", "teamRoot", "组织", "离线分析", "分析面板与数据范围", analytics],
  ["audit", "teamRoot", "审计", "审计日志", "业务事件与 HTTP 元数据", audit],
  ["monthly", "teamRoot", "审计", "月度摘要", "按 UTC 自然月核对趋势与排名", monthly],
  ["archives", "teamRoot", "审计", "审计归档", "已发布月份及事件", archives],
  ["reports", "manager", "反馈", "反馈管理", "按状态和严重程度查找问题", () => reports(false)],
  ["myReports", "all", "反馈", "我的反馈", "本人提交的问题与回复", () => reports(true)],
  ["profile", "all", "设置", "个人资料", "当前账号与偏好", profile],
  ["apiKeys", "all", "设置", "API Key", "授权范围与有效期，不显示密钥", apiKeys],
  ["subscriptions", "all", "设置", "通知设置", "接收方式与订阅", notificationSettings],
  ["settings", "root", "设置", "系统设置", "生效配置与运行基线", systemSettings],
];

export function governanceEntries(actor: Identity) {
  return directory.filter(([, scope]) => permits(actor, scope));
}

export function governance(group = ""): Route {
  return governancePage("平台治理", "all", async (_, __, actor) => {
    const groups = new Set<string>();
    const entries: Section[] = [];
    for (const [, , kind, name, summary, open] of governanceEntries(actor)) {
      groups.add(kind);
      if (!group || kind === group) entries.push([kind, name, summary, open()]);
    }
    return {
      ...sections(`${group || "全部栏目"} · 只读 · f 按范围查找`, entries),
      choices: ["", ...groups].map((kind) => ({
        label: kind || "全部栏目",
        link: governance(kind),
      })),
    };
  });
}
