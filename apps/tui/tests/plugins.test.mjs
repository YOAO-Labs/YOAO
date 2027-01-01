import assert from "node:assert/strict";
import test from "node:test";
import { pluginInstances, plugins } from "../src/features/plugins.ts";
import { HttpFailure } from "../src/runtime/session.ts";

const root = { role: "super_admin", edition: "team" };
const manager = { role: "project_admin", edition: "team" };
const member = { role: "employee", edition: "team" };
const viewer = { role: "viewer", edition: "personal" };
const installation = "10000000-0000-4000-8000-000000000001";
const registry = "20000000-0000-4000-8000-000000000002";
const project = "30000000-0000-4000-8000-000000000003";
const other = "40000000-0000-4000-8000-000000000004";
const privateValue = "never-render-this";
const address = `https://${privateValue}.invalid/image?key=private`;
const hash = "a".repeat(64);
const stamp = "2026-09-24T02:12:37Z";
const denied = new HttpFailure(403, "无权查看");
const workbenchPath = "/workbench-plugins/installations";
const workbench = {
  installation_id: installation,
  plugin_id: "acme.counter",
  version: "1.2.3",
  display_name: "计数面板",
  publisher: "面板团队",
  source_tier: "third_party",
  status: "active",
  revision: 3,
  manifest_json: { protocol_version: "yoao-workbench/v1", ui: { privateValue } },
  manifest_sha256: hash,
  bundle_sha256: hash,
  publisher_verified: false,
  install_target: "web",
  install_source: "offline_bundle",
  permissions_json: { privateValue },
  icon_url: address,
  project_bindings: [{ installation_id: installation, project_id: project, enabled: true }],
};

function reader(data) {
  return async (path, body) => {
    assert.equal(body, undefined);
    assert.ok(Object.hasOwn(data, path), `Unexpected request: ${path}`);
    if (data[path] instanceof Error) throw data[path];
    return data[path];
  };
}
function row(page, id) {
  const hit = page.items.find((item) => item.id === id);
  assert.ok(hit, `Missing ${id}`);
  return hit;
}
function choice(page, label) {
  const hit = page.choices.find((item) => item.label === label);
  assert.ok(hit, `Missing filter: ${label}`);
  return hit.link;
}
function field(item, label) {
  const value = item.facts.find((f) => f.label === label);
  assert.ok(value, `Missing fact: ${label}`);
  return value.value;
}
async function load(route, data, actor, access) {
  const page = await route.load(reader(data), null, actor, access);
  assert.doesNotMatch(
    JSON.stringify(page),
    /never-render-this|\\u001b|https?:\/\/|\/srv\/|cookie:/i,
  );
  return page;
}
async function forbidden(route, actor) {
  await assert.rejects(load(route, {}, actor), (e) => e instanceof HttpFailure && e.status === 403);
}
async function marketRoute(name, actor = member) {
  return row(await load(plugins(), {}, actor), name).link;
}
async function instanceRoute(name, actor = manager) {
  return row(await load(pluginInstances(), {}, actor), name).link;
}

const manifest = {
  catalog_id: "yoao.detect",
  display_name: "运单识别",
  category: "inference",
  extension_point: "inference",
  scope_tier: "project",
  version: "2.1",
  publisher: "示例团队",
  license: "MIT",
  capabilities: ["detection"],
  summary: `\u001b[31m令牌 Authorization: Bearer ${privateValue}`,
  icon_url: address,
  repo_path: privateValue,
  entrypoint: [privateValue],
  raw_manifest_json: privateValue,
  readme_markdown: privateValue,
  artifact: address,
  source_url: address,
  match_plugin_ids: ["detect"],
  models: ["apple"],
  commit_sha: "abcdef0123456789",
  files: [
    {
      role_label: "清单",
      path: privateValue,
      status: "valid",
      required: true,
      size_bytes: 246,
      detail: privateValue,
    },
  ],
  target_artifacts: [
    {
      device: "cpu",
      arch: "x64",
      extras: ["cpu"],
      system_dependencies: ["ffmpeg"],
      entrypoint: [privateValue],
      weights: [
        {
          id: "tiny",
          path: privateValue,
          auth_scope: privateValue,
          size_bytes: 123,
          license: "MIT",
        },
      ],
    },
  ],
};
const custom = {
  id: other,
  display_name: "手工格式",
  catalog_id: "custom.format",
  runtime_format_id: "local-format",
  extension_point: "format_adapter",
  version: "1.1",
  publisher: "第三方团队",
  license: "MIT",
  revision: 7,
  source_type: "manual",
  created_at: stamp,
  updated_at: stamp,
  projected_manifest: {
    headers: privateValue,
    extension: { media_types: ["video"], command: privateValue },
  },
  has_valid_manifest: true,
  install_eligible: false,
};
const detector = {
  extension_point: "inference",
  plugin_id: "detect",
  display_name: "识别服务",
  status: "disabled",
  version: "1",
  source_tier: "official",
  capabilities: ["detection"],
  description: `/srv/${privateValue}`,
};
const builtin = {
  extension_point: "format_adapter",
  plugin_id: "yolo",
  display_name: "YOLO",
  status: "active",
  version: "1",
  source_tier: "builtin",
  media_types: ["image"],
  capabilities: ["export"],
  can_disable: false,
  required_by: ["training:ultralytics-yolo"],
  disable_blocker_reason: "在线学习依赖此格式，不可停用",
  variants: [
    { format_id: "yolo-v8", label: "检测", media_types: ["image"], capabilities: ["export"] },
  ],
};
const officialCache = {
  cached: true,
  ref: "main",
  commit_sha: "abcdef0123456789",
  synced_at: stamp,
  warnings: ["目录需要重新同步", `plugins/${privateValue}: 文件缺失`],
  items: [manifest],
  source_repo: address,
};
const catalog = {
  "/plugins/catalog": officialCache,
  "/plugins/custom-catalog": [custom],
  "/plugins/catalog-status": [
    detector,
    { ...detector, version: "2", status: "active" },
    { ...detector, extension_point: "trainer", status: "registered" },
    builtin,
    { ...builtin, source_tier: "third_party", plugin_id: "local-format" },
  ],
};

test("目录按扩展点与别名匹配，不丢弃同插件的多个版本；缓存不加载命令、路径和图像", async () => {
  const all = await marketRoute("插件目录", viewer);
  const page = await load(all, catalog, viewer);
  assert.equal(
    page.items.some((item) => item.id.startsWith("public:")),
    false,
  );
  assert.match(page.summary, /2026-09-24/);
  const lookup = await load(choice(page, "仅平台已启用").search.apply("示例团队"), catalog, viewer);
  assert.equal(lookup.total, 1);
  const item = row(lookup, "official:inference:yoao.detect");
  assert.equal(item.values.state, "已停用、已启用");
  const detail = await load(item.link, catalog, viewer);
  assert.equal(field(row(detail, "status:0"), "版本"), "1");
  assert.equal(field(row(detail, "status:1"), "版本"), "2");
  assert.equal(field(row(detail, "files"), "大小（字节）"), "246");
  assert.equal(field(row(detail, "target:0"), "系统依赖"), "ffmpeg");
  assert.equal(field(row(detail, "target:0"), "大小（字节）"), "123");
  assert.ok(!detail.items.some((item) => item.link));
  const links = await load(item.link, catalog, manager);
  await forbidden(row(links, "installed:0").link, viewer);
  await forbidden(row(links, "projects:0").link, member);
  const formats = await load(choice(page, "格式适配器"), catalog, member);
  const ext = await load(row(formats, "custom:format_adapter:custom.format").link, catalog, member);
  assert.equal(field(row(ext, "manifest"), "具备安装条件"), "否");
  assert.equal(field(row(ext, "manifest"), "适用媒体"), "video");
  assert.equal(field(row(ext, "status:0"), "插件 ID"), "local-format");
  const platform = await load(await marketRoute("平台插件状态"), catalog, root);
  const formatsOnly = await load(
    row(platform, "public:format_adapter:yolo").link,
    { "/plugins/catalog-status": [builtin] },
    root,
  );
  const status = row(formatsOnly, "status:0");
  assert.equal(field(status, "依赖方"), "training:ultralytics-yolo");
  assert.equal(field(status, "格式 ID"), "yolo-v8");
  assert.equal(field(status, "停用受限原因"), builtin.disable_blocker_reason);
  assert.ok(!formatsOnly.items.some((item) => item.link));
});

test("冷启动也有官方清单，缓存中的历史别名只替换同类条目，不将目录条目当作已部署实例", async () => {
  const route = await marketRoute("插件目录");
  const cold = {
    "/plugins/catalog": { cached: false, items: [] },
    "/plugins/catalog-status": [{ ...detector, plugin_id: "yoao.libreyolo", status: "active" }],
    "/plugins/custom-catalog": [],
  };
  const page = await load(route, cold, member);
  assert.equal(row(page, "official:inference:libreyolo").values.state, "已启用");
  assert.equal(row(page, "official:trainer:yoao.trainer.libreyolo").values.state, "未返回平台状态");
  assert.equal(field(row(page, "official:ui_theme:yoao.theme.github"), "依据"), "随包清单");
  const local = await load(row(page, "official:inference:libreyolo").link, cold, member);
  assert.match(local.summary, /随包清单/);
  assert.doesNotMatch(local.summary, /官方缓存/);
  const cached = await load(
    route,
    {
      ...cold,
      "/plugins/catalog": {
        ...officialCache,
        items: [
          {
            ...manifest,
            catalog_id: "yoao.libreyolo",
            display_name: "新版检测",
            match_plugin_ids: [],
          },
        ],
      },
    },
    member,
  );
  assert.equal(
    cached.items.some((item) => item.id === "official:inference:libreyolo"),
    false,
  );
  assert.equal(row(cached, "official:inference:yoao.libreyolo").values.name, "新版检测");
  assert.equal(
    row(cached, "official:trainer:yoao.trainer.libreyolo").values.name,
    "LibreYOLO 训练器",
  );
});

test("按需读取快照和个人偏好，区分未缓存、个人主题与平台启用状态", async () => {
  const info = await marketRoute("官方插件缓存");
  const cache = await load(info, { "/plugins/catalog": officialCache }, member);
  assert.match(JSON.stringify(cache), /目录需要重新同步/);
  const empty = await load(info, { "/plugins/catalog": { cached: false, items: [] } }, member);
  assert.match(JSON.stringify(empty), /无缓存/);
  const personal = await marketRoute("个人插件", viewer);
  const pref = await load(
    personal,
    {
      "/auth/me/preferences": {
        ui: {
          active_theme_plugin: "blue",
          installed_frontend_plugins: ["blue", "preset"],
          custom_url_plugins: [
            {
              plugin_id: "blue",
              display_name: "天蓝",
              description: `curl ${privateValue}`,
              tokens: { privateValue },
              source_url: address,
              base_appearance: "light",
            },
          ],
        },
        workbench: { privateValue },
      },
      "/notification-channels": {
        items: [
          {
            channel_id: "personal_ding",
            display_name: "钉钉",
            bound: true,
            status: "disabled",
            source_tier: "official",
            mode: "builtin_personal",
            enabled_event_count: 3,
            total_event_count: 10,
            address: { privateValue },
            secret_hint: privateValue,
            secret_schema: { privateValue },
          },
          { channel_id: "other", bound: false },
        ],
      },
    },
    viewer,
  );
  assert.equal(pref.total, 3);
  assert.equal(row(pref, "theme:blue").values.state, "使用中");
  assert.equal(field(row(pref, "channel:personal_ding"), "已开启事件数"), "3");
  assert.equal(row(pref, "channel:personal_ding").values.state, "已停用");
});

const emptyEnabled = {
  [workbenchPath]: { installations: [] },
  "/plugins/catalog": { cached: false, items: [] },
  "/plugins/custom-catalog": [],
  "/plugins/catalog-status": [],
  "/auth/me/preferences": { ui: {} },
  "/notification-channels": { items: [] },
};
const bound = {
  channel_id: "feishu_dm",
  display_name: "飞书私信",
  bound: true,
  mode: "builtin_org",
  source_tier: "official",
  status: "disabled",
  address: { url: address },
  secret_hint: privateValue,
};
const orphan = {
  ...bound,
  channel_id: "outside",
  display_name: "外部通知",
  source_tier: "third_party",
  description: `Authorization: ${privateValue}`,
};

test("已启用按账号与平台合并，绑定不代表平台启用；搜索和类型筛选保留去重总数", async () => {
  const route = await marketRoute("已启用", manager);
  const data = {
    ...catalog,
    [workbenchPath]: { installations: [] },
    "/auth/me/preferences": {
      ui: {
        active_theme_plugin: "yoao.theme.github",
        installed_frontend_plugins: [
          "yoao.theme.github",
          "yoao.theme.nord",
          "unknown",
          "yoao.preset.shortcuts-cvat",
          "yoao.preset.shortcuts-cvat",
        ],
        custom_url_plugins: [
          { plugin_id: "yoao.theme.github", display_name: "同名自定义主题", source_url: address },
        ],
      },
    },
    "/notification-channels": {
      items: [
        bound,
        { ...bound, channel_id: "yoao-feishu-dm" },
        { ...bound, channel_id: "dingtalk_dm", status: "active" },
        orphan,
        orphan,
        { ...bound, channel_id: "not-bound", bound: false },
      ],
    },
    "/plugins/catalog-status": [
      ...catalog["/plugins/catalog-status"],
      { ...detector, plugin_id: "yoao.detect", status: "active" },
      {
        ...detector,
        extension_point: "trainer",
        plugin_id: "libreyolo-trainer",
        status: "enabled",
      },
      { ...detector, extension_point: "notification_channel", plugin_id: "feishu_dm" },
      {
        ...detector,
        extension_point: "notification_channel",
        plugin_id: "dingtalk_dm",
        status: "active",
      },
      { ...builtin, plugin_id: "labelme-json" },
    ],
  };
  const page = await load(route, data, manager);
  assert.equal(page.total, 7);
  assert.equal(row(page, "official:ui_theme:yoao.theme.github").values.name, "GitHub");
  assert.equal(
    row(page, "official:workbench_preset:yoao.preset.shortcuts-cvat").values.state,
    "不适用",
  );
  assert.equal(row(page, "official:trainer:yoao.trainer.libreyolo").values.state, "已启用");
  assert.equal(row(page, "custom:format_adapter:custom.format").values.reason, "平台已启用");
  const feishu = row(page, "official:notification_channel:yoao-feishu-dm");
  assert.equal(feishu.values.reason, "个人已绑定");
  assert.equal(feishu.values.state, "已停用");
  assert.match(field(feishu, "绑定渠道 ID"), /feishu_dm/);
  assert.equal(row(page, "official:notification_channel:yoao-dingtalk-dm").values.state, "已启用");
  assert.equal(row(page, "channel:outside").values.state, "已停用");
  const filtered = await load(choice(page, "通知渠道").search.apply("outside"), data, viewer);
  assert.equal(filtered.total, 1);
  assert.match(filtered.counts, /已启用 7 · 匹配 1/);
  assert.equal(row(filtered, "channel:outside").values.name, "外部通知");
  await forbidden(choice(page, "通知渠道"), { role: "unknown" });
});

test("当前自定义主题优先于同名平台自定义目录，未选用的主题和失效偏好不计入", async () => {
  const route = await marketRoute("已启用");
  const data = {
    ...emptyEnabled,
    ...catalog,
    "/auth/me/preferences": {
      ui: {
        active_theme_plugin: "Custom.Format",
        custom_url_plugins: [
          {
            plugin_id: "Custom.Format",
            display_name: "个人外观",
            description: `curl ${privateValue}`,
            source_url: address,
            tokens: { privateValue },
          },
          { plugin_id: "another", display_name: "其他外观" },
        ],
      },
    },
  };
  const page = await load(route, data, member);
  assert.equal(page.total, 1);
  assert.equal(row(page, "theme:Custom.Format").values.name, "个人外观");
  const stale = await load(
    route,
    { ...emptyEnabled, "/auth/me/preferences": { ui: { active_theme_plugin: "unknown" } } },
    member,
  );
  assert.equal(stale.total, 0);
  assert.match(stale.counts, /已启用 0/);
});

test("启用来源受限或暂不可用不当作零，身份失效和异常响应仍报错", async () => {
  const route = await marketRoute("已启用");
  const data = {
    ...emptyEnabled,
    "/auth/me/preferences": denied,
    "/notification-channels": new HttpFailure(503, privateValue),
  };
  const partial = await load(route, data, member);
  assert.equal(partial.total, null);
  assert.match(partial.summary, /个人偏好无查看权限/);
  assert.match(partial.summary, /渠道绑定读取失败/);
  assert.match(partial.counts, /总数未知/);
  const expired = new HttpFailure(401, "需要重新登录");
  await assert.rejects(
    load(route, { ...data, "/auth/me/preferences": expired }, viewer),
    (e) => e === expired,
  );
  await assert.rejects(
    load(route, { ...emptyEnabled, "/notification-channels": { items: [{ bound: 1 }] } }, viewer),
    /格式/,
  );
});

test("返回不一致的目录 ID、恶意标识、异常列表和 403 不会伪装成空结果", async () => {
  const route = await marketRoute("插件目录");
  const existing = await load(route, catalog, member);
  const entry = row(existing, "custom:format_adapter:custom.format");
  await assert.rejects(
    load(
      entry.link,
      { ...catalog, "/plugins/custom-catalog": [{ ...custom, id: installation }] },
      member,
    ),
    /标识已变化/,
  );
  for (const change of [
    { "/plugins/custom-catalog": denied },
    { "/plugins/catalog-status": { items: [] } },
    { "/plugins/catalog": { cached: true } },
    {
      "/plugins/catalog": {
        ...officialCache,
        items: [{ ...manifest, match_plugin_ids: [`ak_${privateValue}`] }],
      },
    },
    { "/plugins/catalog-status": [{ ...detector, plugin_id: `../${privateValue}` }] },
  ])
    await assert.rejects(load(route, { ...catalog, ...change }, member), (e) =>
      change["/plugins/custom-catalog"] ? e === denied : /格式|标识/.test(e.message),
    );
  await forbidden(plugins(), { role: "unknown" });
  await forbidden(route.search.apply("x"), { role: "unknown" });
});

const manageable = {
  ...detector,
  instance_id: installation,
  execution_mode: "container",
  revision: 4,
  can_start: false,
  start_blocker_reason: "等待审批模型权重资产清单",
  requires_host_runner: true,
  runner_available: false,
  secret: privateValue,
};
const manageableData = {
  [workbenchPath]: { installations: [] },
  "/plugins/instances": [
    manageable,
    { ...builtin, execution_mode: "builtin" },
    {
      ...manageable,
      extension_point: "trainer",
      plugin_id: "demo",
      instance_id: "demo",
      status: "qualified",
      start_blocker_reason: `Authorization: ${privateValue}`,
    },
  ],
};
const projects = {
  edition: "team",
  items: [
    {
      id: project,
      name: "水稻",
      data_type: "image",
      compatible: true,
      already_enabled: true,
      explicitly_disabled: false,
    },
    {
      id: other,
      name: "缺陷",
      data_type: "video",
      compatible: false,
      incompatible_reason: "不支持视频",
      already_enabled: false,
      explicitly_disabled: true,
    },
  ],
};

test("可管理实例不暴露敏感字段，管理角色和版本按每层入口重验", async () => {
  for (const actor of [member, viewer]) {
    const market = await load(plugins(), {}, actor);
    assert.ok(!market.items.some((i) => i.id === "插件实例"));
    await forbidden(pluginInstances(), actor);
  }
  const hub = await load(pluginInstances(), {}, manager);
  assert.ok(!hub.items.some((i) => i.id === "平台实例治理"));
  const route = await instanceRoute("可管理插件实例");
  const page = await load(route, manageableData, manager);
  assert.equal(page.total, 2);
  const filter = choice(page, "推理服务").search.apply("detection");
  const hits = await load(filter, manageableData, { ...manager, edition: "personal" });
  assert.equal(hits.total, 1);
  const item = row(hits, `inference:${installation}`);
  assert.equal(field(item, "启动受限原因"), manageable.start_blocker_reason);
  assert.equal(field(item, "部署器在线且已纳管"), "否");
  await forbidden(filter, viewer);
  await forbidden(item.link, member);
  await assert.rejects(
    load(
      route,
      { ...manageableData, "/plugins/instances": [{ ...manageable, instance_id: address }] },
      manager,
    ),
    /ID 无效/,
  );
  await assert.rejects(
    load(route, { ...manageableData, "/plugins/instances": denied }, manager),
    (e) => e === denied,
  );
});

test("按推理插件查项目时保留查询范围，项目面板需要当前项目权限且只读声明", async () => {
  const list = await load(await instanceRoute("可管理插件实例"), manageableData, manager);
  const scoped = row(list, `inference:${installation}`).link;
  const data = { "/plugins/manageable-projects?plugin_id=detect": projects };
  const page = await load(scoped, data, manager);
  assert.match(page.summary, /首个活跃实例/);
  assert.match(page.counts, /已启用 1 · 不兼容 1/);
  const result = await load(choice(page, "显式停用").search.apply("缺陷"), data, manager);
  assert.equal(result.total, 1);
  assert.equal(field(row(result, other), "不兼容原因"), "不支持视频");
  const unscoped = await load(
    await instanceRoute("可管理项目"),
    { "/plugins/manageable-projects": projects },
    manager,
  );
  assert.ok(!Object.hasOwn(row(unscoped, project).values, "enabled"));
  const panels = row(page, project).link;
  assert.equal(panels.projectId, project);
  const access = { projectId: project, isManager: true, capabilities: ["project.manage"] };
  const panel = {
    installation_id: installation,
    installation_revision: 4,
    plugin_id: "detect",
    plugin_display_name: "检测",
    panel_id: "counter",
    title: "数量",
    contexts: ["annotate:image"],
    methods: ["get"],
    proposal_methods: ["propose"],
    rpc_methods: [
      {
        name: "get",
        read_only: true,
        timeout_ms: 750,
        input_schema: { privateValue },
        output_kind: "ui_view",
      },
    ],
    icon_url: address,
  };
  const sandbox = {
    ...panel,
    extension_point: "workbench",
    installation_id: other,
    renderer: "webview",
    rpc_methods: undefined,
    sandbox: { script_url: address, privateValue },
  };
  const view = await load(
    panels,
    { [`/projects/${project}/plugin-ui/panels`]: { panels: [panel, sandbox] } },
    manager,
    access,
  );
  assert.equal(field(row(view, `${installation}:counter`), "超时（毫秒）"), "750");
  assert.equal(field(row(view, `${installation}:counter`), "提案方法"), "propose");
  assert.equal(field(row(view, `${other}:counter`), "扩展点"), "工作台插件");
  assert.deepEqual(row(view, "project").link, { kind: "project", projectId: project });
  for (const a of [undefined, { ...access, projectId: other }, { ...access, capabilities: [] }])
    await assert.rejects(load(panels, {}, manager, a), (e) => e.status === 403);
  await forbidden(panels, member);
  await assert.rejects(
    load(
      scoped,
      {
        "/plugins/manageable-projects?plugin_id=detect": {
          edition: "team",
          items: [{ ...projects.items[0], id: "bad" }],
        },
      },
      manager,
    ),
    /ID 无效/,
  );
});

const adminPath = "/admin/ml-integrations/plugins/installations";
const installed = {
  registry_id: registry,
  installation: {
    installation_id: installation,
    status: "disabled",
    execution_mode: "container",
    revision: 4,
    source_tier: "official",
    desired_state: "running",
    intent_revision: 11,
    owner_node_id: other,
    resource: { logical_device: "cuda:0" },
    manifest: {
      plugin_id: "detect",
      display_name: "检测实例",
      version: "2.1",
      resource: { device: "cuda", gpu_memory_mb: 2304 },
      capabilities: ["detection"],
      publisher: "团队甲",
      asset_manifest_sha256: hash,
      protocol_version: "yoao-inference/v2",
      models: [
        {
          id: "apple",
          task: "detect",
          supported_inputs: ["image"],
          supported_prompts: [],
          supported_geometric_outputs: ["bbox"],
          is_interactive: false,
        },
      ],
      entrypoint: [privateValue],
      artifact: address,
      allowed_asset_sources: [address],
      ui: {
        panels: [{ id: "test", title: "计数" }],
        rpc_methods: [{ name: "get", read_only: true, input_schema: { privateValue } }],
      },
    },
  },
};
const adminData = {
  [workbenchPath]: { installations: [workbench] },
  [adminPath]: [installed],
  "/admin/trainer-plugins?include_retired=true": [
    {
      plugin_id: "train",
      display_name: "训练",
      status: "registered",
      execution_mode: "local_process",
      framework_id: "demo",
      source_tier: "third_party",
      revision: 8,
      capabilities_snapshot: { supported_tasks: ["detect"], architectures: [{ privateValue }] },
      qualification_report: { privateValue },
      entrypoint: [privateValue],
    },
  ],
  "/admin/format-adapters?include_retired=true": [
    { source_tier: "builtin" },
    {
      ...builtin,
      format_id: "old",
      source_tier: "third_party",
      revision: 2,
      status: "retired",
      artifact_path: privateValue,
    },
  ],
  "/admin/notification-channels?include_retired=true": {
    items: [
      {
        channel_id: "ding",
        display_name: "钉钉",
        status: "disabled",
        revision: 3,
        mode: "builtin_org",
        source_tier: "official",
        rate_limit_per_minute: 60,
        consecutive_auth_errors: 2,
        has_config: true,
        config_hint: privateValue,
        config_schema: { privateValue },
      },
    ],
  },
};

test("市场按首条匹配状态判断，平台保留全部版本；仅超级管理员可读取后端运行实例补充状态", async () => {
  const route = await marketRoute("已启用", root);
  const data = {
    ...emptyEnabled,
    ...catalog,
    "/plugins/catalog-status": [
      detector,
      { ...detector, version: "2", status: "active" },
      { ...detector, plugin_id: manifest.catalog_id, status: "active" },
    ],
  };
  for (const actor of [member, manager, viewer]) {
    const page = await load(route, data, actor);
    assert.equal(page.total, 0);
  }
  const normal = await load(await marketRoute("插件目录"), data, root);
  const active = await load(choice(normal, "仅平台已启用"), data, root);
  assert.equal(row(active, "official:inference:yoao.detect").values.state, "已停用、已启用");
  const installations = {
    ...data,
    [adminPath]: [
      installed,
      {
        ...installed,
        installation: { ...installed.installation, installation_id: other, status: "active" },
      },
    ],
    "/admin/trainer-plugins": [
      { plugin_id: "libreyolo-trainer", status: "enabled" },
      { plugin_id: "ultralytics-trainer", status: "retired" },
    ],
    "/admin/format-adapters": [
      { format_id: "labelme-json", source_tier: "builtin", status: "active" },
      { format_id: "local-format", source_tier: "third_party", status: "active" },
    ],
    "/admin/notification-channels": {
      items: [
        { channel_id: "feishu_dm", status: "active", config_hint: privateValue },
        { channel_id: "unknown", status: "active" },
      ],
    },
  };
  const page = await load(route, installations, root);
  assert.equal(page.total, 4);
  for (const id of [
    "official:inference:yoao.detect",
    "official:trainer:yoao.trainer.libreyolo",
    "custom:format_adapter:custom.format",
    "official:notification_channel:yoao-feishu-dm",
  ])
    assert.equal(row(page, id).values.reason, "实例已启用");
  assert.equal(row(page, "custom:format_adapter:custom.format").values.state, "未返回平台状态");
  const partial = await load(route, { ...installations, [adminPath]: denied }, root);
  assert.equal(partial.total, null);
  assert.match(partial.summary, /推理服务实例无查看权限/);
  assert.match(partial.counts, /已确认 3/);
  const scoped = await load(
    route,
    {
      ...installations,
      "/plugins/catalog-status": [
        { ...detector, plugin_id: "yoao.detect", status: "active" },
        detector,
      ],
      [adminPath]: [installed],
    },
    root,
  );
  assert.equal(row(scoped, "official:inference:yoao.detect").values.reason, "平台已启用");
  const resolved = await load(
    route,
    {
      ...installations,
      "/plugins/custom-catalog": [],
      "/plugins/catalog-status": [
        { ...builtin, source_tier: "official", plugin_id: "labelme-json" },
      ],
      "/admin/format-adapters": new Error("不应再读取已确认的格式实例"),
    },
    root,
  );
  assert.equal(
    row(resolved, "official:format_adapter:yoao.format.labelme-json").values.reason,
    "平台已启用",
  );
});

test("工作台插件区分目录来源、个人预设和实际安装，按角色读取实例并按插件统计启用数", async () => {
  const source = {
    ...custom,
    extension_point: "workbench",
    catalog_id: "custom.counter",
    manifest_plugin_id: workbench.plugin_id,
    runtime_format_id: null,
    display_name: "计数插件来源",
  };
  const data = {
    ...catalog,
    "/plugins/custom-catalog": [source],
    "/plugins/catalog-status": [],
    "/auth/me/preferences": {
      ui: { installed_frontend_plugins: [source.catalog_id, "yoao.preset.shortcuts-cvat"] },
    },
    "/notification-channels": { items: [] },
  };
  const directory = await marketRoute("插件目录");
  const publicPage = await load(directory, data, member);
  const category = choice(publicPage, "工作台插件");
  const sources = await load(category, data, member);
  assert.equal(sources.total, 1);
  const preview = row(sources, "custom:workbench:custom.counter");
  assert.equal(preview.values.state, "未返回平台状态");
  assert.ok(!(await load(preview.link, data, member)).items.some((item) => item.link));
  const enabled = await marketRoute("已启用");
  const personal = await load(enabled, data, member);
  assert.deepEqual(
    personal.items.map((item) => item.id),
    ["official:workbench_preset:yoao.preset.shortcuts-cvat"],
  );

  const installed = { [workbenchPath]: { installations: [workbench] } };
  const page = await load(category, { ...data, ...installed }, manager);
  assert.equal(page.total, 2);
  assert.equal(row(page, `workbench:${installation}`).values.state, "已启用");
  const lookup = row(await load(preview.link, data, manager), "installations").link;
  const matches = await load(lookup, installed, manager);
  assert.equal(row(matches, `workbench:${installation}`).values.mode, "工作台沙箱");
  await forbidden(lookup, member);
  const status = {
    ...detector,
    extension_point: "workbench",
    plugin_id: workbench.plugin_id,
    status: "active",
  };
  const published = { ...data, "/plugins/catalog-status": [status] };
  const active = await load(enabled, published, viewer);
  assert.equal(row(active, preview.id).values.reason, "平台已启用");
  const managerPage = await load(enabled, { ...published, ...installed }, manager);
  assert.equal(managerPage.total, 2);
  assert.equal(row(managerPage, `workbench:${installation}`).values.reason, "实例已启用");
  const disabled = await load(
    enabled,
    { ...data, [workbenchPath]: { installations: [{ ...workbench, status: "disabled" }] } },
    manager,
  );
  assert.deepEqual(
    disabled.items.map((item) => item.id),
    ["official:workbench_preset:yoao.preset.shortcuts-cvat"],
  );
  const partial = await load(enabled, { ...data, [workbenchPath]: denied }, manager);
  assert.equal(partial.total, null);
  assert.match(partial.summary, /工作台插件实例无查看权限/);
});

test("工作台安装按 UUID 读取，绑定归属及详情身份必须一致，不提供启动或推理操作", async () => {
  const route = await instanceRoute("可管理插件实例");
  const projection = {
    ...manageable,
    extension_point: "workbench",
    plugin_id: workbench.plugin_id,
  };
  const data = {
    "/plugins/instances": [projection],
    [workbenchPath]: { installations: [workbench] },
  };
  const page = await load(route, data, manager);
  assert.equal(page.total, 1);
  const item = row(page, `workbench:${installation}`);
  assert.equal(field(item, "项目 ID"), project);
  assert.equal(field(item, "绑定已启用"), "是");
  assert.ok(!item.facts.some((fact) => fact.label === "允许启动"));
  await forbidden(item.link, viewer);
  const key = `${workbenchPath}/${installation}`;
  const detail = await load(item.link, { [key]: workbench }, manager);
  assert.ok(!detail.items.some((entry) => entry.link));
  assert.equal(field(row(detail, "gate"), "发布方已验证"), "否");
  await assert.rejects(
    load(item.link, { [key]: { ...workbench, plugin_id: "other" } }, manager),
    /实例详情/,
  );
  const restricted = await load(
    route,
    {
      "/plugins/instances": [{ ...projection, instance_id: projection.plugin_id }],
      [workbenchPath]: denied,
    },
    manager,
  );
  assert.equal(restricted.total, null);
  assert.equal(row(restricted, `workbench:${projection.plugin_id}`).link, undefined);
  const filtered = choice(page, "工作台插件");
  for (const invalid of [
    { installation_id: address },
    { project_bindings: [{ installation_id: other, project_id: project, enabled: true }] },
    { status: "prepared" },
  ]) {
    await assert.rejects(
      load(
        filtered,
        { [workbenchPath]: { installations: [{ ...workbench, ...invalid }] } },
        manager,
      ),
      /ID 无效|格式/,
    );
  }
  await assert.rejects(load(filtered, { [workbenchPath]: denied }, manager), (e) => e === denied);
});

test("超级管理员治理表按运行方式、状态、协议搜索，旧列表和旧详情不能绕过角色", async () => {
  const route = await instanceRoute("平台实例治理", root);
  const page = await load(route, adminData, root);
  assert.deepEqual(
    page.items.map((i) => i.id),
    [
      `inference:${installation}`,
      "trainer:train",
      "notification_channel:ding",
      `workbench:${installation}`,
    ],
  );
  assert.match(row(page, "notification_channel:ding").values.gate, /连续鉴权失败 2 次/);
  assert.equal(field(row(page, "trainer:train"), "架构数"), "1");
  const retired = await load(choice(page, "包含已退役"), adminData, root);
  assert.equal(field(row(retired, "format_adapter:old"), "允许停用"), "否");
  const containers = await load(
    choice(page, "受管容器").search.apply("yoao-inference/v2"),
    adminData,
    root,
  );
  assert.equal(containers.total, 1);
  const detail = row(containers, `inference:${installation}`).link;
  await forbidden(detail, manager);
  await forbidden(route, manager);
  await forbidden(choice(page, "待门禁核验").search.apply("训练"), manager);
  const key = `${adminPath}/${installation}`;
  await assert.rejects(
    load(detail, { [key]: { ...installed, registry_id: other } }, root),
    /实例详情/,
  );
  await assert.rejects(
    load(
      detail,
      {
        [key]: {
          ...installed,
          installation: { ...installed.installation, installation_id: other },
        },
      },
      root,
    ),
    /实例详情/,
  );
  await assert.rejects(
    load(route, { ...adminData, [adminPath]: denied }, root),
    (e) => e === denied,
  );
});

test("按注册实例定位项目与 D3，资产审批校验版本和摘要，不把权重路径、参数或设备凭据带到下层", async () => {
  const page = await load(await instanceRoute("平台实例治理", root), adminData, root);
  const key = `${adminPath}/${installation}`;
  const detail = await load(
    row(page, `inference:${installation}`).link,
    { [key]: installed },
    root,
  );
  assert.deepEqual(row(detail, "device").link, { kind: "instance", id: registry });
  assert.equal(field(row(detail, "device"), "显存要求（MB）"), "2304");
  assert.equal(field(row(detail, "panel:0"), "标题"), "计数");
  const eligibility = row(detail, "eligibility").link;
  const checks = await load(eligibility, manageableData, root);
  assert.equal(checks.total, 1);
  await forbidden(eligibility, manager);
  const impact = row(detail, "impact").link;
  const impactPage = await load(
    impact,
    { [`/plugins/manageable-projects?registry_id=${registry}`]: projects },
    root,
  );
  await forbidden(impact, manager);
  await forbidden(choice(impactPage, "已启用"), manager);
  const route = row(detail, "approval").link;
  const variant = { model_id: "apple", variants: { size: "tiny", token: privateValue } };
  const descriptor = {
    plugin_id: "detect",
    plugin_version: "2.1",
    asset_manifest_sha256: hash,
    selections: [
      {
        ...variant,
        asset_free: false,
        assets: [{ path: privateValue, sha256: hash, size_bytes: 12 }],
      },
      { model_id: "apple", variants: { size: "big" }, asset_free: true, assets: [] },
    ],
  };
  const state = {
    revision: 2,
    decision: {
      expected_installation_revision: 4,
      descriptor,
      approved: [variant],
      inventory: [privateValue],
    },
  };
  const result = await load(route, { [`${key}/assets`]: state }, root);
  assert.equal(row(result, "selection:0").values.state, "已批准");
  assert.equal(row(result, "selection:1").values.state, "未批准");
  assert.equal(row(result, "selection:0").values.bytes, 12);
  await forbidden(route, manager);
  await assert.rejects(
    load(
      route,
      {
        [`${key}/assets`]: {
          ...state,
          decision: { ...state.decision, descriptor: { ...descriptor, plugin_id: "other" } },
        },
      },
      root,
    ),
    /资产清单/,
  );
});
