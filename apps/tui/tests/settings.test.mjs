import assert from "node:assert/strict";
import { test } from "node:test";
import { readDesk } from "../src/features/collaboration.ts";
import {
  apiKeys,
  notificationSettings,
  profile,
  systemSettings,
} from "../src/features/settings.ts";
import { HttpFailure } from "../src/runtime/session.ts";

const id = "10000000-0000-4000-8000-000000000001";
const keyId = "20000000-0000-4000-8000-000000000002";
const other = "30000000-0000-4000-8000-000000000003";
const actor = { id, role: "viewer", name: "小林", edition: "team" };
const root = { ...actor, role: "super_admin", edition: "personal" };
const manager = { ...actor, role: "project_admin" };
const at = "2026-04-09T13:23:59.224Z";
const scheduled = "2026-04-16T13:23:59+00:00";
const noRead = () => assert.fail("不应发起请求");
const read =
  (responses) =>
  async (path, ...args) => {
    assert.deepEqual(args, []);
    assert.ok(Object.hasOwn(responses, path), `未授权路径：${path}`);
    if (responses[path] instanceof Error) throw responses[path];
    return responses[path];
  };
const item = (page, name) => page.items.find((row) => row.values.name === name);
const fact = (row, name) => row.facts.find((f) => f.label === name)?.value;
const detail = (page, name) => page.items.find((row) => row.values.label === name)?.values.value;
const clean = (page) =>
  assert.doesNotMatch(JSON.stringify(page), /PRIVATE|ak_|https?:|Bearer|\/tmp\/|\u001b/i);
const denied = (route, who = manager) =>
  assert.rejects(readDesk(noRead, who, route), { status: 403 });

test("all four roles can inspect only their own current profile and its pending deactivation", async () => {
  for (const person of [actor, manager, root, { ...actor, role: "employee" }]) {
    const user = {
      ...person,
      email: "lin@example.org",
      group_name: "一组",
      avatar_ref: "upload:PRIVATE",
      created_at: at,
      password_admin_reset_at: at,
      deactivation_requested_at: at,
      deactivation_scheduled_at: scheduled,
      get preferences() {
        return assert.fail("不读取工作台配置");
      },
    };
    const page = await readDesk(read({ "/auth/me": user }), person, profile());
    assert.equal(detail(page, "邮箱"), user.email);
    assert.equal(detail(page, "版本"), person.edition === "team" ? "团队版" : "个人版");
    assert.equal(detail(page, "数据组"), "一组");
    assert.equal(detail(page, "生效时间"), scheduled);
    assert.match(page.summary, /重置密码/);
    clean(page);
    for (const wrong of [
      { id: other },
      { id: "../PRIVATE" },
      { role: "retired" },
      { edition: "other" },
    ]) {
      await assert.rejects(
        readDesk(read({ "/auth/me": { ...person, ...wrong } }), person, profile()),
        /变化|无效/,
      );
    }
  }
  for (const route of [profile(), notificationSettings(), apiKeys()])
    await denied(route, { ...actor, role: "retired" });
});

test("personal API key metadata preserves unknown scope boundaries and revocation takes priority over expiry", async () => {
  const key = {
    id: keyId,
    name: "脚本",
    scopes: ["annotations:read", "datasets:write", "Bearer PRIVATE"],
    key_prefix: "ak_12345wxyz",
    created_at: at,
    last_used_at: null,
    revoked_at: null,
    expires_at: null,
  };
  const page = await readDesk(
    read({
      "/me/api-keys": [
        {
          ...key,
          get plaintext() {
            return assert.fail("不能读取明文");
          },
          key_hash: "PRIVATE",
        },
        {
          ...key,
          id,
          name: "维护 token=PRIVATE",
          scopes: ["*"],
          expires_at: "2001-05-01T00:00:00Z",
          key_prefix: "ak_PRIVATE_not_a_prefix",
        },
        {
          ...key,
          id: other,
          name: "https://PRIVATE",
          scopes: [],
          expires_at: "2001-05-01T00:00:00Z",
          revoked_at: at,
        },
      ],
    }),
    manager,
    apiKeys(),
  );
  assert.deepEqual(
    page.items.map((row) => row.values.status),
    ["有效", "已过期", "已吊销"],
  );
  assert.equal(page.items[0].values.expires, "永不过期");
  assert.match(fact(page.items[0], "权限范围"), /annotations:read.*datasets:write.*未识别/);
  assert.equal(fact(page.items[0], "前缀末四位"), "…wxyz");
  assert.equal(page.items[1].values.scope, "完全访问");
  assert.equal(fact(page.items[2], "吊销时间"), at);
  clean(page);
  for (const bad of [
    { items: [key] },
    [key, key],
    [{ ...key, id: "../PRIVATE" }],
    [{ ...key, expires_at: undefined }],
    [{ ...key, scopes: "*" }],
  ]) {
    await assert.rejects(readDesk(read({ "/me/api-keys": bad }), actor, apiKeys()), /格式|无效/);
  }
  await assert.rejects(
    readDesk(read({ "/me/api-keys": new HttpFailure(403, "密钥范围受限") }), actor, apiKeys()),
    { status: 403 },
  );
});

const channel = {
  display_name: "个人飞书",
  channel_id: "personal_feishu_webhook",
  mode: "builtin_personal",
  source_tier: "official",
  status: "active",
  bound: true,
  verified_at: at,
  has_secret: true,
  capabilities: ["deliver", "verify_address"],
  updated_at: at,
  locale: "zh-CN",
  enabled_event_count: 1,
  total_event_count: 2,
  address: { webhook: "https://PRIVATE" },
  secret_hint: "PRIVATE",
  secret_schema: { example: "PRIVATE" },
};
const task = {
  type: "task.rejected",
  in_app: true,
  toast: true,
  email: false,
  external_channels: { personal_feishu_webhook: true, dingtalk_dm: true, private_unknown: true },
};
const prefs = {
  "/notification-channels": {
    items: [
      {
        ...channel,
        get address() {
          return assert.fail("不读取地址");
        },
      },
      {
        ...channel,
        display_name: "钉钉",
        channel_id: "dingtalk_dm",
        mode: "builtin_org",
        status: "disabled",
      },
      { ...channel, display_name: "微信", channel_id: "wecom_dm", verified_at: null, bound: false },
    ],
  },
  "/notification-preferences": {
    items: [
      task,
      {
        type: "job.failed",
        in_app: false,
        email: false,
        toast: true,
        external_channels: { personal_feishu_webhook: false },
      },
      {
        type: "user.deactivation_requested",
        in_app: true,
        toast: false,
        email: true,
        external_channels: {},
      },
    ],
  },
};

test("only active account bindings are joined to preferences; subscribed event drill-down rechecks current access", async () => {
  const get = read(prefs);
  const page = await readDesk(get, actor, notificationSettings());
  assert.equal(page.items[0].values.subscription, "个人飞书");
  assert.equal(page.items[0].values.toast, "已开启");
  assert.equal(page.items[1].values.receive, "已关闭");
  assert.match(fact(page.items[1], "生效条件"), /不再保存/);
  assert.equal(page.items[2].values.subscription, "不支持外部投递");
  assert.doesNotMatch(JSON.stringify(page), /钉钉|微信/);
  const channels = await readDesk(get, actor, page.choices[0].link);
  assert.equal(channels.items[0].values.subscription, "1 / 2");
  assert.equal(fact(channels.items[0], "验证时间"), at);
  assert.equal(channels.items[1].values.status, "已停用");
  assert.equal(channels.items[2].values.status, "未绑定");
  assert.equal(channels.items[1].link, undefined);
  assert.equal(channels.items[2].link, undefined);
  const link = channels.items[0].link;
  const filtered = link.search.apply("TASK.REJECTED");
  const events = await readDesk(get, actor, filtered, channels);
  assert.equal(events.parent, channels);
  assert.deepEqual(
    events.items.map((row) => row.values.subscription),
    ["已开启"],
  );
  const reset = await readDesk(get, actor, filtered.search.apply(""));
  assert.equal(reset.items[1].values.subscription, "已关闭");
  for (const view of [page, channels, events]) {
    clean(view);
    await denied(view.route, { ...actor, role: "retired" });
  }
  await assert.rejects(
    readDesk(read({ ...prefs, "/notification-channels": { items: [] } }), actor, link),
    /绑定已变化/,
  );
  await assert.rejects(
    readDesk(
      read({ ...prefs, "/notification-channels": new HttpFailure(403, "无权") }),
      actor,
      link,
    ),
    { status: 403 },
  );
});

test("an unavailable external channel list leaves searchable preferences but no inferred bindings", async () => {
  const route = notificationSettings();
  const healthy = await readDesk(read(prefs), actor, route);
  const channels = await readDesk(read(prefs), actor, healthy.choices[0].link);
  for (const failure of [
    new HttpFailure(503, "PRIVATE"),
    new HttpFailure(403, "PRIVATE"),
    new Error("PRIVATE"),
  ]) {
    const get = read({ ...prefs, "/notification-channels": failure });
    const page = await readDesk(get, actor, route);
    assert.match(page.summary, /外部通知渠道/);
    if (failure instanceof HttpFailure)
      assert.match(page.summary, new RegExp(`HTTP ${failure.status}`));
    assert.match(page.counts, /未知/);
    assert.doesNotMatch(page.counts, /已绑定 0|已停用 0/);
    assert.equal(page.items[0].values.receive, "已开启");
    assert.equal(page.items[0].values.toast, "已开启");
    assert.equal(page.items[0].values.email, "已关闭");
    assert.equal(page.items[0].values.subscription, "未知");
    assert.match(fact(page.items[0], "订阅状态"), /未知/);
    assert.equal(page.items[2].values.subscription, "不支持外部投递");
    clean(page);
    const filtered = await readDesk(get, actor, route.search.apply("job.failed"));
    assert.deepEqual(
      filtered.items.map((row) => row.values.receive),
      ["已关闭"],
    );
    await assert.rejects(readDesk(get, actor, page.choices[0].link), failure);
    await assert.rejects(readDesk(get, actor, channels.items[0].link), failure);
  }
  const empty = await readDesk(
    read({ ...prefs, "/notification-channels": { items: [] } }),
    actor,
    route,
  );
  assert.equal(empty.items[0].values.subscription, "无可用绑定");
  assert.match(empty.counts, /已绑定 0/);
});

test("preference failures are fatal and either 401 invalidates the session even during another outage", async () => {
  const expired = new HttpFailure(401, "登录已过期");
  const outage = new HttpFailure(503, "暂不可用");
  for (const [preferences, channels, expected] of [
    [prefs["/notification-preferences"], expired, expired],
    [outage, expired, expired],
    [expired, outage, expired],
    [outage, prefs["/notification-channels"], outage],
  ]) {
    const get = read({
      "/notification-preferences": preferences,
      "/notification-channels": channels,
    });
    await assert.rejects(readDesk(get, actor, notificationSettings()), expected);
  }
  await assert.rejects(
    readDesk(
      read({ "/notification-preferences": {}, "/notification-channels": outage }),
      actor,
      notificationSettings(),
    ),
    /格式/,
  );
});

test("notification settings reject broken lists and never treat missing counts or subscriptions as zero", async () => {
  for (const bad of [
    null,
    { items: {} },
    { items: [channel, channel] },
    { items: [{ ...channel, channel_id: "ak_private" }] },
    { items: [{ ...channel, total_event_count: 0 }] },
  ]) {
    await assert.rejects(
      readDesk(read({ ...prefs, "/notification-channels": bad }), actor, notificationSettings()),
      /格式|无效/,
    );
  }
  const partial = read({
    "/notification-preferences": {
      items: [{ ...task, external_channels: undefined, email: undefined }],
    },
    "/notification-channels": {
      items: [{ ...channel, enabled_event_count: undefined, total_event_count: undefined }],
    },
  });
  const page = await readDesk(partial, actor, notificationSettings());
  assert.equal(page.items[0].values.subscription, "订阅信息不完整");
  assert.equal(page.items[0].values.email, "未返回");
  const channels = await readDesk(partial, actor, page.choices[0].link);
  assert.equal(channels.items[0].values.subscription, "— / —");
});

const meta = {
  source: "override",
  deployment_default: 10,
  value_type: "int",
  unit: "秒",
  effect: "模型健康检查超时",
  min_value: 1,
  max_value: 120,
  in_range: true,
  updated_at: at,
  updated_by: id,
};
const system = {
  version: `v1-${"f".repeat(64)}`,
  environment: "production",
  ml_health_timeout: 30,
  dataset_import_max_total_bytes: 2147483648,
  allow_open_registration: false,
  get frontend_base_url() {
    return assert.fail("不读取原始链接");
  },
  get smtp_password() {
    return assert.fail("不读取密码");
  },
  smtp: {
    configured: true,
    host: "smtp.example.org",
    port: 587,
    user: "PRIVATE",
    from_address: "mail@example.org",
    password_set: true,
  },
  metadata: {
    ml_health_timeout: meta,
    dataset_import_max_total_bytes: {
      ...meta,
      unit: "bytes",
      effect: "单次导入的字节预算",
      deployment_default: 1073741824,
      in_range: false,
    },
    allow_open_registration: {
      ...meta,
      source: "deployment",
      value_type: "bool",
      unit: null,
      deployment_default: false,
    },
    smtp_password: { ...meta, unit: null, value_type: "str", deployment_default: "PRIVATE" },
    smtp_user: { ...meta, unit: null, value_type: "str", deployment_default: "PRIVATE" },
    frontend_base_url: {
      ...meta,
      get deployment_default() {
        return assert.fail("不读取原始链接");
      },
    },
    PRIVATE: { ...meta, effect: "PRIVATE" },
  },
  runtime_baseline: [
    {
      key: "turnstile_secret_key_configured",
      group: "security",
      label: "人机验证密钥",
      value: false,
      description: "仅展示是否配置",
    },
    {
      key: "training_cpu_slots",
      group: "inference_training",
      label: "CPU 并发",
      unit: "槽位",
      value: 3,
      description: "可同时运行的训练数",
    },
    {
      key: "debug",
      group: "core",
      label: "调试模式",
      value: { token: "PRIVATE" },
      description: "Authorization: Bearer PRIVATE",
    },
    {
      key: "PRIVATE",
      group: "core",
      get value() {
        return assert.fail("不读取未知参数");
      },
    },
  ],
};
const systemRead = read({ "/settings/system": system });

test("advanced settings, including every section and filtered result, require super admin in either edition", async () => {
  for (const user of [manager, actor, { ...actor, role: "employee" }])
    await denied(systemSettings(), user);
  const menu = await readDesk(systemRead, root, systemSettings());
  for (const entry of menu.items) await denied(entry.link);
  const filtered = menu.route.search.apply("ml_health_timeout");
  await denied(filtered);
  const result = await readDesk(systemRead, { ...root, edition: "team" }, filtered, menu);
  const timeout = item(result, "ML 服务健康检查超时");
  assert.equal(timeout.values.current, "30 秒");
  assert.equal(fact(timeout, "部署默认"), "10 秒");
  assert.equal(fact(timeout, "上限"), "120 秒");
  assert.equal(fact(timeout, "更新时间"), at);
  assert.equal(result.parent, menu);
  for (const choice of result.choices) await denied(choice.link);
  const overridden = await readDesk(systemRead, root, item(menu, "已覆盖参数").link);
  assert.equal(item(overridden, "开放自助注册"), undefined);
  assert.equal(
    item(overridden, "单次连接器导入总量上限").values.current,
    "2 GiB（2147483648 字节）",
  );
  assert.match(item(overridden, "单次连接器导入总量上限").values.source, /超出范围/);
  const smtp = await readDesk(systemRead, root, item(menu, "SMTP 发信服务").link);
  assert.equal(item(smtp, "登录密码").values.current, "已设置");
  assert.equal(item(smtp, "服务器主机").values.current, "smtp.example.org");
  assert.equal(item(smtp, "端口").values.current, "587");
  const baseline = await readDesk(systemRead, root, item(menu, "部署基线").link);
  assert.equal(item(baseline, "人机验证密钥").values.current, "未配置");
  assert.equal(item(baseline, "调试模式").values.current, "[已隐藏]");
  const byEnv = await readDesk(systemRead, root, baseline.route.search.apply("TRAINING_CPU_SLOTS"));
  assert.deepEqual(
    byEnv.items.map((row) => row.values.current),
    ["3 槽位"],
  );
  for (const view of [menu, result, overridden, smtp, baseline, byEnv]) clean(view);
  for (const bad of [null, {}, { metadata: [], smtp: {} }]) {
    await assert.rejects(
      readDesk(read({ "/settings/system": bad }), root, systemSettings()),
      /格式/,
    );
  }
});

test("connector and strict plugin settings show approved networks without probing or leaking addresses", async () => {
  const menu = await readDesk(systemRead, root, systemSettings());
  const allowlist = item(menu, "连接器出网白名单").link;
  const plugin = item(menu, "插件运行状态").link;
  const hosts = await readDesk(
    read({
      "/storage-connections/allowlist": {
        entries: [".example.org", "10.0.0.0/8", "https://PRIVATE", "/tmp/PRIVATE"],
        source: "database",
      },
    }),
    root,
    allowlist,
  );
  assert.equal(hosts.items[0].values.kind, "域名后缀");
  assert.equal(hosts.items[1].values.kind, "网段");
  assert.match(hosts.summary, /数据库覆盖/);
  const readiness = {
    plugin_security_profile: "strict",
    training_enabled: false,
    training_heartbeat_timeout_seconds: 120,
    notification_channel_sweep_interval_seconds: 6,
    notification_channel_verify_rate_limit_per_minute: 3,
    trusted_internal_networks: ["10.1.0.0/16", "https://PRIVATE"],
  };
  const strict = await readDesk(read({ "/settings/plugins": { readiness } }), root, plugin);
  assert.match(detail(strict, "可信内网网段"), /10\.1\.0\.0\/16/);
  assert.equal(detail(strict, "地址验证限流"), "3 次/分钟");
  const ordinary = await readDesk(
    read({
      "/settings/plugins": { readiness: { ...readiness, plugin_security_profile: "default" } },
    }),
    root,
    plugin,
  );
  assert.equal(detail(ordinary, "可信内网网段"), undefined);
  for (const page of [hosts, strict, ordinary]) clean(page);
  await assert.rejects(
    readDesk(read({ "/settings/plugins": new HttpFailure(403, "无权") }), root, plugin),
    { status: 403 },
  );
});

test("maintenance job drill-down checks UUID, provider and authority; only public stage data survives", async () => {
  const menu = await readDesk(systemRead, root, systemSettings());
  const route = item(menu, "模型运维").link;
  const job = {
    id,
    provider: "sam3",
    deployment: "demo",
    status: "interrupted",
    phase: "checking",
    created_at: at,
    updated_at: at,
    error: "exec /tmp/PRIVATE",
    events: [
      {
        at,
        kind: "error",
        get message() {
          return assert.fail("不读取日志");
        },
      },
    ],
  };
  const status = {
    available: true,
    deployment: "demo",
    runner_id: keyId,
    services: [{ provider: "sam3", can_maintain: false, reason: "已有维护任务正在进行。" }],
    jobs: [job],
  };
  const path = "/admin/ml-backend-operations/status";
  const detailPath = `/admin/ml-backend-operations/jobs/${id}`;
  const get = read({ [path]: status, [detailPath]: job });
  const list = await readDesk(get, root, route);
  assert.equal(list.items[0].values.info, "已有维护任务正在进行");
  assert.equal(list.items[1].values.info, "检查容器");
  const link = list.items[1].link;
  const page = await readDesk(get, root, link, list);
  assert.equal(detail(page, "错误"), at);
  assert.match(detail(page, "原因"), /隐藏/);
  clean(page);
  await denied(link);
  for (const patch of [{ id: other }, { provider: "yolo" }]) {
    await assert.rejects(
      readDesk(read({ [detailPath]: { ...job, ...patch } }), root, link),
      /不符/,
    );
  }
  await assert.rejects(
    readDesk(read({ [path]: { ...status, jobs: [{ ...job, id: "../../PRIVATE" }] } }), root, route),
    /无效/,
  );
});
