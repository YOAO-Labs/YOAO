import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { readDesk } from "../src/features/collaboration.ts";
import { formats, trainers } from "../src/features/extensions.ts";
import { HttpFailure } from "../src/runtime/session.ts";

const user = "00000000-0000-4000-8000-000000000001";
const project = "00000000-0000-4000-8000-000000000002";
const id = "00000000-0000-4000-8000-000000000003";
const trialId = "00000000-0000-4000-8000-000000000004";
const installation = "00000000-0000-4000-8000-000000000005";
const now = "2026-12-29T09:40:05.572283Z";
const hash = "b".repeat(64);
const root = { id: user, role: "super_admin", edition: "team" };
const noRead = () => assert.fail("unexpected request");
const link = (page, title) => page.items.find((row) => row.values.name === title).link;
const choose = (page, label) => page.choices.find((choice) => choice.label.includes(label)).link;
const text = (content) => JSON.stringify(content);
const clean = (content) =>
  assert.doesNotMatch(
    text(content),
    /CANARY|Bearer|\u001b|\\u001b|\\u202e|\/private|https?:|python -m|command_line/,
  );
const read =
  (expected, data) =>
  async (...args) => {
    assert.deepEqual(args, [expected]);
    return data;
  };
const open = (route, request = noRead, actor = root, parent) =>
  readDesk(request, actor, route, parent);
const forbidden = async (...routes) => {
  for (const role of ["project_admin", "employee", "viewer", "unknown"]) {
    for (const route of routes)
      await assert.rejects(open(route, noRead, { ...root, role }), { status: 403 });
  }
};
const status = {
  extension_point: "format_adapter",
  plugin_id: "yolo",
  version: "2.0.0",
  display_name: "Ultralytics YOLO",
  description: "图像与视频分割",
  source_tier: "builtin",
  status: "active",
  capabilities: ["import", "export"],
  media_types: ["image", "video"],
  can_disable: false,
  required_by: ["training:ultralytics-yolo"],
  disable_blocker_reason: "在线学习依赖此格式，不可停用",
  homepage: "https://CANARY",
  variants: [
    {
      format_id: "yolo-frames-seg",
      label: "逐帧分割",
      media_types: ["video"],
      capabilities: ["export"],
    },
  ],
};
const adapter = {
  id,
  format_id: "labelme-json",
  installation_id: installation,
  plugin_id: "labelme.json",
  revision: 4,
  source_tier: "official",
  display_name: "LabelMe JSON",
  protocol_version: "yoao-format-adapter/stdio-v1",
  status: "active",
  media_types: ["image", "video"],
  capabilities: ["import", "export"],
  adapter_version: "3.1",
  manifest_version: "1",
  import_spec: {
    accept: [".json", "application/json"],
    options: {
      required: ["quality"],
      properties: {
        quality: { type: "integer", title: "图像质量", default: 0, minimum: 0, maximum: 99 },
        api_key: { type: "string", default: "CANARY" },
        command_line: { default: "CANARY" },
      },
    },
  },
  export_spec: {
    includes_media: false,
    options: {
      properties: { overlap: { type: "string", enum: ["skip", "error"], default: "error" } },
    },
  },
  manifest: {
    version: "2",
    resource: { memory_mb: 256, env: "CANARY" },
    license: "Apache-2.0",
    publisher: "Bearer CANARY",
  },
  source_origin: { token: "CANARY" },
  entrypoint: ["python", "-m", "CANARY"],
  artifact_path: "/private/CANARY",
  artifact_sha256: `sha256:${hash}`,
  description: "\x1b[31mrun python -m CANARY\u202e",
  updated_at: now,
  created_at: now,
};
const formatAdminPath = "/admin/format-adapters?include_retired=true";
const formatPath = "/admin/format-adapters/labelme-json";

test("built-in variants are public for signed-in roles; every management route rechecks the current role", async () => {
  const publicRead = read("/plugins/catalog-status", [
    status,
    { ...status, extension_point: "trainer", display_name: "CANARY" },
    { ...status, source_tier: "official", display_name: "CANARY" },
  ]);
  await assert.rejects(open(formats(), noRead, { ...root, role: "unknown" }), { status: 403 });
  for (const role of ["viewer", "employee", "project_admin", "super_admin"]) {
    const actor = { ...root, role, edition: "personal" };
    const menu = await open(formats(), noRead, actor);
    const route = link(menu, "内置格式与变体");
    const result = await open(route.search.apply("yolo-frames-seg"), publicRead, actor);
    assert.equal(result.items.length, 1);
    for (const label of ["逐帧分割", "视频", "导出", "不可停用", "training:ultralytics-yolo"])
      assert.ok(text(result).includes(label));
    clean(result);
    if (role !== "super_admin") {
      assert.equal(menu.items.length, 1);
      assert.equal(result.items[0].link, undefined);
    } else {
      const detail = result.items[0].link;
      await forbidden(detail, ...menu.items.slice(1).map((row) => row.link));
      const builtin = {
        ...status,
        id,
        format_id: "yolo",
        plugin_id: null,
        adapter_version: "2",
        manifest_version: "1",
        protocol_version: "yoao-format-adapter/builtin",
        revision: 1,
        created_at: "1970-01-01T00:00:00Z",
      };
      const family = await open(detail, read("/admin/format-adapters/yolo", builtin), root, result);
      assert.equal(family.parent, result);
      assert.doesNotMatch(text(family), /1970/);
      const variant = link(family, "逐帧分割");
      await forbidden(variant);
      const selected = await open(
        variant,
        read("/admin/format-adapters/yolo-frames-seg", {
          ...builtin,
          format_id: "yolo-frames-seg",
        }),
      );
      assert.match(text(selected.items[0]), /逐帧分割/);
      await assert.rejects(
        open(variant, read("/admin/format-adapters/yolo-frames-seg", builtin)),
        /格式或安装/,
      );
    }
  }
});

test("format governance preserves option direction and installation identity without live isolation probes", async () => {
  const menu = await open(formats());
  const env = await open(link(menu, "格式插件隔离要求"));
  assert.match(text(env), /未核验/);
  const route = link(menu, "格式适配器治理");
  const data = read(formatAdminPath, [
    adapter,
    { ...adapter, id: project, format_id: "old", status: "retired", source_tier: "third_party" },
  ]);
  const page = await open(route, data);
  assert.equal(page.items.length, 1);
  const retired = choose(page, "包括已退役");
  const all = await open(retired, data);
  assert.equal(all.items.length, 2);
  const official = choose(all, "来源 · 官方");
  const filtered = await open(official.search.apply("stdio"), data);
  assert.deepEqual(
    filtered.items.map((r) => r.id),
    [adapter.format_id],
  );
  const detailRoute = filtered.items[0].link;
  const detail = await open(detailRoute, read(formatPath, adapter));
  for (const token of [
    "图像质量",
    "最大值 99",
    "最小值 0",
    "必填",
    "仅标注",
    "application/json",
    "仅图像项目",
    "skip、error",
    "256",
    hash,
    installation,
  ])
    assert.ok(text(detail).includes(token), token);
  assert.doesNotMatch(text(detail.items.find((item) => item.id === "export")), /图像质量/);
  clean([page, all, detail]);
  await forbidden(
    retired,
    official,
    official.search.apply("label"),
    detailRoute,
    link(detail, "安装与隔离"),
  );
  for (const bad of [
    { installation_id: user },
    { id: user },
    { format_id: "unrelated" },
    { source_tier: "builtin" },
  ])
    await assert.rejects(open(detailRoute, read(formatPath, { ...adapter, ...bad })), /安装身份/);
  for (const format_id of ["environment", "../plugins", "ak_CANARY", "bad?token=CANARY"])
    await assert.rejects(
      open(route, read(formatAdminPath, [{ ...adapter, format_id }])),
      /标识无效/,
    );
  await assert.rejects(open(route, read(formatAdminPath, { items: [] })), /格式不正确/);
  await assert.rejects(
    open(route, () => {
      throw new HttpFailure(403, "无权查看");
    }),
    { status: 403 },
  );
});

test("project constraints honor cursor, project access, distinct prediction targets and export-only host options", async () => {
  const selector = link(await open(formats()), "项目导入与导出").search.apply("场景");
  const row = {
    id: project,
    name: "场景",
    data_type: "video",
    type_key: "video",
    status: "active",
    total_tasks: 0,
    completed_tasks: 0,
    in_progress_tasks: 0,
    ai_completed_tasks: 0,
    review_tasks: 0,
  };
  const first = await open(
    selector,
    read(`/projects/query?limit=20&include_total=true&search=${encodeURIComponent("场景")}`, {
      items: [row],
      has_more: true,
      next_cursor: "+=",
      total: null,
    }),
  );
  assert.equal(first.total, null);
  await readDesk(
    read(
      `/projects/query?limit=20&include_total=false&cursor=%2B%3D&search=${encodeURIComponent("场景")}`,
      { items: [], has_more: false },
    ),
    root,
    selector,
    undefined,
    { previous: first, direction: "next" },
  );
  const route = first.items[0].link;
  const descriptor = {
    format_id: "coco",
    label: "COCO",
    media_types: ["video"],
    source_tier: "builtin",
    runtime: "in_process",
    adapter_version: "2.0",
    manifest_version: "1",
    import_capability: {
      targets: ["predictions"],
      accept: [".zip"],
      host_panels: ["prediction_default_image_size"],
    },
    export_capability: {
      delivery: "async_zip",
      supports_task_selection: false,
      ui_visible: false,
      includes_media: true,
      host_panels: ["video_frame_mode"],
    },
  };
  const access = { project_id: project, user_id: user, capabilities: ["project.read"] };
  const reader = (suffix) => async (p) =>
    p.endsWith("/access")
      ? read(`/projects/${project}/access`, access)(p)
      : read(`/projects/${project}/formats${suffix}`, [descriptor])(p);
  const page = await open(route, reader(""));
  const predicted = choose(page, "导入预测");
  const prediction = await open(predicted, reader("?direction=import&target=predictions"));
  assert.match(text(prediction), /预测默认图像尺寸/);
  const exports = await open(choose(page, "导出"), reader("?direction=export"));
  assert.match(text(exports), /视频帧模式/);
  assert.match(text(exports), /异步压缩包/);
  await assert.rejects(
    open(choose(page, "导入标注"), reader("?direction=import&target=annotations")),
    /所选方向/,
  );
  await forbidden(selector, route, predicted);
  await assert.rejects(
    open(predicted, read(`/projects/${project}/access`, { ...access, capabilities: [] })),
    { status: 403 },
  );
});

function digest(value) {
  const encoded = JSON.stringify(value, (_, child) =>
    child && typeof child === "object" && !Array.isArray(child)
      ? Object.fromEntries(Object.entries(child).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : child,
  );
  return createHash("sha256").update(encoded).digest("hex");
}
const evidence = {
  validate_config_ok: true,
  real_train_ok: true,
  exit_code: 0,
  trial_published: false,
  events_count: 8,
  events_sha256: hash,
  result_sha256: hash,
  network_mode: "none",
  loaded_members: ["CANARY"],
  weights: [{ path: "weights/CANARY.pt", size_bytes: 201, sha256: hash }],
  checkpoints: [],
};
const trainer = {
  id,
  plugin_id: "yoao.trainer.demo",
  display_name: "分割训练器",
  version: "2.5",
  status: "qualified",
  revision: 4,
  source_tier: "third_party",
  execution_mode: "container",
  framework_id: "demo",
  protocol_version: "yoao-trainer/v1",
  capabilities: ["train", "evaluate"],
  capabilities_digest: hash,
  artifact: `private/CANARY@sha256:${hash}`,
  entrypoint: ["python", "-m", "CANARY"],
  manifest: { extension: { requires_gpu: true }, headers: "CANARY" },
  resource: { cpus: 1.5, gpu_memory_mb: 512, memory_mb: 1024, env: "CANARY" },
  created_at: now,
  updated_at: now,
  capabilities_snapshot: {
    framework_id: "demo",
    framework_version: "3",
    protocol_version: "yoao-trainer/v1",
    supported_tasks: ["segment"],
    supported_dataset_contracts: ["polygon-1"],
    architectures: [
      {
        id: "demo-s",
        family: "demo",
        tasks: ["segment"],
        end2end: false,
        base_asset_filename: "CANARY",
      },
    ],
    runtime_versions: { torch: "2.1.3", private_key: "CANARY" },
    serving_compatibility: [
      {
        framework: "libre",
        compatible_serving_runtimes: [{ framework: "demo", min_version: "2" }],
      },
    ],
    parameter_schema: {
      source: "/private/CANARY",
      schema_id: "demo-1",
      fields: [
        {
          key: "batch",
          status: "editable",
          default: 8,
          label: "批大小",
          rules: { type: "integer", minimum: 1, maximum: 32 },
        },
        { key: "token", default: "CANARY" },
        { key: "env", default: { api_key: "CANARY" } },
      ],
      schemas: { "demo:segment": { fields: [{ key: "epochs", label: "轮次", default: 2 }] } },
    },
  },
};
function qualified(record, changes = {}) {
  const report = {
    passed: true,
    plugin_id: record.plugin_id,
    version: record.version,
    execution_mode: record.execution_mode,
    capabilities: record.capabilities,
    capabilities_digest: hash,
    entrypoint_digest: digest({ entrypoint: record.entrypoint }),
    trial_run: evidence,
    verified_at: now,
    ...(record.artifact ? { artifact: record.artifact } : {}),
    ...changes,
  };
  return { ...record, qualification_report: report, qualification_report_sha256: digest(report) };
}
const trainerBase = "/admin/trainer-plugins";
const registry = (item) => read(`${trainerBase}?include_retired=true`, [item]);
const trainerRead = (item) => read(`${trainerBase}/${trainer.plugin_id}`, item);

test("training registry projects only named configuration fields, rechecking identity and digest on drilldown", async () => {
  const menu = await open(trainers());
  const route = link(menu, "已登记训练器");
  const page = await open(route, registry(trainer));
  const filtered = choose(page, "运行方式 · 容器").search.apply("segment");
  const found = await open(filtered, registry(trainer), { ...root, edition: "personal" });
  const detailRoute = found.items[0].link;
  const detail = await open(detailRoute, trainerRead(qualified(trainer)), root, found);
  assert.equal(detail.parent, found);
  for (const token of [
    "报告与登记信息一致",
    "分割训练器",
    "2.1.3",
    "demo-s",
    "显存（MB）",
    "512",
    "1.5",
    "201",
    "polygon-1",
  ])
    assert.ok(text(detail).includes(token), token);
  const configRoute = link(detail, "参数配置");
  const config = await open(configRoute, trainerRead(trainer));
  assert.deepEqual(
    config.items.map((item) => item.id),
    ["batch"],
  );
  assert.match(text(config), /最大值 32/);
  const selected = choose(config, "demo:segment").search.apply("轮次");
  const variant = await open(selected, trainerRead(trainer));
  assert.deepEqual(
    variant.items.map((item) => item.id),
    ["epochs"],
  );
  clean([page, found, detail, config, variant]);
  await forbidden(
    trainers(),
    ...menu.items.map((row) => row.link),
    filtered,
    detailRoute,
    configRoute,
    selected,
    link(detail, "插件试训历史"),
  );
  for (const bad of [{ id: user }, { plugin_id: "other" }, { capabilities_digest: "e".repeat(64) }])
    await assert.rejects(open(configRoute, trainerRead({ ...trainer, ...bad })), /已变化/);
  for (const bad of [
    { plugin_id: "../other" },
    { plugin_id: "trials" },
    { capabilities_snapshot: {} },
    { id: "not-an-id" },
  ])
    await assert.rejects(open(route, registry({ ...trainer, ...bad })));
});

test("qualification distinguishes a stored state from proof binding, including local entrypoint and publication fences", async () => {
  const local = {
    ...trainer,
    execution_mode: "local_process",
    artifact: null,
    approved_artifact: {
      plugin_id: trainer.plugin_id,
      resource_id: "node/cpu-0",
      package_digest: hash,
      package_dir: "/private/CANARY",
    },
  };
  const listing = await open(link(await open(trainers()), "已登记训练器"), registry(local));
  const show = async (item) => {
    const detail = await open(listing.items[0].link, trainerRead(item));
    clean(detail);
    return text(detail.items.find((row) => row.id === "qualification"));
  };
  assert.match(await show(qualified(local)), /报告与登记信息一致/);
  assert.match(await show(local), /未提供资格报告/);
  assert.match(
    await show({ ...qualified(local), qualification_report_sha256: hash }),
    /规范摘要不一致/,
  );
  assert.match(await show(qualified(local, { entrypoint_digest: hash })), /入口摘要不符/);
  assert.match(await show(qualified(local, { plugin_id: "wrong" })), /标识或版本不符/);
  assert.match(
    await show(qualified(local, { trial_run: { ...evidence, trial_published: true } })),
    /未确认试训产物/,
  );
  assert.match(
    await show(qualified(local, { trial_run: { ...evidence, weights: [] } })),
    /缺少权重/,
  );
  assert.match(await show(qualified(trainer, { artifact: "CANARY" })), /制品不符/);
});

test("trial history is bounded, handles anonymous attempts, rejects cross-plugin results and omits diagnostics", async () => {
  const item = {
    id: trialId,
    plugin_id: trainer.plugin_id,
    execution_mode: "container",
    artifact: trainer.artifact,
    source_tier: "official",
    security_profile: "strict",
    auto_enable: false,
    status: "failed",
    phase: "failed",
    created_at: now,
    updated_at: now,
    resource_id: "local/gpu-0",
    error_code: "trial_oom",
    error_message: "CANARY",
    logs: ["CANARY"],
    package_path: "/private/CANARY",
    trial_evidence: evidence,
    trial_published: false,
  };
  const route = link(await open(trainers()), "试训历史");
  const history = await open(
    route,
    read(`${trainerBase}/trials?limit=20`, [{ ...item, plugin_id: null }]),
  );
  assert.match(text(history), /尚未识别/);
  assert.match(text(history), /内存不足/);
  const many = choose(history, "100");
  const empty = await open(many, read(`${trainerBase}/trials?limit=100`, []));
  assert.equal(empty.total, 0);
  const registryPage = await open(link(await open(trainers()), "已登记训练器"), registry(trainer));
  const detail = await open(registryPage.items[0].link, trainerRead(trainer));
  const filtered = link(detail, "插件试训历史");
  const path = `${trainerBase}/trials?plugin_id=${trainer.plugin_id}&limit=20`;
  const pluginPage = await open(filtered, read(path, [item]));
  const attempt = pluginPage.items[0].link;
  const trialRead = (job) => read(`${trainerBase}/trials/${trialId}`, job);
  const job = await open(attempt, trialRead(item));
  assert.match(text(job), /local · gpu-0/);
  assert.match(text(job), /201/);
  clean([job, history, pluginPage]);
  await forbidden(attempt, many);
  await assert.rejects(
    open(filtered, read(path, [{ ...item, plugin_id: "another" }])),
    /训练器不符/,
  );
  await assert.rejects(open(attempt, trialRead({ ...item, id: user })), /试训 ID/);
  await assert.rejects(
    open(attempt, trialRead({ ...item, result_plugin: { ...trainer, plugin_id: "another" } })),
    /训练器身份/,
  );
  await assert.rejects(
    open(attempt, () => {
      throw new HttpFailure(403, "无权查看");
    }),
    { status: 403 },
  );
  await assert.rejects(
    open(route, read(`${trainerBase}/trials?limit=20`, [{ ...item, id: "../admin" }])),
  );
});
