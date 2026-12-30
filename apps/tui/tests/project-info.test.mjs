import { strict as assert } from "node:assert";
import test from "node:test";
import { readDesk } from "../src/features/collaboration.ts";
import { HttpFailure } from "../src/runtime/session.ts";
import { projectInfo, templates } from "../src/features/project-info.ts";

const pid = "10000000-0000-4000-8000-000000000001";
const uid = "20000000-0000-4000-8000-000000000002";
const tid = "30000000-0000-4000-8000-000000000003";
const actor = { id: uid, role: "project_admin", edition: "team" };
const access = {
  projectId: pid,
  isManager: true,
  isPersonal: false,
  capabilities: ["project.read", "project.manage", "member.read"],
};
const member = { id: tid, role: "employee", edition: "team" };
const restricted = {
  ...access,
  isManager: false,
  capabilities: ["project.read", "member.read", "annotation.write"],
};
const project = {
  id: pid,
  display_id: "P1",
  name: "街景",
  owner_id: uid,
  type_label: "视频跟踪",
  type_key: "video-track",
  data_type: "video",
  status: "in_progress",
  ai_enabled: false,
  total_tasks: 3,
  completed_tasks: 0,
  review_tasks: 0,
  member_count: 1,
  annotation_guide:
    "<b>车辆</b> 不含行人\n![反例](https://name:private@host/a?signature=secret)\n<script>bad()</script>",
  guide_assets: [{ original_name: "示例.png", key: "sensitive-asset-key", size: 0 }],
};
const root = projectInfo(pid);
function row(page, id) {
  const item = page.items.find((item) => item.id === id);
  assert.ok(item, `missing ${id}`);
  return item;
}
function fields(item) {
  return Object.fromEntries(item.facts.map((f) => [f.label, f.value]));
}
function hub(p = project, a = actor, permissions = access) {
  return root.load(async () => p, null, a, permissions);
}

test("members can read a safe guide and progress but not owner settings, including stale links", async () => {
  const page = await hub(project, member, restricted);
  assert.equal(fields(row(page, "progress"))["已完成"], "0");
  const text = JSON.stringify(row(page, "guide").facts);
  assert.match(text, /车辆 不含行人/);
  assert.match(text, /反例/);
  assert.doesNotMatch(text, /<b>|private|secret|bad\(|sensitive-asset-key|示例.png/);
  assert.ok(!page.items.some((r) => r.link));
  const manager = await hub();
  let calls = 0;
  for (const id of ["readiness", "members", "datasets", "classes", "models"]) {
    await assert.rejects(
      row(manager, id).link.load(async () => calls++, null, member, restricted),
      /权限/,
    );
  }
  for (const grant of [
    { ...access, isPersonal: true },
    { ...access, capabilities: ["project.read", "project.manage"] },
  ]) {
    assert.ok(!(await hub(project, actor, grant)).items.some((r) => r.id === "members"));
    await assert.rejects(
      row(manager, "members").link.load(async () => calls++, null, actor, grant),
      /权限/,
    );
  }
  assert.equal(calls, 0);
  await assert.rejects(hub({ ...project, id: tid }), /不符/);
  assert.ok(!(await hub({ ...project, owner_id: tid })).items.some((r) => r.id === "readiness"));
});

test("readiness distinguishes linked work from uploads, latest failure, activity and historical failures", async () => {
  const route = row(await hub(), "readiness").link;
  const summary = {
    project_id: pid,
    guide_ready: true,
    classes_ready: true,
    linked_dataset_count: 1,
    dataset_item_count: 2,
    task_count: 12,
    linked_task_count: 1,
    task_creation_active_jobs: 0,
    task_creation_failed_jobs: 1,
    latest_task_creation_status: "succeeded",
    batch_count: 1,
    nonempty_batch_count: 1,
    executable_batch_count: 1,
    activated_batch_count: 1,
    assigned_batch_count: 1,
    active_annotator_count: 1,
    active_reviewer_count: 1,
  };
  const load = (changes) =>
    route.load(async () => ({ ...summary, ...changes }), null, actor, access);
  const partial = row(await load(), "任务创建进度");
  assert.equal(partial.values.state, "待处理");
  assert.match(partial.values.reason, /1 \/ 2 .*50%/);
  assert.deepEqual(partial.link, { kind: "batches", projectId: pid });
  assert.match((await load({ dataset_item_count: 0 })).summary, /可以开工/);
  assert.match((await load({ linked_task_count: 2 })).summary, /可以开工/);
  const failed = await load({
    linked_task_count: 2,
    latest_task_creation_status: "failed",
    active_reviewer_count: 0,
  });
  assert.match(row(failed, "任务创建进度").values.reason, /失败/);
  assert.equal(row(failed, "批次已激活并分派").values.state, "待处理");
  assert.match(
    row(await load({ linked_task_count: 2, task_creation_active_jobs: 1 }), "任务创建进度").values
      .reason,
    /正在/,
  );
  await assert.rejects(load({ project_id: uid }), /不属于/);
  await assert.rejects(load({ task_count: undefined }), /格式/);
});

test("tool-local class ordering, references, visibility rules and false/zero overrides survive projection", async () => {
  const p = {
    ...project,
    rendering_config: {
      smoothImage: false,
      snapToGrid: false,
      propagateOverwrite: false,
      box3dDefaultSize: [3, 2, 1],
    },
    video_sampling: { mode: "step", frame_step: 4 },
    tool_bindings: {
      bbox: {
        enabled: true,
        classes: [
          { name: "人", order: 2 },
          { name: "车", order: 1, color: "#112233", alias: "车辆" },
        ],
        video_modes: { box: false, track: true },
        attribute_schema: {
          fields: [
            {
              key: "type",
              label: "车型",
              type: "multiselect",
              required: true,
              applies_to: ["车"],
              visible_if: { key: "hidden", equals: false },
              default: ["car", "bus"],
              options: [{ value: "bus", label: "公交" }],
            },
          ],
        },
      },
      region: {
        enabled: true,
        classes: [{ name: "车", alias_to: { tool_unit_id: "bbox", class_name: "车" } }],
        attribute_schema: {
          fields: [{ key: "type", label: "置信度", type: "range", min: 0, default: 0 }],
        },
      },
      keypoint: {
        enabled: true,
        keypoint_schema: { nodes: [{ name: "左", x: 0, y: 1 }, { name: "右" }], edges: [[0, 1]] },
      },
    },
  };
  const page = await hub(p);
  const rules = fields(row(page, "rendering"));
  assert.equal(rules["图像平滑"], "否");
  assert.equal(rules["关键帧复制"], "强制保留目标关键帧");
  assert.equal(rules["3D 新框长 × 宽 × 高（米）"], "3 × 2 × 1");
  assert.equal(fields(row(page, "sampling"))["帧间隔"], "4");
  const tools = await row(page, "classes").link.load(async () => p, null, actor, access);
  assert.deepEqual(
    tools.items.filter((r) => r.id.startsWith("bbox:class:")).map((r) => r.values.name),
    ["车", "人"],
  );
  assert.equal(fields(row(tools, "bbox"))["标注方式"], "仅轨迹");
  assert.equal(fields(row(tools, "region:class:车"))["颜色"], "#112233");
  const selection = fields(row(tools, "bbox:attr:type"));
  assert.equal(selection["显示条件"], "hidden = 否");
  assert.equal(selection["公交"], "bus");
  assert.equal(selection["默认值"], "car、bus");
  assert.equal(fields(row(tools, "region:attr:type"))["默认值"], "0");
  assert.equal(fields(row(tools, "keypoint"))["骨骼连线"], "左 — 右");
});

test("dataset detail isolates the current project's tasks and rejects stale or mismatched bindings", async () => {
  const page = await hub();
  const data = await row(page, "datasets").link.load(
    async () => [
      { id: tid, name: "样本", data_type: "image", items_count: 10, tasks_in_project: 0 },
    ],
    null,
    actor,
    access,
  );
  const route = row(data, tid).link;
  const usage = { id: pid, total_tasks: 0, labeled_tasks: 0, completed_tasks: 0, review_tasks: 0 };
  const load = (projects, id = tid) =>
    route.load(
      async () => ({ dataset_id: id, projects, availability_counts: { missing: 1, verified: 9 } }),
      null,
      actor,
      access,
    );
  const result = await load([{ id: uid, name: "其他项目" }, usage]);
  assert.doesNotMatch(JSON.stringify(result), /其他项目/);
  assert.equal(row(data, tid).values.tasks, 0);
  assert.ok(result.items.some((i) => i.values.label === "缺失" && i.values.value === "1"));
  await assert.rejects(load([]), /关联不可见/);
  await assert.rejects(load([usage], uid), /不符/);
  await assert.rejects(
    row(page, "task-data").link.load(
      async () => ({ items: [{ project_id: pid, latest_ready_version: { project_id: uid } }] }),
      null,
      actor,
      access,
    ),
    /不符/,
  );
});

test("unlink preview reads only the chosen project and dataset, with fresh owner access and no mutation", async () => {
  const linked = row(await hub(), "datasets").link;
  const requests = [];
  const grant = {
    user_id: uid,
    project_id: pid,
    is_manager: true,
    capabilities: access.capabilities,
  };
  const preview = {
    will_delete_tasks: 3,
    will_delete_annotations: 14,
    will_delete_batches: 0,
  };
  const ds = { data_type: "image", items_count: 30, tasks_in_project: 10 };
  const read = async (...args) => {
    requests.push(args);
    const [path] = args;
    if (path === `/projects/${pid}/access`) return grant;
    if (path === `/projects/${pid}/datasets`)
      return [
        { ...ds, id: uid, name: "其他数据集" },
        { ...ds, id: tid, name: "夜景" },
      ];
    if (path === `/datasets/${tid}/link/${pid}/preview-unlink`) return preview;
    assert.fail(`unexpected request: ${path}`);
  };
  const list = await readDesk(read, actor, linked);
  assert.deepEqual(requests, [[`/projects/${pid}/access`], [`/projects/${pid}/datasets`]]);
  const choice = row(list, tid).choices.find((c) => c.label.includes("取消关联"));
  const page = await readDesk(read, actor, choice.link, list);
  assert.equal(page.parent, list);
  assert.deepEqual(requests.slice(2), [
    [`/projects/${pid}/access`],
    [`/datasets/${tid}/link/${pid}/preview-unlink`],
  ]);
  const values = Object.fromEntries(page.items.map(({ values }) => [values.label, values.value]));
  assert.equal(values["项目 ID"], pid);
  assert.equal(values["数据集 ID"], tid);
  assert.equal(values["数据集"], "夜景");
  assert.equal(values["将删除的任务"], "3");
  assert.equal(values["将删除的标注"], "14");
  assert.equal(values["将清理的空批次"], "0");
  assert.match(values["保留"], /数据集.*原始上传文件/);
  assert.match(page.summary, /未取消关联/);
  assert.ok(!page.items.some((r) => r.link || r.choices));

  for (const change of [
    { will_delete_tasks: -1 },
    { will_delete_annotations: undefined },
    { will_delete_batches: "0" },
  ])
    await assert.rejects(
      choice.link.load(async () => ({ ...preview, ...change }), null, actor, access),
      /格式/,
    );
  await assert.rejects(
    choice.link.load(assert.fail, null, actor, { ...access, projectId: tid }),
    /权限/,
  );
  await assert.rejects(choice.link.load(assert.fail, null, member, access), /权限/);
  await assert.rejects(
    choice.link.load(
      async () => {
        throw new HttpFailure(403, "缺少 datasets:read");
      },
      null,
      actor,
      access,
    ),
    { status: 403 },
  );
  grant.is_manager = false;
  await assert.rejects(readDesk(read, actor, choice.link, list), { status: 403 });
  assert.deepEqual(requests.slice(4), [[`/projects/${pid}/access`]]);
});

test("templates preserve scope and encoded search across filters and recheck admin access on every detail", async () => {
  const t = {
    id: tid,
    display_id: "T1",
    type_label: "图像分割",
    type_key: "image-seg",
    name: "车&路",
    scope: "public",
    classes: ["道路"],
    classes_config: { 道路: { alias: "road" } },
  };
  const paths = [];
  const read = async (path) => {
    paths.push(path);
    return path === `/project-templates/${tid}` ? t : path.includes("scope=private") ? [] : [t];
  };
  const list = templates(" 车&路 ");
  await assert.rejects(list.load(read, null, member), /权限/);
  const empty = await list.load(read, null, actor);
  const publicRoute = empty.choices.find((c) => c.label === "公共模板").link;
  const options = await publicRoute.search.apply(" 道路 + ").load(read, null, actor);
  assert.deepEqual(paths, [
    "/project-templates?scope=private&search=%E8%BD%A6%26%E8%B7%AF",
    "/project-templates?scope=public&search=%E9%81%93%E8%B7%AF%20%2B",
  ]);
  const detail = row(options, tid).link;
  await assert.rejects(detail.load(read, null, member), /权限/);
  await assert.rejects(
    detail.load(async () => ({ ...t, id: pid }), null, actor),
    /不符/,
  );
  await assert.rejects(
    detail.load(async () => ({ ...t, scope: "private", created_by: tid }), null, actor),
    /权限/,
  );
  const tools = row(await detail.load(read, null, actor), "classes").link;
  await assert.rejects(tools.load(read, null, member), /权限/);
  const fieldsPage = await tools.load(read, null, actor);
  assert.equal(fields(row(fieldsPage, "region:class:道路"))["别名"], "road");
});
