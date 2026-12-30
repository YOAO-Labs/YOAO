import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "../src/client.ts";
import { readDesk, workspace } from "../src/features/collaboration.ts";
import { datasets } from "../src/features/catalog.ts";
import { bytes, storedPath } from "../src/features/data-chain.ts";
import { storage } from "../src/features/storage.ts";
import { globalSearch } from "../src/features/lookup.ts";

const id = "a0000000-0000-4000-8000-000000000001";
const project = "b0000000-0000-4000-8000-000000000002";
const user = "c0000000-0000-4000-8000-000000000003";
const task = "d0000000-0000-4000-8000-000000000004";
const actor = { id: user, role: "project_admin", edition: "team" };
const superuser = { ...actor, role: "super_admin" };
const viewer = { ...actor, role: "viewer" };
const ds = {
  id,
  display_id: "DS-001",
  name: "巡检",
  created_by: user,
  file_count: 0,
  total_size: 0,
  has_scenes: false,
  data_type: "image",
  description: "样本 https://store.invalid/a?Signature=private",
};
const usage = {
  dataset_id: id,
  availability_counts: { verified: 0, changed: 1 },
  projects: [
    {
      id: project,
      name: "道路",
      total_tasks: 2,
      labeled_tasks: 1,
      review_tasks: 0,
      completed_tasks: 1,
      can_manage: true,
    },
  ],
  sources: [],
};
const access = {
  project_id: project,
  user_id: user,
  capabilities: ["project.read", "task.read", "project.manage"],
  is_manager: true,
};
const end = { has_more: false, next_cursor: null };
const root = { kind: "dataset", datasetId: id };
const item = (page, id) => {
  const value = page.items.find((r) => r.id === id);
  assert.ok(value, `missing ${id}`);
  return value;
};
const navigate = (read, page, id, identity = actor) =>
  readDesk(read, identity, item(page, id).link, page);
function respond(data = ds, info = usage) {
  return async (path) => {
    if (path === `/datasets/${id}`) return data;
    if (path === `/datasets/${id}/workbench`) return info;
    if (path === `/projects/${project}/access`) return access;
    assert.fail(`unexpected request: ${path}`);
  };
}

test("catalog keeps address and false filters, encodes cursors, and clears the saved filter only on explicit request", async () => {
  let route = datasets(project).search.apply(" 街 + A ");
  let args;
  const request = async (...input) => {
    args = input;
    return { items: [ds], total: 21, has_more: true, next_cursor: "next/+=?" };
  };
  for (const label of ["已归档", "图片", "无场景"]) {
    const content = await route.load(request, null, actor);
    route = content.choices.find((x) => x.label === label).link;
  }
  const page = await route.load(request, "+/%", actor);
  assert.equal(args.length, 1);
  const params = new URL(args[0], "https://test.invalid").searchParams;
  assert.equal(params.get("location_id"), project);
  assert.equal(params.get("search"), "街 + A");
  assert.equal(params.get("cursor"), "+/%");
  assert.equal(params.get("has_scenes"), "false");
  assert.equal(params.get("data_type"), "image");
  assert.equal(params.get("state"), "archived");
  assert.equal(item(page, id).values.size, "0 B");
  assert.doesNotMatch(JSON.stringify(page), /private|store.invalid/);
  await assert.rejects(route.load(request, "next/+=?", actor));
  const clear = page.choices.find((x) => x.label.includes("移除存储")).link;
  await clear.load(request, null, viewer);
  assert.doesNotMatch(args[0], /location_id|cursor=/);
  await assert.rejects(route.load(assert.fail, null, viewer), { status: 403 });
});

test("search reaches the full dataset, with viewer, non-owner, archive and temporal gates kept separate", async () => {
  const result = await globalSearch("巡检").load(
    async () => ({ datasets: [ds], projects: [], tasks: [], members: [] }),
    null,
    viewer,
  );
  const open = async (who, data = ds) => readDesk(respond(data), who, result.items[0].link);
  for (const role of [viewer, { ...actor, role: "employee" }, { ...actor, id: task }]) {
    const page = await open(role);
    assert.ok(!page.items.some((r) => ["sources", "quality"].includes(r.id)));
    assert.equal(item(page, "samples").facts.find((f) => f.label.includes("已核验")).value, "0");
    assert.match(JSON.stringify(page), /内容变化待确认/);
  }
  const archived = await open(actor, { ...ds, archived_at: "2026-02-01" });
  assert.ok(item(archived, "sources").link);
  assert.ok(!archived.items.some((r) => r.id === "quality"));
  const temporal = await open(superuser, { ...ds, is_temporal: true, created_by: task });
  assert.ok(item(temporal, "quality").link);
  assert.ok(!temporal.items.some((r) => r.id === "sources"));
  await assert.rejects(open(actor, { ...ds, id: task }), /不符/);
  await assert.rejects(readDesk(respond(ds, { ...usage, dataset_id: task }), actor, root), /不符/);
});

test("point clouds distinguish the Web default from saved coordinates without probing or changing the dataset", async () => {
  const cloud = { ...ds, data_type: "point_cloud", axis_convention: null };
  const fields = (row) => Object.fromEntries(row.facts.map((fact) => [fact.label, fact.value]));
  const info = async (data) =>
    fields(item(await readDesk(respond(data), viewer, root), "metadata"));
  const defaults = await info(cloud);
  assert.match(defaults["坐标系"], /ISO 8855.*Web 默认.*未设置/);
  assert.equal(defaults["轴向"], "+X 前 / +Y 左 / +Z 上");
  for (const [key, label, direction] of [
    ["iso_8855", "ISO 8855", "+X 前 / +Y 左 / +Z 上"],
    ["ros_rep103", "ROS REP-103", "+X 前 / +Y 左 / +Z 上"],
    ["kitti_camera", "KITTI", "+X 右 / +Y 下 / +Z 前"],
    ["opencv_camera", "OpenCV", "+X 右 / +Y 下 / +Z 前"],
    ["apollo", "Apollo", "+X 右 / +Y 前 / +Z 上"],
    ["y_forward", "Y-forward", "+X 右 / +Y 前 / +Z 上"],
    ["sustechpoints_demo", "SUSTechPOINTS", "+X 左 / +Y 后 / +Z 上"],
    ["raw", "不归一化", "+X 源 X / +Y 源 Y / +Z 源 Z"],
  ]) {
    const saved = await info({ ...cloud, axis_convention: key });
    assert.ok(saved["坐标系"].includes(label));
    assert.doesNotMatch(saved["坐标系"], /默认/);
    assert.equal(saved["轴向"], direction);
  }
  const unknown = await info({ ...cloud, axis_convention: "toString" });
  assert.doesNotMatch(unknown["坐标系"], /ISO 8855/);
  assert.match(unknown["轴向"], /不支持/);
  for (const data_type of ["image", "video", "multimodal", "lidar"]) {
    const other = await info({ ...cloud, data_type });
    assert.ok(!("坐标系" in other || "轴向" in other));
  }
  const list = await datasets().load(async () => ({ ...end, items: [cloud] }), null, viewer);
  assert.equal(fields(item(list, id))["坐标系"], defaults["坐标系"]);
});

test("labels count objects rather than tasks and drill down without widening scope when a name contains spaces", async () => {
  const requests = [];
  const read = async (path, body) => {
    if (body) requests.push([path, body]);
    if (path.endsWith("/data-manager/summary"))
      return {
        scope: { matched_task_total: 2 },
        annotations: { total: 4, by_class: { "私家 车": 3, 车: 1 } },
      };
    if (path.endsWith("/schema?entity_scope=tasks"))
      return {
        entity_scope: "tasks",
        available_entity_scopes: ["tasks"],
        project_kind: { data_type: "image", type_key: "image_detection", scene_mode: false },
        columns: [{ key: "display_id", label: "编号", group: "任务" }],
        default_columns: ["display_id"],
        sort_fields: [],
        filter_fields: ["dataset.dataset_id", "annotation.class_name"].map((key) => ({
          key,
          label: "查询",
          group: "任务",
          value_type: "text",
          operators: ["eq"],
        })),
      };
    if (path.endsWith("/tasks/query"))
      return {
        ...end,
        total: 1,
        items: [
          {
            id: task,
            project_id: project,
            display_id: "T1",
            file_name: "road.jpg",
            status: "pending",
            prediction_count: 0,
          },
        ],
      };
    return respond()(path);
  };
  const parent = await readDesk(read, actor, root);
  const linked = await navigate(read, parent, "projects");
  const labels = await navigate(read, linked, project);
  assert.match(labels.counts, /2 个任务 · 4 个对象 · 2 类/);
  assert.equal(labels.items[0].values.share, "75.0%");
  const matches = await navigate(read, labels, labels.items[0].id);
  assert.deepEqual(item(matches, task).link, { kind: "task", taskId: task, projectId: project });
  const dataset = { field: "dataset.dataset_id", op: "eq", value: id };
  assert.deepEqual(requests[0], [
    `/projects/${project}/data-manager/summary`,
    { filter_json: dataset },
  ]);
  assert.deepEqual(requests[1][1].filter_json, {
    op: "and",
    rules: [dataset, { field: "annotation.class_name", op: "eq", value: "私家 车" }],
  });
  assert.equal(matches.parent, labels);
  await assert.rejects(
    navigate(
      async (path) => {
        assert.equal(path, `/projects/${project}/access`);
        return { ...access, capabilities: ["project.read"] };
      },
      linked,
      project,
    ),
    { status: 403 },
  );
});

test("frozen versions enforce current project ownership, request no manifest and reject foreign or stale receipts", async () => {
  const hub = await readDesk(respond(), actor, root);
  const versions = await navigate(
    async (path) => {
      assert.ok(path.startsWith(`/datasets/${id}/training-versions?`));
      return {
        ...end,
        total: 1,
        items: [{ id: task, status: "failed", project_id: project, name: "夜间" }],
      };
    },
    hub,
    "versions",
  );
  const open = (projectId, grant = access) =>
    navigate(
      async (path) => {
        if (path === `/projects/${project}/access`) return grant;
        assert.equal(path, `/projects/${project}/training-datasets/${task}?include_manifest=false`);
        return {
          id: task,
          project_id: projectId,
          async_job_id: user,
          progress_pct: 0,
          status: "failed",
          error_code: "stale_item",
          error_message: "内容变化 https://store.invalid/?Signature=private",
          manifest: { secret: "internal-key" },
          size_bytes: null,
        };
      },
      versions,
      task,
    );
  const detail = await open(project);
  assert.match(JSON.stringify(detail.items), /构建失败.*0%.*stale_item.*内容变化/);
  assert.doesNotMatch(JSON.stringify(detail.items), /internal-key|store.invalid|private/);
  assert.deepEqual(item(detail, "job").link, { kind: "job", id: user });
  await assert.rejects(open(user), /不符/);
  await assert.rejects(open(project, { ...access, is_manager: false }), { status: 403 });
});

test("storage navigation is role-gated, including direct links after demotion", async () => {
  for (const identity of [viewer, { ...actor, role: "employee" }]) {
    assert.ok(!workspace(identity, null).items.some((x) => x.label === "存储管理"));
    await assert.rejects(readDesk(assert.fail, identity, storage()), { status: 403 });
  }
  const pm = await readDesk(assert.fail, actor, storage());
  const admin = await readDesk(assert.fail, superuser, storage());
  for (const key of ["bindings", "sites", "usage", "reclamation", "migration"]) {
    assert.ok(!pm.items.some((x) => x.id === key));
    await assert.rejects(navigate(assert.fail, admin, key, actor), { status: 403 });
  }
  for (const key of ["locations", "connections", "videos"])
    await assert.rejects(navigate(assert.fail, pm, key, viewer), { status: 403 });
});

test("terminal navigation restores the selected dataset, and cancels a stale request before it can overwrite storage", async () => {
  const c = new Client({}, () => {});
  let late;
  const read = async (path) => {
    if (path.startsWith("/datasets?")) return { ...end, items: [{ ...ds, id: project }, ds] };
    if (path === `/datasets/${id}` && late !== undefined)
      return new Promise((resolve) => {
        late = resolve;
      });
    return respond()(path);
  };
  c.session = { reader: () => read };
  c.actor = actor;
  c.panel = "browse";
  c.screen = { kind: "projects", items: [], row: 0 };
  await c.key("b");
  await c.key("down");
  await c.key("enter");
  assert.equal(c.display.resource, `dataset:${id}`);
  await c.key("escape");
  assert.equal(c.display.row, 1);
  late = null;
  const pending = c.key("enter");
  await c.key("escape");
  await c.key("o");
  late(ds);
  await pending;
  assert.equal(c.display.title, "存储管理");
});

test("remote object keys retain opaque segments, but URLs, terminal escapes and credentials never render", () => {
  for (const key of ["data/a//b/../%2F+%20", "/srv/受控文件夹/a#b", "a/b?c"])
    assert.equal(storedPath(key), key);
  for (const bad of [
    "https://internal/private",
    "//user:private@host/bar",
    "a?signature=private",
    "a\x1b]8;;private",
    "X-Amz-Signature=private",
    "s3://bucket/secret",
    "a\nprivate",
    "Bearer private",
  ])
    assert.equal(storedPath(bad), "[路径已隐藏]");
  assert.equal(bytes(1536), "1.5 KiB");
  assert.equal(bytes(null), "—");
  assert.throws(() => bytes(-1));
});
