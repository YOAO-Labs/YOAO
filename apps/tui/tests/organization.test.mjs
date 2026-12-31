import assert from "node:assert/strict";
import { test } from "node:test";
import { readDesk } from "../src/features/collaboration.ts";
import { organization } from "../src/features/organization.ts";
import { HttpFailure } from "../src/runtime/session.ts";

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const root = { id: id(1), role: "super_admin", edition: "team" };
const manager = { id: id(2), role: "project_admin", edition: "team" };
const project = {
  id: id(3),
  name: "一号项目",
  display_id: "P-1",
  owner_name: "陈经理",
  annotation_guide: "private",
};
const stamp = "2026-12-27T10:00:10+08:00";
const cursor = "页+/=?&";
const group = {
  id: id(4),
  name: "甲组",
  member_count: 32,
  created_at: stamp,
  description: "培训 https://private.invalid",
};
const user = {
  id: id(5),
  name: "小明\x1b[30m",
  email: "me@example.invalid",
  role: "employee",
  group_id: group.id,
  group_name: group.name,
  status: "online",
  is_active: true,
  is_managed: true,
  is_lifecycle_managed: true,
  last_seen_at: stamp,
  created_at: stamp,
  preferences: { name: "private" },
  avatar_ref: "/tmp/private",
  password: "private",
};
const invite = {
  id: id(6),
  role: "employee",
  project_id: project.id,
  project_name: project.name,
  project_member_role: "reviewer",
  status: "pending",
  email: user.email,
  group_name: group.name,
  invited_by: manager.id,
  invited_by_name: "陈经理",
  created_at: stamp,
  expires_at: stamp,
  invite_url: "https://private.invalid",
  token: "private",
  invite_code: "private",
  headers: { authorization: "private" },
};
const usersStats = { total: 32, online: 1, weekly_active: 11 };
const inviteStats = { total: 41, accepted: 10, pending: 20, expired: 8, revoked: 3 };
const page = (...items) => ({ items, total: null, has_more: false, next_cursor: null });
const more = (...items) => ({ ...page(...items), has_more: true, next_cursor: cursor });
const noRead = () => assert.fail("unexpected read");
const tab = async (name, actor = root) =>
  link(await organization().load(noRead, null, actor), name);
const link = (result, name) => result.items.find((r) => r.values.name === name)?.link;
const choice = (result, label) => result.choices.find((c) => c.label === label)?.link;
const field = (row, label) => row.facts.find((f) => f.label === label)?.value;
const clean = (content) =>
  assert.doesNotMatch(JSON.stringify(content), /private|\\u001b|https?:\/\//i);
function reader(overrides = {}, calls = []) {
  const data = {
    "/groups/query": { ...page(group), total: 13 },
    "/projects/query": page(project),
    "/users/query": page(user),
    "/users/stats": usersStats,
    "/invitations/query": page(invite),
    "/invitations/stats": inviteStats,
    ...overrides,
  };
  return async (path, ...args) => {
    assert.deepEqual(args, []);
    const url = new URL(path, "https://test.invalid");
    const params = Object.fromEntries(url.searchParams);
    calls.push({ path: url.pathname, ...params });
    const value = data[url.pathname];
    assert.notEqual(value, undefined, `unexpected path ${path}`);
    return typeof value === "function" ? value(params) : value;
  };
}
const denied = async (route, actor) =>
  assert.rejects(route.load(noRead, null, actor), { status: 403 });

test("team edition and manager checks run again on every tab, nested picker, search and preview", async () => {
  const menu = await organization().load(noRead, null, manager);
  const members = await tab("成员");
  const read = reader();
  const list = await members.load(read, null, root);
  const detail = await list.items[0].link.load(read, null, root);
  const invitations = await tab("邀请记录");
  const all = choice(await invitations.load(read, null, manager), "全部邀请");
  assert.equal(all, undefined);
  for (const actor of [
    { ...root, edition: "personal" },
    { ...root, edition: undefined },
    { ...manager, role: "employee" },
    { ...manager, role: "viewer" },
  ]) {
    for (const route of [
      organization(),
      ...menu.items.map((x) => x.link),
      members.search.apply("姓名"),
      list.items[0].link,
      choice(list, "按数据组筛选"),
      link(detail, "所属项目"),
      link(detail, "同组成员"),
      link(detail, "离职交接预览"),
      invitations.search.apply("邮箱"),
    ])
      await denied(route, actor);
  }
  assert.deepEqual(link(detail, "审计追溯"), { kind: "actorAudit", id: user.id });
  await denied(link(detail, "角色影响预览"), manager);
  await denied(choice(list, "按项目筛选"), manager);
  const own = await members.load(read, null, manager);
  assert.match(own.summary, /本人及所管项目/);
  assert.equal(choice(own, "按项目筛选"), undefined);
  const ownDetail = await own.items[0].link.load(read, null, manager);
  assert.equal(link(ownDetail, "角色影响预览"), undefined);
  assert.equal(link(ownDetail, "审计追溯"), undefined);
  for (const change of [
    { is_managed: false },
    { is_lifecycle_managed: false },
    { id: manager.id },
    { role: "viewer" },
  ]) {
    const scoped = reader({ "/users/query": page({ ...user, ...change }) });
    const row = (await members.load(scoped, null, manager)).items[0];
    assert.equal(link(await row.link.load(scoped, null, manager), "离职交接预览"), undefined);
  }
});

test("members use the same filters for counts and cursor pages; details re-find the ID on that page", async () => {
  const calls = [];
  const inactive = {
    ...user,
    is_active: false,
    disabled_kind: "emergency_suspended",
    disabled_at: stamp,
    disabled_by: root.id,
    disabled_reason: "待核实 Bearer private",
  };
  const read = reader(
    {
      "/users/query": ({ cursor: next, status }) => {
        if (status !== "inactive") return page(user);
        return next ? page(inactive) : more({ ...inactive, id: id(8) });
      },
    },
    calls,
  );
  const members = await tab("成员");
  const search = "小明 & a+b?";
  const first = await members.search.apply(` ${search} `).load(read, null, root);
  assert.match(first.counts, /筛选 32 人.*近 7 日活跃 11.*在线 1.*平台角色 4.*数据组 13/);
  assert.equal(field(first.items[0], "最近在线"), stamp);
  assert.equal(first.items[0].values.name, "小明");
  const role = await choice(first, "员工").load(read, null, root);
  const picker = choice(role, "按数据组筛选");
  const groups = await picker.search.apply("培训").load(read, null, root);
  assert.equal(groups.items[0].values.size, 32);
  assert.equal(calls.at(-1).search, "培训");
  const grouped = await groups.items[0].link.load(read, null, root);
  const projects = await choice(grouped, "按项目筛选").search.apply("一号").load(read, null, root);
  const filtered = await projects.items[0].link.load(read, null, root);
  await denied(projects.items[0].link, manager);
  const next = choice(filtered, "已停用");
  calls.length = 0;
  const top = await readDesk(read, root, next);
  const later = await readDesk(read, root, next, undefined, { previous: top, direction: "next" });
  assert.equal(later.total, 32);
  assert.equal(later.cursor, cursor);
  assert.match(later.summary, /已停用.*甲组.*员工.*一号项目/);
  const expected = {
    status: "inactive",
    role: "employee",
    group_id: group.id,
    project_id: project.id,
    search,
  };
  for (const item of calls.filter((x) => x.path === "/users/stats"))
    assert.deepEqual(item, { path: "/users/stats", ...expected });
  const pages = calls.filter((x) => x.path === "/users/query");
  assert.equal(pages[0].cursor, undefined);
  assert.deepEqual(pages[1], {
    path: "/users/query",
    ...expected,
    limit: "20",
    include_total: "false",
    cursor,
  });
  const row = later.items[0];
  assert.equal(field(row, "类型"), "紧急停用");
  assert.equal(field(row, "停用时间"), stamp);
  assert.match(field(row, "停用原因"), /待核实/);
  const detail = await readDesk(read, root, row.link, later);
  assert.equal(detail.parent, later);
  assert.equal(calls.at(-1).cursor, cursor);
  assert.equal(field(detail.items[0], "成员ID"), user.id);
  const projectList = await link(detail, "所属项目").load(read, null, root);
  assert.deepEqual(projectList.items[0].link, { kind: "project", projectId: project.id });
  assert.equal(calls.at(-1).member_id, user.id);
  await assert.rejects(
    row.link.load(reader({ "/users/query": page({ ...inactive, id: id(9) }) }), null, root),
    /原页/,
  );
  await denied(row.link, manager);
  await denied(choice(later, "按数据组筛选").search.apply("培训"), manager);
  const reset = choice(later, "清空筛选");
  await reset.load(read, null, root);
  assert.deepEqual(calls.filter((x) => x.path === "/users/stats").at(-1), {
    path: "/users/stats",
    status: "active",
  });
  clean([first, groups, projects, later, detail]);
});

test("role comparison separates team grants, withheld actions and compatible project duties", async () => {
  const roles = await (await tab("角色")).load(noRead, null, manager);
  const get = (id) => roles.items.find((row) => row.id === id);
  const grant = (id, group, label) =>
    get(id).facts.find((fact) => fact.group === group && fact.label === label)?.value;
  assert.equal(field(get("project_admin"), "当前身份"), "是");
  assert.match(grant("super_admin", "AI / 审计 / 设置", "已授予"), /查看审计/);
  assert.match(grant("project_admin", "用户 / 数据组", "未授予"), /修改角色/);
  assert.match(grant("project_admin", "用户 / 数据组", "已授予"), /管理邀请/);
  assert.match(grant("employee", "任务", "已授予"), /审核任务/);
  assert.match(grant("employee", "任务", "未授予"), /分配任务/);
  assert.equal(grant("viewer", "任务", "已授予"), "无");
  assert.match(field(get("project:reviewer"), "额外权限"), /导出标注/);
  assert.match(field(get("project:viewer"), "适用账号"), /平台观察者/);
});

test("invitation scoping, matching stats and project links never retain invitation credentials", async () => {
  const calls = [];
  const read = reader(
    {
      "/invitations/query": ({ scope, cursor: after }) =>
        scope === "me"
          ? page(invite)
          : (after ? page : more)({
              ...invite,
              invited_by_name: "invite_code=private",
              group_name: "/tmp/private",
            }),
    },
    calls,
  );
  const invitations = await tab("邀请记录");
  const mine = await invitations.load(read, null, manager);
  assert.match(mine.counts, /筛选 41.*待接受 20.*已接受 10.*已过期 8.*已撤销 3/);
  assert.equal(calls[0].scope, "me");
  assert.equal(calls[1].scope, "me");
  assert.equal(field(mine.items[0], "项目职责"), "质检员");
  assert.equal(field(mine.items[0], "过期时间"), stamp);
  assert.deepEqual(mine.items[0].link, { kind: "project", projectId: project.id });
  await assert.rejects(
    readDesk(
      reader({
        [`/projects/${project.id}/access`]: {
          project_id: project.id,
          user_id: manager.id,
          capabilities: [],
        },
      }),
      manager,
      mine.items[0].link,
    ),
    { status: 403 },
  );
  const empty = await invitations.load(reader({ "/invitations/query": page() }), null, root);
  const all = choice(empty, "全部邀请");
  await denied(all, manager);
  const filtered = await all.search.apply("组+一").load(read, null, root);
  const pending = await choice(filtered, "待接受").load(read, null, root);
  const employee = await choice(pending, "员工").load(read, null, root);
  const picker = choice(employee, "按项目筛选");
  await denied(picker, manager);
  const projectPage = await picker.load(read, null, root);
  const selected = projectPage.items[0].link;
  await denied(selected.search.apply("B"), manager);
  const page2 = await selected.load(read, cursor, root);
  const filters = {
    status: "pending",
    scope: "all",
    role: "employee",
    project_id: project.id,
    search: "组+一",
  };
  assert.deepEqual(calls.at(-1), { path: "/invitations/stats", ...filters });
  assert.deepEqual(calls.at(-2), {
    path: "/invitations/query",
    ...filters,
    cursor,
    limit: "20",
    include_total: "false",
  });
  clean([mine, filtered, page2]);
  await assert.rejects(invitations.load(reader(), null, root), /范围/);
  await assert.rejects(
    selected.load(
      reader({ "/invitations/query": page({ ...invite, project_id: id(9) }) }),
      null,
      root,
    ),
    /范围/,
  );
});

test("role previews verify member and target role, explain blockers, and link affected projects", async () => {
  const endpoint = `/users/${user.id}/role/preview`;
  const result = {
    user_id: user.id,
    current_role: "employee",
    requested_role: "viewer",
    email: user.email,
    can_change: false,
    assigned_batch_count: 4,
    assigned_task_count: 3,
    review_task_count: 5,
    other_project_count: 2,
    projects: [
      {
        project_id: project.id,
        project_name: project.name,
        membership_role: "annotator",
        annotator_batch_count: 3,
        reviewer_batch_count: 1,
        assigned_task_count: 3,
        review_task_count: 5,
      },
    ],
    blockers: ["仍有工作 token=private"],
    warnings: ["已有项目成员身份不会自动改变"],
    payload: "private",
  };
  const read = reader({ [endpoint]: ({ role }) => ({ ...result, requested_role: role }) });
  const row = (await (await tab("成员")).load(read, null, root)).items[0];
  const route = link(await row.link.load(read, null, root), "角色影响预览");
  const current = await route.load(read, null, root);
  const next = choice(current, "预览：观察者");
  await denied(next, manager);
  await denied(next, { ...root, id: user.id });
  const preview = await next.load(read, null, root);
  assert.equal(field(preview.items[0], "管理范围外项目数"), "2");
  assert.equal(field(preview.items[0], "预览角色"), "观察者");
  assert.match(field(preview.items[0], "阻塞原因"), /仍有工作/);
  assert.equal(field(preview.items[1], "项目身份"), "标注员");
  assert.equal(field(preview.items[1], "合计待办"), "8");
  assert.deepEqual(preview.items[1].link, { kind: "project", projectId: project.id });
  clean(preview);
  for (const bad of [
    { user_id: root.id },
    { requested_role: "super_admin" },
    { current_role: "project_admin" },
  ])
    await assert.rejects(
      next.load(reader({ [endpoint]: { ...result, ...bad } }), null, root),
      /不符/,
    );
});

test("handoff preview reports duties, task counts, receivers and locks only within the authorized snapshot", async () => {
  const endpoint = `/users/${user.id}/offboarding-preview`;
  const blocker = { code: "private", message: "找不到接收人 https://private.invalid" };
  const tasks = { pending: 0, in_progress: 1, review: 3, rejected: 4, locked: 2, private: 99 };
  const preview = {
    user,
    preview_version: "private",
    generated_at: stamp,
    can_commit: false,
    blockers: [blocker],
    api_keys: [{ id: "private", key_prefix: "private", name: "建模", last_used_at: stamp }],
    projects: [
      {
        project_id: project.id,
        project_name: project.name,
        locked_task_count: 2,
        blockers: [blocker],
        tasks: { annotator: tasks, reviewer: tasks, private: tasks },
        roles: {
          owner: { present: false },
          reviewer: { present: false, receiver_options: [{ name: "private" }] },
          annotator: {
            present: true,
            batches: [{ batch_id: id(7), batch_name: "第一批" }],
            receiver_options: [
              {
                id: id(8),
                name: "小王",
                email: "a@b.invalid",
                role: "employee",
                project_member_role: "annotator",
                credentials: "private",
              },
            ],
          },
        },
      },
    ],
  };
  const read = reader({ [endpoint]: preview });
  const row = (await (await tab("成员")).load(read, null, manager)).items[0];
  const route = link(await row.link.load(read, null, manager), "离职交接预览");
  const result = await route.load(read, null, manager);
  assert.equal(field(result.items[0], "常规交接"), "不可交接");
  const work = result.items[1];
  assert.equal(field(work, "编辑锁"), "2");
  assert.equal(field(work, "待处理"), "0");
  assert.equal(field(work, "批次"), "第一批");
  assert.equal(field(work, "姓名"), "小王");
  assert.match(field(work, "阻塞原因"), /找不到接收人/);
  assert.equal(field(result.items[2], "最近使用"), stamp);
  clean(result);
  await denied(route, { ...manager, id: user.id });
  await assert.rejects(
    route.load(
      reader({ [endpoint]: { ...preview, user: { ...user, id: root.id } } }),
      null,
      manager,
    ),
    /不符/,
  );
  await assert.rejects(
    route.load(
      reader({
        [endpoint]: () => {
          throw new HttpFailure(403, "超出项目范围");
        },
      }),
      null,
      manager,
    ),
    { status: 403 },
  );
});

test("missing stats, forbidden reads and inconsistent page or record IDs cannot look like empty results", async () => {
  const members = await tab("成员");
  const invitations = await tab("邀请记录");
  const groups = await tab("数据组");
  for (const [route, path, broken] of [
    [members, "/users/query", page({ ...user, id: "../private" })],
    [members, "/users/query", page(user, user)],
    [members, "/users/query", page({ ...user, group_id: "private" })],
    [members, "/users/query", { ...page(user), has_more: true }],
    [members, "/users/stats", { total: 0 }],
    [members, "/users/stats", null],
    [invitations, "/invitations/stats", { ...inviteStats, expired: -1 }],
    [invitations, "/invitations/query", page({ ...invite, project_id: "../private" })],
    [
      invitations,
      "/invitations/query",
      { ...more(invite), next_cursor: "https://private.invalid" },
    ],
    [groups, "/groups/query", page({ ...group, member_count: -2 })],
    [groups, "/groups/query", { items: null }],
  ])
    await assert.rejects(route.load(reader({ [path]: broken }), null, manager));
  await assert.rejects(
    members.load(
      reader({
        "/users/stats": () => {
          throw new HttpFailure(403, "拒绝访问");
        },
      }),
      null,
      manager,
    ),
    { status: 403 },
  );
  const empty = await members.load(
    reader({
      "/users/query": page(),
      "/users/stats": { total: 0, weekly_active: 0, online: 0 },
      "/groups/query": page(),
    }),
    null,
    manager,
  );
  assert.equal(empty.total, 0);
  assert.match(empty.counts, /在线 0.*数据组 未知/);
});
