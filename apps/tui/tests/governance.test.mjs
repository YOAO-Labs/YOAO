import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "../src/client.ts";
import { activity, archives, audit, monthly } from "../src/features/audit.ts";
import { readDesk, workspace } from "../src/features/collaboration.ts";
import { governance } from "../src/features/governance.ts";
import { reports } from "../src/features/bug-reports.ts";
import { notifications } from "../src/features/inbox.ts";

const actorID = "00000000-0000-4000-a000-000000000001",
  other = "00000000-0000-4000-a000-000000000002",
  target = "00000000-0000-4000-a000-000000000003";
const admin = { id: actorID, name: "甲", role: "super_admin", edition: "team" },
  project = { ...admin, role: "project_admin" },
  employee = { ...admin, role: "employee" },
  viewer = { ...admin, role: "viewer" };
const forbidden = () => assert.fail("denied navigation must stop before contacting the API");
const page = (items, next = null, total = null) => ({
  items,
  next_cursor: next,
  has_more: next !== null,
  total,
});
const option = (view, label) => view.choices.find((x) => x.label === label).link;
const cursor = "游标+/&=?";
const instant = "2024-02-29T22:00:00Z";
const url = (path, expected) => {
  const u = new URL(path, "https://local.invalid");
  assert.equal(u.pathname, expected);
  return u.searchParams;
};
const incoming = {
  id: 1,
  action: "user.role_change",
  actor_id: actorID,
  actor_email: "a@example.com",
  actor_role: "super_admin",
  target_type: "user",
  target_id: other,
  method: "POST",
  path: "/api/v1/auth/invitations/privatesegment?token=private",
  status_code: 200,
  ip: "127.0.0.1",
  created_at: instant,
  request_id: "abc-1",
  detail_json: {
    before: "employee",
    after: "viewer",
    password: "private",
    logs: "private",
    result: { key: "private" },
  },
};
const field = (row, key) => row.facts.find((f) => f.label === key)?.value;
const noLeaks = (data) =>
  assert.doesNotMatch(JSON.stringify(data), /private|eyJ|ak_|\u001b|unsafe/);

test("governance matches role and edition; using an old menu cannot bypass a gate", async () => {
  const full = await readDesk(forbidden, admin, governance());
  const names = (v) => v.items.map((x) => x.values.name);
  for (const identity of [admin, project, employee, viewer])
    for (const edition of ["team", "personal"]) {
      const actor = { ...identity, edition };
      const shortcut = workspace(actor, null).items.find((o) => o.label === "平台治理");
      const visible = names(await readDesk(forbidden, actor, shortcut.select().destination));
      assert.ok(
        visible.includes("我的反馈") &&
          visible.includes("个人资料") &&
          visible.includes("插件市场") &&
          visible.includes("格式能力"),
      );
      for (const label of ["用户与权限", "标注员绩效"])
        assert.equal(
          visible.includes(label),
          edition === "team" && [admin, project].includes(identity),
        );
      for (const label of ["审计日志", "月度摘要", "审计归档", "离线分析"])
        assert.equal(visible.includes(label), edition === "team" && identity === admin);
      for (const label of ["插件实例", "平台性能", "反馈管理"])
        assert.equal(visible.includes(label), [admin, project].includes(identity));
      for (const label of ["远端节点", "插件部署器", "服务健康", "系统设置", "训练器插件"])
        assert.equal(visible.includes(label), identity === admin);
      for (const item of full.items)
        if (!visible.includes(item.values.name))
          await assert.rejects(readDesk(forbidden, actor, item.link), { status: 403 });
    }
  await assert.rejects(readDesk(forbidden, { ...admin, role: "unknown" }, governance()), {
    status: 403,
  });
  await assert.rejects(readDesk(forbidden, project, { kind: "actorAudit", id: actorID }), {
    status: 403,
  });
});

test("an audit timeline follows the selected row; filtering restarts at the first page, never includes a previous actor", async () => {
  const requests = [];
  const c = new Client({}, () => {});
  c.actor = admin;
  c.panel = "browse";
  c.screen = { kind: "projects", row: 0, items: [] };
  c.session = {
    reader:
      () =>
      async (...args) => {
        assert.equal(args.length, 1);
        const q = url(args[0], "/audit-logs");
        requests.push(q);
        const second = { ...incoming, id: 2, actor_id: other, actor_email: "b@example.com" };
        return q.has("actor_id") ? page([second]) : page([incoming, second], cursor, 36);
      },
  };
  await c.key("h");
  const selected = c.display.items.findIndex((x) => x.values.name === "审计日志");
  assert.ok(selected > 0);
  for (let i = 0; i < selected; i++) await c.key("down");
  await c.key("enter");
  await c.key("down");
  assert.equal(field(c.display.items[1], "本页同一请求事件数"), "2");
  assert.equal(field(c.display.items[0], "变更前"), "employee");
  noLeaks(c.display);
  await c.key("f");
  assert.equal(c.picker.menu.items[0].hint, "b@example.com");
  await c.key("enter");
  assert.equal(requests[1].get("actor_id"), other);
  assert.equal(requests[1].has("cursor"), false);
  assert.equal(c.display.items[0].id, "2");
  await c.key("escape");
  assert.equal(c.display.row, selected);
  const member = await readDesk(
    async (path) => {
      assert.equal(url(path, "/audit-logs").get("actor_id"), actorID);
      return page([incoming]);
    },
    admin,
    { kind: "actorAudit", id: actorID },
  );
  assert.equal(member.items[0].values.action, "user.role_change");
});

test("scoped business activity never grants HTTP browsing; raw JSON values and unsupported detail searches are not exposed", async () => {
  const event = {
    ...incoming,
    action: "system.settings_update",
    detail_json: {
      field_key: "smtp_password",
      before: "private",
      after: "private",
      headers: { Cookie: "private" },
    },
  };
  const result = await activity().load(
    async (path) => {
      assert.equal(url(path, "/audit-logs").get("business_only"), "true");
      return page([event]);
    },
    null,
    project,
  );
  assert.equal(result.choices.length, 0);
  assert.ok(!result.items[0].choices);
  noLeaks(result);
  const first = await audit().load(async () => page([event]), null, admin);
  const detail = option(first, "按 / 输入详情字段（键=值）");
  assert.throws(() => detail.search.apply("password=private"));
  await detail.search.apply("role=").load(
    async (path) => {
      const q = url(path, "/audit-logs");
      assert.equal(q.get("detail_key"), "role");
      assert.equal(q.get("detail_value"), "");
      return page([]);
    },
    null,
    admin,
  );
  const role = detail.search.apply("role=project_admin");
  await role.search.apply("").load(
    async (path) => {
      const q = url(path, "/audit-logs");
      assert.equal(q.has("detail_key"), false);
      assert.equal(q.has("detail_value"), false);
      return page([]);
    },
    undefined,
    admin,
  );
  await role.load(
    async (path) => {
      const q = url(path, "/audit-logs");
      assert.equal(q.get("cursor"), cursor);
      assert.equal(q.get("detail_key"), "role");
      assert.equal(q.get("detail_value"), "project_admin");
      assert.equal(q.get("include_total"), "false");
      return page([]);
    },
    cursor,
    admin,
  );
  await assert.rejects(role.load(forbidden, null, { ...admin, edition: "personal" }), {
    status: 403,
  });
});

test("settings updates and archived resets show historical scalar pairs only to the platform auditor", async () => {
  const update = {
    ...incoming,
    action: "system.settings_update",
    target_type: "system",
    target_id: "settings",
    detail_json: {
      audit_retention_months: { old: 36, new: 6 },
      allow_open_registration: { old: true, new: false },
      task_create_sync_threshold: { old: 8, new: 0 },
      ml_health_timeout: { old: { token: "private" }, new: "private" },
      smtp_password: {
        changed: true,
        get old() {
          return assert.fail("不能读取密码");
        },
      },
      smtp_user: { old: "private", new: "private" },
      frontend_base_url: { old: "https://private", new: "private" },
      unknown_setting: { old: 98765, new: 87654 },
      name: "private",
    },
  };
  const reset = {
    ...update,
    id: 2,
    detail_json: {
      operation: "reset",
      keys: ["audit_retention_months", "private"],
      changes: {
        audit_retention_months: { old: 6, new: 12 },
        smtp_password: { old: "private", new: "private" },
      },
    },
  };
  const pair = (row, key) => {
    const { group } = row.facts.find((f) => f.label === "字段" && f.value === key);
    const values = row.facts.filter((f) => f.group === group);
    return ["变更前", "变更后"].map((label) => values.find((f) => f.label === label).value);
  };
  const events = await audit().load(
    async (path) => {
      url(path, "/audit-logs");
      return page([update, reset]);
    },
    null,
    admin,
  );
  const [changed, restored] = events.items;
  assert.deepEqual(pair(changed, "audit_retention_months"), ["36 个月", "6 个月"]);
  assert.deepEqual(pair(changed, "allow_open_registration"), ["已开启", "已关闭"]);
  assert.deepEqual(pair(changed, "task_create_sync_threshold"), ["8 条目", "0 条目"]);
  assert.deepEqual(pair(changed, "ml_health_timeout"), ["[已隐藏]", "[已隐藏]"]);
  assert.match(field(restored, "操作"), /重置/);
  assert.deepEqual(pair(restored, "audit_retention_months"), ["6 个月", "12 个月"]);
  noLeaks(events);
  assert.doesNotMatch(JSON.stringify(events), /98765|87654|smtp_password|unknown_setting/);
  const scoped = await activity().load(async () => page([update]), null, project);
  assert.doesNotMatch(JSON.stringify(scoped), /audit_retention_months|36 个月/);
  const list = await archives().load(
    async () => [{ year: 2024, month: 2, size_bytes: 100 }],
    null,
    admin,
  );
  const archived = await list.items[0].link.load(
    async () => ({ year: 2024, month: 2, ...page([reset]) }),
    null,
    admin,
  );
  assert.deepEqual(pair(archived.items[0], "audit_retention_months"), ["6 个月", "12 个月"]);
  noLeaks(archived);
});

test("monthly errors, business scope and exact UTC leap-day bounds survive a drill down", async () => {
  const data = {
    month: "2024-02",
    timezone: "UTC",
    materialized_through: null,
    totals: { event_count: 8, error_count: 1, action_kind_count: 1 },
    daily: [{ day: "2024-02-29", event_count: 8, error_count: 1 }],
    top_actions: [{ key: "http.post", event_count: 8 }],
    target_types: [],
    actor_roles: [{ key: "", event_count: 8 }],
  };
  const route = monthly(data.month, true);
  const result = await route.load(
    async (path) => {
      assert.equal(url(path, "/audit-logs/monthly-summary").get("business_only"), "false");
      return data;
    },
    null,
    admin,
  );
  const feb = result.items.at(-1);
  assert.equal(feb.values.errors, 1);
  for (const row of [feb, result.items[1]])
    await row.link.load(
      async (path) => {
        const q = url(path, "/audit-logs");
        assert.equal(q.get("from"), `2024-02-${row === feb ? "29" : "01"}T00:00:00.000Z`);
        assert.equal(q.get("to"), "2024-02-29T23:59:59.999999Z");
        assert.equal(q.get("business_only"), "false");
        assert.equal(q.get("action"), row === feb ? null : "http.post");
        return page([]);
      },
      null,
      admin,
    );
  assert.throws(() => route.search.apply("2024-13"));
  await assert.rejects(
    route.load(async () => ({ ...data, month: "2024-03" }), null, admin),
    /月份/,
  );
  await assert.rejects(feb.link.load(forbidden, null, project), { status: 403 });
});

test("archive metadata omits stored object names and rejects crossed months and repeated cursor", async () => {
  const list = await archives().load(
    async (path) => {
      assert.equal(path, "/audit-logs/archives");
      return [{ year: 2024, month: 2, size_bytes: 0, object_key: "private" }];
    },
    null,
    admin,
  );
  noLeaks(list);
  assert.equal(list.items[0].values.size, "0");
  const route = list.items[0].link;
  const trailer = {
    _partition_meta: {
      archive_id: other,
      job_id: target,
      year: 2024,
      month: 2,
      row_count: 1,
      source_size_bytes: 210,
      source_table: "private",
    },
  };
  const data = { year: 2024, month: 2, ...page([incoming, trailer], null, 2) };
  const last = await route.load(async () => data, null, admin);
  assert.equal(field(last.items.at(-1), "审计事件数"), "1");
  assert.equal(last.total, 2);
  await assert.rejects(
    route.load(async () => ({ ...data, total: 1 }), null, admin),
    /行数/,
  );
  const values = await route.load(
    async (path) => {
      assert.equal(url(path, "/audit-logs/archives/2024/2").get("cursor"), cursor);
      return data;
    },
    cursor,
    admin,
  );
  noLeaks(values);
  await assert.rejects(
    route.load(async () => ({ ...data, month: 1 }), null, admin),
    /月份/,
  );
  await assert.rejects(
    route.load(async () => ({ ...data, has_more: true, next_cursor: cursor }), cursor, admin),
  );
  await assert.rejects(route.load(forbidden, null, employee), { status: 403 });
});

const report = {
  id: target,
  reporter_id: actorID,
  display_id: "B-2",
  title: "中文问题",
  severity: "high",
  status: "in_progress",
  route: "/projects?token=private",
  created_at: instant,
  user_role: "employee",
  description: "无法进入\n```json\nprivate\n```\n[点击](https://private.invalid)",
  recent_api_calls: [{ body: "private" }],
  recent_console_errors: [{ raw: "private" }],
  screenshot_url: "private",
  attachments: [
    { storageKey: "private", fileName: "/private/frame.png", mimeType: "image/png", size: 0 },
  ],
  comments: [
    {
      id: other,
      bug_report_id: target,
      body: "已核对\u001b[0m token=private",
      author_name: "管理员",
      created_at: instant,
    },
  ],
};

test("mine uses local filters without lying about server totals; detail and notification check ownership, attachment and comment identity", async () => {
  const list = await reports(true).load(
    async (path) => {
      url(path, "/bug_reports/mine");
      return page([report], cursor, 50);
    },
    null,
    employee,
  );
  const filtered = option(list, "处理中").search.apply("第二条");
  const empty = await filtered.load(
    async (path) => {
      const q = url(path, "/bug_reports/mine");
      assert.ok(!q.has("status"));
      return page([report], cursor, 50);
    },
    null,
    employee,
  );
  assert.equal(empty.total, null);
  assert.equal(empty.nextCursor, cursor);
  assert.equal(empty.items.length, 0);
  const inbox = await notifications().load(
    async () => ({
      ...page([
        {
          id: other,
          type: "bug_report.commented",
          target_type: "bug_report",
          target_id: target,
          created_at: instant,
          read_at: null,
          payload: { url: "https://private.invalid" },
        },
      ]),
      unread: 1,
    }),
    null,
    employee,
  );
  for (const route of [list.items[0].link, inbox.items[0].link]) {
    const detail = await route.load(
      async (path) => {
        assert.equal(path, `/bug_reports/${target}`);
        return report;
      },
      null,
      employee,
    );
    assert.match(JSON.stringify(detail), /frame.png/);
    assert.match(JSON.stringify(detail), /已核对/);
    noLeaks(detail);
    await assert.rejects(
      route.load(async () => ({ ...report, reporter_id: other }), null, employee),
      { status: 403 },
    );
    await assert.rejects(
      route.load(async () => ({ ...report, id: other }), null, employee),
      /编号/,
    );
    await assert.rejects(
      route.load(
        async () => ({ ...report, comments: [{ ...report.comments[0], bug_report_id: other }] }),
        null,
        employee,
      ),
      /评论/,
    );
  }
  await assert.rejects(
    reports(true).load(async () => page([{ ...report, reporter_id: other }]), null, admin),
    { status: 403 },
  );
});

test("my feedback groups open and closed reports on each page without folding in fixes or changing row status", async () => {
  const states = ["new", "triaged", "in_progress", "fixed", "wont_fix", "duplicate", "unknown"];
  const items = states.map((status, i) => ({
    ...report,
    id: `00000000-0000-4000-a000-00000000001${i}`,
    display_id: `B-${i}`,
    status,
  }));
  const list = await reports(true).load(async () => page(items, cursor, 30), null, employee);
  for (const [label, expected] of [
    ["处理中", ["新提交", "已确认", "处理中"]],
    ["已修复", ["已修复"]],
    ["已关闭", ["不修复", "重复"]],
  ]) {
    const route = option(list, label);
    const result = await route.load(
      async (path) => {
        const query = url(path, "/bug_reports/mine");
        assert.equal(query.has("status"), false);
        assert.equal(query.get("cursor"), cursor);
        return page(items, null, 30);
      },
      cursor,
      employee,
    );
    assert.deepEqual(
      result.items.map((row) => row.values.status),
      expected,
    );
    assert.equal(result.total, null);
    assert.match(result.summary, /本页/);
  }
  const search = option(list, "已关闭").search;
  assert.match(search.label, /本页/);
  const filtered = await search.apply("B-5").load(async () => page(items), null, employee);
  assert.deepEqual(
    filtered.items.map((row) => row.values.status),
    ["重复"],
  );
  await assert.rejects(
    search.apply("B-5").load(async () => page([{ ...report, reporter_id: other }]), null, admin),
    { status: 403 },
  );
});

test("triage filters use the management endpoint; a retained admin link is denied after demotion", async () => {
  const list = await reports(false, { status: "in_progress", severity: "high" }).load(
    async (path) => {
      const q = url(path, "/bug_reports");
      assert.equal(q.get("severity"), "high");
      assert.equal(q.get("status"), "in_progress");
      assert.equal(q.get("cursor"), cursor);
      return page([report]);
    },
    cursor,
    project,
  );
  const triage = await option(list, "已确认").load(
    async (path) => {
      const q = url(path, "/bug_reports");
      assert.equal(q.get("status"), "triaged");
      assert.equal(q.get("severity"), "high");
      return page([{ ...report, status: "triaged" }], cursor, 25);
    },
    null,
    project,
  );
  assert.equal(triage.total, 25);
  assert.equal(triage.items[0].values.status, "已确认");
  await assert.rejects(list.items[0].link.load(forbidden, null, employee), { status: 403 });
});
