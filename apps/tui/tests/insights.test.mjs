import assert from "node:assert/strict";
import { test } from "node:test";
import { readDesk } from "../src/features/collaboration.ts";
import { analytics } from "../src/features/insights-analytics.ts";
import { people } from "../src/features/insights.ts";
import { HttpFailure } from "../src/runtime/session.ts";

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const root = { id: id(1), role: "super_admin", edition: "team", name: "超级管理员" };
const manager = { ...root, id: id(2), role: "project_admin" };
const employee = { ...root, role: "employee" };
const personal = { ...root, edition: "personal" };
const project = { id: id(3), name: "路口", owner_id: manager.id, display_id: "P-1" };
const other = { ...project, id: id(4), name: "广场", owner_id: root.id };
const member = {
  user_id: id(5),
  name: "小林",
  email: "lin@example.test",
  role: "employee",
  status: "online",
  project_count: 1,
  main_metric: 123,
  main_metric_label: "本周完成数",
  weekly_compare_pct: -40,
  throughput_score: 88,
  quality_score: 60,
  activity_score: 75,
  sparkline_7d: [1, 0, 8, 7, 2, 4, 5],
  rejected_rate: 20.2,
  alerts: ["high_rejected", "drop_30"],
  avatar_ref: "/private/SHOULD_NOT_SHOW",
};
const detail = {
  ...member,
  throughput: 123,
  quality_score: 84,
  first_pass_yield: 0.833,
  active_minutes: null,
  composite_score: 92,
  trend_throughput: [0, 4, 8, 7],
  trend_quality: [100, 95, 80, 84],
  project_distribution: [{ project_id: project.id, project_name: project.name, count: 123 }],
  duration_histogram: [
    { upper_ms: 500, count: 0 },
    { upper_ms: 1000, count: 2 },
  ],
  p50_duration_ms: 812,
  p95_duration_ms: null,
  timeline: [
    {
      at: "2026-12-11T14:08:22+08:00",
      action: "task.reject",
      task_id: id(6),
      task_display_id: "T-6",
      detail: "SHOULD_NOT_SHOW",
    },
  ],
  class_distribution: [{ class_name: "车 & 树+2", count: 98, pct: 79.7 }],
  reject_reason_breakdown: [{ reason_type: "wrong_geometry", count: 2, pct: 100 }],
};
const task = {
  id: id(6),
  display_id: "T-6",
  project_id: project.id,
  assignee_id: member.user_id,
  status: "review",
  reject_reason_type: "wrong_geometry",
  file_url: "SHOULD_NOT_SHOW",
};
const access = {
  project_id: project.id,
  user_id: manager.id,
  is_manager: true,
  capabilities: ["project.read", "task.read", "review.write", "performance.read"],
};
const page = (items, next_cursor = null, total = items.length) => ({
  items,
  total,
  next_cursor,
  has_more: !!next_cursor,
});
const list = (items = [member], period = "7d") => ({ items, period, total: items.length });
const choice = (data, name) => data.choices.find((c) => c.label === name).link;
const row = (data, label) => data.items.find((item) => item.values.label === label);
const readOne = (result) => async (path, body) => {
  assert.equal(body, undefined);
  assert.doesNotMatch(path, /export|download|\/me\/|SHOULD_NOT_SHOW/);
  return result;
};
const rejectRead = async () => assert.fail("越权路径不得发起读取");
async function forbidden(route, actor) {
  await assert.rejects(route.load(rejectRead, null, actor), { status: 403 });
}
async function scopedList() {
  const picker = await people().load(readOne(page([project])), null, manager);
  return picker.items[0].link;
}
async function scopedPerson() {
  return (await (await scopedList()).load(readOne(list()), null, manager)).items[0].link;
}

test("团队版治理页、派生范围和明细按当前身份重新鉴权，保留平台拒绝", async () => {
  for (const actor of [
    personal,
    employee,
    { ...root, role: "viewer" },
    { ...root, edition: undefined },
  ]) {
    await forbidden(people(), actor);
    await forbidden(analytics(), actor);
  }
  await forbidden(analytics(), manager);
  const global = await people().load(readOne(list()), null, root);
  await forbidden(choice(global, "审核员"), manager);
  await forbidden(global.items[0].link, manager);
  await forbidden(choice(global, "选择项目").search.apply("道路"), employee);
  const scoped = await scopedList();
  await forbidden(scoped.search.apply("小林"), { ...manager, id: id(77) });
  await forbidden(await scopedPerson(), employee);
  const denied = async () => {
    throw new HttpFailure(403, "无权限");
  };
  await assert.rejects(scoped.load(denied, null, manager), { status: 403 });
  await assert.rejects((await scopedPerson()).load(denied, null, manager), { status: 403 });
});

test("全局绩效按服务端排序、姓名邮箱和角色筛选；本地分页只持有当前页并可定位返回", async () => {
  const items = Array.from({ length: 22 }, (_, i) => ({ ...member, user_id: id(100 + i) }));
  const read = async (path, body) => {
    assert.equal(body, undefined);
    assert.equal(path, "/dashboard/admin/people?period=7d&sort=throughput");
    return list(items);
  };
  const first = await readDesk(read, root, people());
  assert.equal(first.total, 22);
  assert.equal(first.items.length, 20);
  assert.equal(first.items[0].values.overall, 74);
  assert.equal(first.items[0].values.trend, "-40%");
  assert.match(first.items[0].values.alerts, /20.2%.*降幅/);
  assert.match(JSON.stringify(first.items[0].facts), /1 · 0 · 8 · 7 · 2 · 4 · 5/);
  assert.doesNotMatch(JSON.stringify(first), /SHOULD_NOT_SHOW|000000000121/);
  const second = await readDesk(read, root, first.route, undefined, {
    previous: first,
    direction: "next",
  });
  assert.deepEqual(
    second.items.map((r) => r.id),
    [id(120), id(121)],
  );
  assert.equal(second.hasMore, false);
  second.row = 1;
  const child = await readDesk(
    readOne({ ...detail, user_id: id(121) }),
    root,
    second.items[1].link,
    second,
  );
  assert.equal(child.parent.items[child.parent.row].id, id(121));
  const previous = await readDesk(read, root, second.route, undefined, {
    previous: second,
    direction: "previous",
  });
  assert.equal(previous.items.at(-1).id, id(119));
  await assert.rejects(first.route.load(readOne(list()), first.nextCursor, root), /列表已变化/);
  const filtered = await choice(first, "审核员").load(readOne(list()), null, root);
  const month = await choice(filtered, "近 30 天").load(readOne(list([member], "1m")), null, root);
  const sorted = choice(month, "周环比降序").search.apply(" lin+ch@example.test ");
  const result = await sorted.load(
    async (path) => {
      assert.equal(
        path,
        "/dashboard/admin/people?role=reviewer&period=1m&sort=weekly_compare&q=lin%2Bch%40example.test",
      );
      return list([], "1m");
    },
    null,
    root,
  );
  assert.match(result.summary, /全部项目.*近 30 天.*审核员.*周环比/);
  assert.equal(result.total, 0);
  assert.match(result.empty, /筛选/);
  assert.throws(() => sorted.search.apply("Bearer SHOULD_NOT_SHOW"), /敏感信息/);
});

test("项目管理员按可见项目页选择本人负责的项目，项目筛选与统计时间传给详情", async () => {
  const picker = people().search.apply(" 路口 ");
  const first = await picker.load(
    async (path) => {
      assert.equal(path, "/projects/query?search=%E8%B7%AF%E5%8F%A3&limit=20&include_total=true");
      return page([other], "opaque+1=", 2);
    },
    null,
    manager,
  );
  assert.equal(first.items[0].link, undefined);
  assert.equal(first.choices, undefined);
  const second = await picker.load(
    async (path) => {
      assert.match(path, /cursor=opaque%2B1%3D&include_total=false/);
      return page([project], null, null);
    },
    first.nextCursor,
    manager,
  );
  const scoped = second.items[0].link;
  const selected = await scoped.load(readOne(list()), null, manager);
  assert(!selected.choices.some((item) => item.label === "全部项目"));
  const today = choice(selected, "今日");
  const filtered = await today.load(
    async (path) => {
      assert.equal(
        path,
        `/dashboard/admin/people?project=${project.id}&period=today&sort=throughput`,
      );
      return list([member], "today");
    },
    null,
    manager,
  );
  const result = await filtered.items[0].link.load(
    async (path) => {
      assert.equal(
        path,
        `/dashboard/admin/people/${member.user_id}?period=today&project=${project.id}`,
      );
      return detail;
    },
    null,
    manager,
  );
  assert.match(result.summary, /小林.*路口.*今日/);
  assert.equal(row(result, "首过率").values.value, "83.3%");
  assert.equal(row(result, "个人综合分").values.value, 92);
  assert.match(row(result, "上周").values.value, /产能 8.*80 分/);
  assert.match(row(result, "中位数 P50").values.value, /812 ms/);
  assert.equal(row(result, "P95").values.value, "—");
  assert.equal(row(result, "分桶上限 500 ms").values.value, "0 次");
  assert.equal(row(result, "其他").values.value, "约 20.3%");
  assert.equal(row(result, "驳回任务 · T-6").values.value, detail.timeline[0].at);
  assert.doesNotMatch(JSON.stringify(result), /SHOULD_NOT_SHOW/);
});

test("项目分布进入成员待审任务，原因与类别按本人查询；游标保留范围，不猜任务归属", async () => {
  const result = await (await scopedPerson()).load(readOne(detail), null, manager);
  for (const [title, filter] of [
    ["路口", "status=review"],
    ["位置或尺寸不准", "reject_reason_type=wrong_geometry"],
    ["车 & 树+2", "class_name=%E8%BD%A6%20%26%20%E6%A0%91%2B2"],
  ]) {
    const drill = row(result, title).link;
    await forbidden(drill, employee);
    const read = async (path, body) => {
      assert.equal(body, undefined);
      if (path === `/projects/${project.id}/access`) return access;
      const next = path.includes("cursor=");
      assert.equal(
        path,
        `/tasks?project_id=${project.id}&assignee_id=${member.user_id}&${filter}&limit=50${next ? "&cursor=page%2B2&include_total=false" : "&include_total=true"}`,
      );
      return next ? page([], null, null) : page([task], "page+2", 2);
    };
    const data = await drill.load(read, null, manager);
    assert.deepEqual(data.items[0].link, { kind: "task", taskId: task.id, projectId: project.id });
    assert.doesNotMatch(JSON.stringify(data), /SHOULD_NOT_SHOW/);
    const next = await drill.load(read, data.nextCursor, manager);
    assert.equal(next.total, null);
    await assert.rejects(drill.load(readOne({ ...access, is_manager: false }), null, manager), {
      status: 403,
    });
    for (const invalid of [
      { assignee_id: root.id },
      { project_id: other.id },
      { id: "not-an-id" },
    ]) {
      await assert.rejects(
        drill.load(
          async (path) => (path.endsWith("/access") ? access : page([{ ...task, ...invalid }])),
          null,
          manager,
        ),
      );
    }
  }
  const global = await people().load(readOne(list()), null, root);
  const info = await global.items[0].link.load(readOne(detail), null, root);
  assert.equal(row(info, "位置或尺寸不准").link, undefined);
  assert.equal(row(info, "车 & 树+2").link, undefined);
  await forbidden(row(info, "路口").link, manager);
});

test("拒绝错配、缺字段或非法数值，隐藏敏感标签，绝不将原文带入下钻请求", async () => {
  for (const data of [
    null,
    list([member], "today"),
    { ...list(), total: 2 },
    list([member, member]),
    list([{ ...member, user_id: "../bad" }]),
    list([{ ...member, throughput_score: -2 }]),
  ]) {
    await assert.rejects(people().load(readOne(data), null, root));
  }
  const person = await scopedPerson();
  for (const patch of [
    { user_id: root.id },
    { project_distribution: [{ project_id: other.id, project_name: "异常", count: 1 }] },
    { class_distribution: null },
    { trend_quality: [101] },
    { timeline: [{ ...detail.timeline[0], task_id: "invalid" }] },
  ]) {
    await assert.rejects(person.load(readOne({ ...detail, ...patch }), null, manager));
  }
  const result = await person.load(
    readOne({
      ...detail,
      name: "小林 Bearer SHOULD_NOT_SHOW",
      email: "Authorization: SHOULD_NOT_SHOW",
      active_minutes: 0,
      first_pass_yield: null,
      class_distribution: [
        "/mnt/SHOULD_NOT_SHOW",
        "secret=SHOULD_NOT_SHOW",
        "docker run SHOULD_NOT_SHOW",
        "https://bad/SHOULD_NOT_SHOW",
      ].map((class_name) => ({ class_name, count: 1, pct: 25 })),
      headers: { cookie: "SHOULD_NOT_SHOW" },
    }),
    null,
    manager,
  );
  assert.equal(row(result, "首过率").values.value, "—");
  assert.equal(row(result, "质量分").values.value, "—");
  assert.equal(row(result, "活跃时长").values.value, "0 分钟");
  assert.doesNotMatch(JSON.stringify(result), /SHOULD_NOT_SHOW/);
  assert(
    result.items.filter((item) => item.values.group === "类别覆盖").every((item) => !item.link),
  );
});

const panelRoute = (page, name) => page.items.find((item) => item.values.name === name).link;
const panelRead =
  (panel, data, days = 30) =>
  async (path, body) => {
    assert.equal(body, undefined);
    assert.equal(path, `/admin/analytics/${panel}?days=${days}`);
    return { panel, data, debug: "SHOULD_NOT_SHOW" };
  };

test("离线分析的 7、30、90 天分段保留面板与权限；按服务端日期汇总团队提交，不伪报同步时间", async () => {
  const home = await analytics().load(rejectRead, null, root);
  assert.match(home.summary, /近 30 天.*可能滞后.*未提供/);
  await forbidden(choice(home, "近 7 天"), manager);
  const week = await choice(home, "近 7 天").load(rejectRead, null, root);
  for (const item of week.items) await forbidden(item.link, manager);
  const throughput = panelRoute(week, "团队日吞吐");
  const result = await throughput.load(
    panelRead(
      "throughput_daily",
      [
        { day: "2026-12-10T00:00:00+08:00", user_id: root.id, event_count: 3 },
        { day: "2026-12-09", user_id: manager.id, event_count: 6 },
        { day: "2026-12-10T00:00:00+08:00", user_id: manager.id, event_count: 8 },
      ],
      7,
    ),
    null,
    root,
  );
  assert.deepEqual(
    result.items.map((item) => item.values),
    [
      { day: "2026-12-09", users: 1, events: 6 },
      { day: "2026-12-10", users: 2, events: 11 },
    ],
  );
  assert.match(result.counts, /17 次.*2026-12-10/);
  assert.doesNotMatch(JSON.stringify(result), /SHOULD_NOT_SHOW/);
  const quarter = choice(result, "近 90 天");
  await forbidden(quarter, personal);
  const empty = await quarter.load(panelRead("throughput_daily", [], 90), null, root);
  assert.match(empty.empty, /暂无团队/);
});

test("驳回分母、耗时毫秒与秒、热力图星期及小时含义保持独立，空样本不展示假耗时", async () => {
  const home = await analytics().load(rejectRead, null, root);
  const reject = await panelRoute(home, "驳回原因分布").load(
    panelRead("reject_rate_by_type", [
      { reason_type: "wrong_label", count: 2, pct: 200 / 3 },
      { reason_type: "missing", count: 1, pct: 100 / 3 },
    ]),
    null,
    root,
  );
  assert.equal(reject.items[0].values.name, "类别错误");
  assert.equal(reject.items[0].values.share, "66.67%");
  assert.match(reject.counts, /已填写原因 3 次/);
  const duration = panelRoute(home, "标注耗时分布");
  const stats = await duration.load(
    panelRead("duration_dist", { n: 3, p50: 1600, p95: 2201, mean: 1555 }),
    null,
    root,
  );
  assert.match(row(stats, "P95").values.value, /2.2 秒.*2201 ms/);
  assert.match(row(stats, "均值").values.value, /1555 ms/);
  const empty = await duration.load(
    panelRead("duration_dist", { n: 0, p50: 0, p95: 0, mean: 0 }),
    null,
    root,
  );
  assert.equal(row(empty, "P95").values.value, "无样本");
  const heat = await panelRoute(home, "工时热力图").load(
    panelRead("activity_heatmap", [
      { weekday: 6, hour: 23, count: 3 },
      { weekday: 0, hour: 0, count: 1 },
    ]),
    null,
    root,
  );
  assert.equal(heat.items[23].values.周六, 3);
  assert.equal(heat.items[23].values.time, "23:00");
  assert.equal(heat.items[0].values.周日, 1);
  assert.equal(heat.items[0].values.周一, "—");
  assert.match(heat.items[0].facts[0].value, /25%/);
  assert.match(heat.counts, /4 次提交.*峰值 3 次/);
});

test("离线数据未就绪、权限拒绝与空统计分开；拒绝面板串线、坏日期和重复时段", async () => {
  const home = await analytics().load(rejectRead, null, root);
  const daily = panelRoute(home, "团队日吞吐");
  const outage = await daily.load(
    async () => {
      throw new HttpFailure(503, "/var/data/SHOULD_NOT_SHOW");
    },
    null,
    root,
  );
  assert.match(JSON.stringify(outage), /503/);
  assert.doesNotMatch(JSON.stringify(outage), /SHOULD_NOT_SHOW|共 0 次/);
  await assert.rejects(
    daily.load(
      async () => {
        throw new HttpFailure(403, "拒绝");
      },
      null,
      root,
    ),
    { status: 403 },
  );
  await assert.rejects(
    daily.load(readOne({ panel: "activity_heatmap", data: [] }), null, root),
    /面板/,
  );
  const badDay = { day: "2026-02-30", user_id: member.user_id, event_count: 4 };
  const cell = { weekday: 0, hour: 0, count: 1 };
  for (const [title, panel, data] of [
    ["团队日吞吐", "throughput_daily", [badDay]],
    ["团队日吞吐", "throughput_daily", [{ ...badDay, day: "2026-02-20", user_id: "wrong" }]],
    ["工时热力图", "activity_heatmap", [cell, cell]],
    ["工时热力图", "activity_heatmap", [{ ...cell, hour: 24 }]],
    ["驳回原因分布", "reject_rate_by_type", [{ reason_type: "extra", count: 1, pct: 101 }]],
    ["标注耗时分布", "duration_dist", { n: 1, p50: 20, p95: 50 }],
  ])
    await assert.rejects(panelRoute(home, title).load(panelRead(panel, data), null, root));
});
