import assert from "node:assert/strict";
import { test } from "node:test";
import { canExport, exportMenu } from "../src/features/exports.ts";

const projectId = "道路 / 甲";
const taskIds = ["e12de556-4883-42a9-ad9d-91d92d91b0e6", "f574946b-e848-4b98-82ee-0cfc0c6af29c"];
const jobId = "fc119ad6-831b-42eb-9da8-bec28d85595b";
const access = {
  projectId,
  capabilities: ["project.read", "export.annotations"],
  isManager: false,
  isPersonal: false,
};
const scope = (dataType = "image") => ({
  project: { id: projectId, dataType },
  access,
  ids: [...taskIds],
});
const local = () => assert.fail("editing and preview must not perform HTTP requests");

function descriptor(id, label, capability = {}, media = "image") {
  return {
    format_id: id,
    label,
    runtime: "in_process",
    source_tier: "builtin",
    adapter_version: "1.0.0",
    manifest_version: "1",
    media_types: [media],
    export_capability: {
      ui_visible: true,
      supports_task_selection: true,
      includes_media: false,
      delivery: "async_zip",
      host_panels: [],
      options: {},
      ...capability,
    },
  };
}

function schema(properties, required = []) {
  return { type: "object", additionalProperties: false, properties, required };
}

function select(menu, pattern) {
  const item = menu.items.find(({ label }) => pattern.test(label));
  assert.ok(item, `No choice matching ${pattern} in ${menu.title}`);
  return item.select(local);
}

const coco = descriptor("coco", "COCO");
const plugin = {
  ...descriptor("strict-plugin", "自定义格式", {
    includes_media: true,
    options: schema(
      {
        profile: { title: "配置名", type: "string", minLength: 2, maxLength: 3 },
        count: { title: "数量", type: "integer", minimum: -2, maximum: 4 },
        skip: { title: "跳过不支持的形状", type: "boolean", default: false },
      },
      ["profile"],
    ),
  }),
  source_tier: "third_party",
  runtime: "stdio",
};

async function submit(step, status = "queued") {
  const requests = [];
  const id = await step.submit(async (...args) => {
    requests.push(args);
    return { job_id: jobId, status };
  }, "export-intent-1");
  assert.equal(id, jobId);
  assert.equal(requests.length, 1);
  const [[path, body, expected, key]] = requests;
  assert.equal(path, `/projects/${encodeURIComponent(projectId)}/data-manager/tasks/export`);
  assert.equal(expected, 202);
  assert.equal(key, "export-intent-1");
  return body;
}

test("export requires the current project's explicit capability, not manager or personal status", async () => {
  assert.equal(canExport(access), true);
  const denied = { ...access, capabilities: ["project.read"], isManager: true, isPersonal: true };
  assert.equal(canExport(denied), false);
  for (const permissions of [denied, { ...access, projectId: "other" }]) {
    await assert.rejects(exportMenu(local, { ...scope(), access: permissions }), /权限/);
  }
});

test("only compatible, visible asynchronous task formats are selectable", async () => {
  const unavailable = [
    { ...coco, export_capability: null },
    descriptor("yolo", "旧版别名", { ui_visible: false }),
    descriptor("kitti", "整项目", { supports_task_selection: false }),
    descriptor("voc", "同步下载", { delivery: "sync_download" }),
    descriptor("native_json", "其他媒体", {}, "video"),
    descriptor("bad-panel", "错误面板", { host_panels: ["video_frame_mode"] }),
  ];
  await assert.rejects(
    exportMenu(async () => unavailable, scope()),
    /没有支持/,
  );
  const menu = await exportMenu(async () => [...unavailable, plugin], scope());
  assert.deepEqual(
    menu.items.filter(({ label }) => label.startsWith("[")).map(({ label }) => label),
    ["[x] 自定义格式"],
  );
});

test("preview fixes task IDs and per-target options; deselection cannot leak previous values", async () => {
  const selection = scope();
  const indexed = descriptor("indexed-png", "Indexed PNG", {
    options: schema({
      indexed_overlap_policy: {
        title: "重叠处理",
        type: "string",
        enum: ["error", "z_order"],
        default: "error",
      },
    }),
  });
  const start = await exportMenu(async (...args) => {
    assert.deepEqual(args, [`/projects/${encodeURIComponent(projectId)}/formats?direction=export`]);
    return [coco, indexed, plugin];
  }, selection);
  selection.ids.pop();
  let menu = select(start, /Indexed PNG/);
  menu = select(select(menu, /重叠处理/), /图层顺序/);
  menu = select(menu, /自定义格式/);
  assert.throws(() => select(menu, /预览/), /配置名/);
  const text = select(menu, /配置名/);
  for (const bad of ["  ", "𠮷", "四个汉字"])
    assert.throws(() => text.submit(bad, local), /配置名/);
  menu = text.submit("𠮷道路", local);
  const count = select(menu, /数量/);
  for (const bad of ["-3", "5", "1.2", "1e0", "0x2", "9007199254740993"])
    assert.throws(() => count.submit(bad, local), /数量|整数/);
  menu = count.submit("0", local);
  const ready = select(menu, /预览/);
  assert.match(ready.sheet.summary, /2 个任务.*3 种格式.*包含媒体/);
  const facts = ready.sheet.items.flatMap((row) => row.facts);
  assert.deepEqual(
    facts.filter((f) => f.label === "任务 ID").map((f) => f.value),
    taskIds,
  );
  for (const value of ["coco", "indexed-png", "strict-plugin", "𠮷道路", "按图层顺序"]) {
    assert.ok(facts.some((fact) => fact.value === value));
  }
  menu = select(select(menu, /跳过不支持/), /^是$/);
  menu = select(menu, /数量/).submit("", local);
  menu = select(menu, /Indexed PNG/);
  assert.deepEqual(await submit(select(menu, /预览/)), {
    task_ids: taskIds,
    targets: ["coco", "strict-plugin"],
    format_options: { "strict-plugin": { profile: "𠮷道路", skip: true } },
  });
  menu = select(select(menu, /自定义格式/), /包含属性/);
  assert.deepEqual(await submit(select(menu, /预览/)), {
    task_ids: taskIds,
    targets: ["coco"],
    include_attributes: false,
  });
  assert.deepEqual(await submit(ready), {
    task_ids: taskIds,
    targets: ["coco", "indexed-png", "strict-plugin"],
    format_options: {
      "indexed-png": { indexed_overlap_policy: "z_order" },
      "strict-plugin": { profile: "𠮷道路", count: 0, skip: false },
    },
  });
});

test("video host settings and numeric enum values only travel with matching targets", async () => {
  const formats = [
    descriptor("video_json", "视频轨迹", { host_panels: ["video_frame_mode"] }, "video"),
    descriptor(
      "mots",
      "MOTS",
      {
        options: schema({
          mots_frame_base: { type: "integer", title: "帧号基准", enum: [0, 1], default: 0 },
        }),
      },
      "video",
    ),
    { ...plugin, media_types: ["video"] },
  ];
  let menu = await exportMenu(async () => formats, scope("video"));
  assert.ok(!menu.items.some(({ label }) => label.includes("自定义格式")));
  menu = select(select(menu, /视频帧模式/), /MOTS/);
  assert.deepEqual(await submit(select(menu, /预览/)), {
    task_ids: taskIds,
    targets: ["video_json", "mots"],
    video_frame_mode: "all_frames",
    format_options: { mots: { mots_frame_base: 0 } },
  });
  menu = select(select(menu, /帧号基准/), /^1$/);
  menu = select(menu, /视频轨迹/);
  assert.ok(!menu.items.some(({ label }) => label.includes("视频帧模式")));
  assert.deepEqual(await submit(select(menu, /预览/)), {
    task_ids: taskIds,
    targets: ["mots"],
    format_options: { mots: { mots_frame_base: 1 } },
  });
});

test("LiDAR full-project panels do not widen task scope", async () => {
  const formats = [
    descriptor(
      "kitti",
      "KITTI 3D",
      { host_panels: ["lidar_camera_role", "lidar_preflight"] },
      "lidar",
    ),
    descriptor("native_json", "原生 JSON", {}, "lidar"),
  ];
  const menu = await exportMenu(async () => formats, scope("lidar"));
  const preview = select(select(menu, /坐标系/), /预览/);
  assert.deepEqual(await submit(preview), {
    task_ids: taskIds,
    targets: ["native_json"],
    axis_frame: "source",
  });
});

test("format selection requires 1–20 distinct targets without implicit truncation", async () => {
  const formats = Array.from({ length: 21 }, (_, i) => descriptor(`format-${i}`, `格式 ${i}`));
  let menu = await exportMenu(async () => formats, scope());
  const empty = select(menu, /格式 0$/);
  assert.throws(() => select(empty, /预览/), /至少/);
  for (let i = 1; i < 20; i++) menu = select(menu, new RegExp(`格式 ${i}$`));
  assert.throws(() => select(menu, /格式 20$/), /20/);
  assert.deepEqual(
    (await submit(select(menu, /预览/))).targets,
    formats.slice(0, 20).map((row) => row.format_id),
  );
});

test("ambiguous descriptors and unsupported parameter constraints fail before submission", async () => {
  for (const rows of [
    null,
    [coco, coco],
    [{ ...coco, format_id: "bad/path" }],
    [{ ...coco, label: "https://host/file?signature=secret" }],
  ]) {
    await assert.rejects(
      exportMenu(async () => rows, scope()),
      /导出/,
    );
  }
  for (const options of [
    schema({}, ["unknown"]),
    schema({ nested: { type: "object" } }),
    schema({ quality: { type: "integer", default: "1" } }),
    schema({ profile: { type: "string", pattern: "^fixed$" } }),
    schema({ skip: { type: "boolean", enum: [true], default: false } }),
    schema({ mode: { type: "string", enum: [] } }),
    schema({ mode: { type: "string", minLength: 2, maxLength: 1 } }),
  ]) {
    await assert.rejects(
      exportMenu(async () => [descriptor("plugin", "插件", { options })], scope()),
      /导出参数/,
    );
  }
});

test("only a typed job receipt is accepted; transport errors are not automatically retried", async () => {
  const ready = select(await exportMenu(async () => [coco], scope()), /预览/);
  for (const receipt of [
    null,
    {},
    { id: jobId, status: "queued" },
    { job_id: jobId },
    { job_id: jobId, status: "unknown" },
    ...[null, 5, "", "   ", "../arbitrary", jobId + "?signature=secret"].map((job_id) => ({
      job_id,
      status: "queued",
    })),
  ]) {
    await assert.rejects(
      ready.submit(async () => receipt, "intent"),
      /回执无效/,
    );
  }
  const calls = [];
  const send = async (...args) => {
    calls.push(args);
    if (calls.length === 1) throw new Error("disconnected");
    return { job_id: jobId, status: "completed" };
  };
  await assert.rejects(ready.submit(send, "same-intent"), /disconnected/);
  assert.equal(calls.length, 1);
  assert.equal(await ready.submit(send, "same-intent"), jobId);
  assert.deepEqual(calls[0], calls[1]);
});
