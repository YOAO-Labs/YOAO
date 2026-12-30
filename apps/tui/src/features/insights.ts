import type { AdminPeopleList, AdminPersonItem, ProjectPage } from "@yoao/api-types";
import {
  check,
  collection,
  count,
  facts,
  limit,
  query,
  uuid,
  type Choice,
  type Route,
  type Row,
} from "./desk.ts";
import { governancePage } from "./governance-access.ts";
import { person } from "./insights-detail.ts";
import {
  change,
  label,
  pagination,
  periods,
  roleLabel,
  scoped,
  score,
  term,
  type Period,
  type Project,
} from "./insights-fields.ts";
import { percent } from "./personal.ts";

const roles = { "": "全部角色", annotator: "标注员", reviewer: "审核员" };
const sorts = { throughput: "产能", quality: "质量", activity: "活跃", weekly_compare: "周环比" };
type Filters = {
  role: keyof typeof roles;
  sort: keyof typeof sorts;
  period: Period;
  q: string;
  project?: Project;
};
const defaults: Filters = { role: "", sort: "throughput", period: "7d", q: "" };

export function people(): Route {
  return landing("");
}

function landing(search: string): Route {
  const route = governancePage("标注员绩效", "teamManager", (read, cursor, actor) => {
    const page =
      actor.role === "project_admin"
        ? projects(defaults, search)
        : members({ ...defaults, q: search });
    return page.load(read, cursor, actor);
  });
  route.search = {
    label: "搜索姓名或邮箱（选项目时搜索项目）",
    value: search,
    apply: (value) => landing(term(value)),
  };
  return route;
}

function projects(filters: Filters, search = ""): Route {
  const route = governancePage("选择绩效项目", "teamManager", async (read, cursor, actor) => {
    const page = (await read(
      `/projects/query${query({ search, limit, cursor, include_total: cursor === null })}`,
    )) as ProjectPage;
    const paging = pagination(page, cursor);
    const root = actor.role === "super_admin";
    const items = page.items.map((p): Row => {
      const id = uuid(p?.id),
        owner = uuid(p.owner_id),
        name = label(p.name),
        number = label(p.display_id);
      const allowed = root || owner === actor.id;
      const status = allowed ? "查看绩效" : "非本人负责";
      return {
        id,
        values: { name, number, status },
        facts: facts("项目范围", { 名称: name, 编号: number, "项目 ID": id, 绩效权限: status }),
        link: allowed ? members({ ...filters, project: { id, owner, name } }) : undefined,
      };
    });
    return collection(
      [
        ["name", "项目"],
        ["number", "编号"],
        ["status", "绩效权限"],
      ],
      items,
      {
        ...paging,
        summary: `${root ? "选择项目" : "仅可查看自己负责的项目"} · / 搜索项目${search ? ` · ${search}` : ""}`,
        choices: root
          ? [{ label: "全部项目", link: members({ ...filters, project: undefined }) }]
          : undefined,
        empty: search ? "没有匹配的项目，按 / 清空搜索" : "暂无可见项目",
      },
    );
  });
  route.search = {
    label: "搜索项目名称或编号",
    value: search,
    apply: (value) => projects(filters, term(value)),
  };
  return route;
}

function options(filters: Filters, root: boolean) {
  const choices: Choice[] = [
    { label: "选择项目", hint: filters.project?.name ?? "全部项目", link: projects(filters) },
  ];
  if (root && filters.project)
    choices.push({ label: "全部项目", link: members({ ...filters, project: undefined }) });
  for (const role of Object.keys(roles) as Filters["role"][])
    choices.push({ label: roles[role], hint: "项目角色", link: members({ ...filters, role }) });
  for (const period of Object.keys(periods) as Period[])
    choices.push({
      label: periods[period],
      hint: "统计时间 · UTC",
      link: members({ ...filters, period }),
    });
  for (const sort of Object.keys(sorts) as Filters["sort"][])
    choices.push({ label: `${sorts[sort]}降序`, link: members({ ...filters, sort }) });
  return choices;
}

function card(item: AdminPersonItem, filters: Filters): Row {
  const id = uuid(item.user_id),
    name = label(item.name),
    role = roleLabel(item.role);
  const status =
    item.status === "online" ? "在线" : item.status === "offline" ? "离线" : label(item.status);
  const output = count(item.main_metric),
    metric = label(item.main_metric_label);
  const throughput = score(item.throughput_score),
    quality = score(item.quality_score),
    activity = score(item.activity_score);
  const overall = Math.round((throughput + quality + activity) / 3);
  const trend = change(item.weekly_compare_pct);
  const rejected = item.rejected_rate == null ? "—" : percent(item.rejected_rate);
  check(Array.isArray(item.sparkline_7d) && item.sparkline_7d.length === 7);
  check(item.alerts === undefined || Array.isArray(item.alerts));
  const alerts =
    item.alerts
      ?.map((alert) => {
        if (alert === "high_rejected") return `退回率 ${rejected} > 15%`;
        if (alert === "drop_30") return "周环比降幅 > 30%";
        return label(alert);
      })
      .join(" · ") || "—";
  return {
    id,
    values: {
      name,
      metric,
      output,
      trend,
      overall,
      alerts,
      throughput,
      quality,
      activity,
      role,
      status,
    },
    facts: [
      ...facts("账号", {
        姓名: name,
        邮箱: label(item.email),
        平台角色: role,
        状态: status,
        项目数: count(item.project_count),
        "账号 ID": id,
      }),
      ...facts("绩效", {
        项目范围: filters.project?.name ?? "全部项目",
        统计时间: `${periods[filters.period]} · UTC`,
        指标: metric,
        数量: output,
        标注周环比: trend,
        "退回率（累计）": rejected,
        预警: alerts,
      }),
      ...facts("团队分位", {
        三项均分: overall,
        产能: throughput,
        质量: quality,
        "活跃（近 7 天）": activity,
      }),
      ...facts("近 7 天有效标注", {
        "每日数量（从早到晚）": item.sparkline_7d.map(count).join(" · "),
      }),
    ],
    link: person(id, filters.period, filters.project),
  };
}

function members(filters: Filters): Route {
  const { role, project, period, sort, q } = filters;
  const route = scoped("标注员绩效", project, async (read, cursor, actor) => {
    const data = (await read(
      `/dashboard/admin/people${query({ role, project: project?.id, period, sort, q })}`,
    )) as AdminPeopleList;
    check(
      data?.period === period &&
        Array.isArray(data.items) &&
        count(data.total) === data.items.length,
      "绩效时段或成员总数与结果不符，请刷新后重试",
    );
    let start = cursor === null ? 0 : -1;
    const seen = new Set<string>();
    for (const item of data.items) {
      const id = uuid(item?.user_id);
      check(!seen.has(id), "成员绩效重复，请刷新后重试");
      seen.add(id);
      if (id === cursor) start = seen.size;
    }
    check(start >= 0 && (!cursor || start < data.total), "成员列表已变化，按 0 从首页重新查询");
    const items: Row[] = [];
    const end = Math.min(start + limit, data.total);
    for (let i = start; i < end; i++) items.push(card(data.items[i], filters));
    return collection(
      [
        ["name", "成员"],
        ["metric", "指标"],
        ["output", "数量"],
        ["trend", "周环比"],
        ["overall", "均分"],
        ["alerts", "预警"],
        ["throughput", "产能分"],
        ["quality", "质量分"],
        ["activity", "活跃分"],
        ["role", "平台角色"],
        ["status", "状态"],
      ],
      items,
      {
        total: data.total,
        nextCursor: end < data.total ? data.items[end - 1].user_id : null,
        choices: options(filters, actor.role === "super_admin"),
        summary: `${project?.name ?? "全部项目"} · ${periods[period]} UTC · ${roles[role]} · ${sorts[sort]}降序${q ? ` · ${q}` : ""}`,
        empty: "暂无匹配成员，按 / 修改搜索或 f 调整筛选",
      },
    );
  });
  route.search = {
    label: "搜索成员姓名或邮箱",
    value: q,
    apply: (value) => members({ ...filters, q: term(value) }),
  };
  return route;
}
