import assert from "node:assert/strict";
import { test } from "node:test";
import {
  defaultQuery,
  describeQuery,
  effectiveFilter,
  queryMenu,
  schemaFor,
  searchLabel,
} from "../src/features/criteria.ts";

const project = "道路 / 甲";
const taskStatus = { field: "task.status", op: "eq", value: "pending" };
const keyword = { field: "task.keyword", op: "contains", value: "夜景 01" };
const created = { field: "task.created_at", direction: "asc" };
const updated = { field: "task.updated_at", direction: "desc" };
const task = {
  project_kind: { data_type: "image", type_key: "image_detection", scene_mode: false },
  entity_scope: "tasks",
  available_entity_scopes: ["tasks", "objects"],
  columns: [
    { key: "display_id", label: "编号", group: "任务" },
    { key: "resolution", label: "分辨率", group: "图像" },
    { key: "unresolved_issue_count", label: "未解决问题", group: "质量" },
  ],
  default_columns: ["display_id", "resolution"],
  sort_fields: [
    { value: "task.updated_at", label: "更新时间" },
    { value: "task.created_at", label: "创建时间" },
  ],
  filter_fields: [
    {
      key: "task.keyword",
      value_type: "text",
      label: "任务或文件",
      group: "任务",
      operators: ["contains"],
    },
    {
      key: "task.status",
      value_type: "select",
      label: "任务状态",
      group: "工作流",
      operators: ["eq", "in"],
      options: [
        { label: "待标注", value: "pending" },
        { label: "审核中", value: "review" },
      ],
    },
    {
      key: "annotation.attribute.car.weather",
      value_type: "multiselect",
      label: "天气",
      group: "属性 · car",
      operators: ["contains_all", "contains_any", "missing"],
      options: [
        { label: "风", value: "wind" },
        { label: "雨雪", value: "rain,snow" },
      ],
    },
    {
      key: "annotation.attribute.car.speed",
      value_type: "number",
      label: "速度",
      group: "属性 · car",
      operators: ["gt", "between", "in", "exists"],
    },
    {
      key: "annotation.imported",
      value_type: "boolean",
      label: "导入",
      group: "标注",
      operators: ["eq"],
    },
    {
      key: "annotation.class_name",
      value_type: "select",
      label: "类别",
      group: "标注",
      operators: ["in", "eq"],
      options: [],
    },
    {
      key: "task.created_at",
      value_type: "datetime",
      label: "创建时间",
      group: "任务",
      operators: ["lte", "between"],
    },
  ],
};

const localOnly = () => assert.fail("local menu performed an HTTP request");
const start = () => defaultQuery(task);
const edit = (query = start(), action = "filter", schema = task) =>
  queryMenu(localOnly, project, schema, query, action);
function select(menu, ...path) {
  for (const key of path) {
    const choice = menu.items.find(({ label }) =>
      typeof key === "string" ? label === key : key.test(label),
    );
    assert.ok(choice, `${menu.title} did not offer ${key}`);
    menu = choice.select();
  }
  return menu;
}

function view(overrides = {}) {
  return {
    project_id: project,
    entity_scope: "tasks",
    name: "检查中",
    sort_json: [updated, created],
    columns_json: ["unresolved_feedback_count", "display_id", "unresolved_issue_count", "gone"],
    filter_json: { op: "and", rules: [taskStatus, keyword] },
    invalid_fields: [],
    result_count: 0,
    ...overrides,
  };
}

function views(items, schema = task) {
  return queryMenu(
    async (...args) => {
      assert.deepEqual(args, [
        `/projects/${encodeURIComponent(project)}/task-views?entity_scope=${schema.entity_scope}`,
      ]);
      return { items };
    },
    project,
    schema,
    defaultQuery(schema),
    "views",
  );
}

test("schema reads are scoped, reject malformed choices and unavailable lenses, and use Web builtin order", async () => {
  for (const [scope, field, direction] of [
    ["tasks", "task.created_at", "asc"],
    ["objects", "annotation.updated_at", "desc"],
    ["tracks", "track.track_id", "asc"],
  ]) {
    const schema = await schemaFor(
      async (...args) => {
        assert.deepEqual(args, [
          `/projects/${encodeURIComponent(project)}/data-manager/schema?entity_scope=${scope}`,
        ]);
        return {
          ...task,
          entity_scope: scope,
          available_entity_scopes: ["tasks", "objects", "tracks"],
          sort_fields: [task.sort_fields[0], { value: field, label: "主顺序" }],
        };
      },
      project,
      scope,
    );
    assert.deepEqual(defaultQuery(schema).sort_json, [{ field, direction }]);
    assert.deepEqual(defaultQuery(schema).columns_json, ["display_id", "resolution"]);
  }
  await assert.rejects(
    schemaFor(async () => task, project, "objects"),
    /范围/,
  );
  await assert.rejects(
    schemaFor(async () => ({ ...task, entity_scope: "tracks" }), project, "tracks"),
    /范围/,
  );
  await assert.rejects(
    schemaFor(
      async () => ({
        ...task,
        filter_fields: [{ ...task.filter_fields[1], options: [{ value: 1 }] }],
      }),
      project,
      "tasks",
    ),
    /配置/,
  );
});

test("initial columns match the built-in view even when the schema reset layout differs", async () => {
  const scene = {
    ...task,
    project_kind: { ...task.project_kind, scene_mode: true },
    default_columns: [
      "display_id",
      "resolution",
      "scene_name",
      "frame_index",
      "scene_total_frames",
    ],
  };
  assert.deepEqual(defaultQuery(scene).columns_json, [
    "display_id",
    "scene_name",
    "frame_index",
    "scene_total_frames",
    "resolution",
  ]);
  const video = {
    ...task,
    project_kind: { data_type: "video", type_key: "video_detection", scene_mode: false },
    columns: [task.columns[0], { key: "keyframe_count", label: "关键帧", group: "视频" }],
    default_columns: ["display_id"],
  };
  const current = defaultQuery(video);
  assert.deepEqual(current.columns_json, ["display_id", "keyframe_count"]);
  assert.deepEqual(select(await edit(current, "columns", video), "恢复默认列").columns_json, [
    "display_id",
  ]);
});

test("search is a server-supported outer conjunction; OR keywords and repeated keywords remain intact", async () => {
  assert.equal(searchLabel(task), "任务或文件");
  const group = { op: "or", rules: [taskStatus, keyword] };
  const query = select(await views([view({ filter_json: group })]), "检查中");
  assert.equal(query.search, "");
  assert.deepEqual(effectiveFilter(task, { ...query, search: "  雨夜  " }), {
    op: "and",
    rules: [{ ...keyword, value: "雨夜" }, group],
  });
  const repeated = { op: "and", rules: [keyword, { ...keyword, value: "2026" }] };
  const both = select(await views([view({ filter_json: repeated })]), "检查中");
  assert.equal(both.search, "");
  assert.deepEqual(effectiveFilter(task, both), repeated);
  assert.deepEqual(effectiveFilter(task, { ...query, search: "  " }), group);
  assert.throws(() => effectiveFilter(task, { ...query, search: "晚".repeat(201) }), /200/);
  for (const filter_fields of [
    [],
    [{ ...task.filter_fields[0], value_type: "number" }],
    [{ ...task.filter_fields[0], operators: ["eq"] }],
  ]) {
    const schema = { ...task, filter_fields };
    assert.equal(searchLabel(schema), null);
    assert.throws(() => effectiveFilter(schema, { ...start(), search: "雨" }), /不支持/);
  }
});

test("scoped views restore editable keyword, allowed columns and all sort priorities in server order", async () => {
  const menu = await views([view()]);
  assert.match(menu.items[0].hint, /0 条/);
  const query = select(menu, "检查中");
  assert.equal(query.search, keyword.value);
  assert.deepEqual(query.filter_json, taskStatus);
  assert.deepEqual(query.columns_json, ["unresolved_issue_count", "display_id"]);
  assert.deepEqual(query.sort_json, [updated, created]);
  assert.deepEqual(effectiveFilter(task, query), { op: "and", rules: [keyword, taskStatus] });
  assert.match(describeQuery(task, query), /检查中.*夜景 01.*待标注.*更新时间 降序.*创建时间 升序/);
  const objects = {
    ...task,
    entity_scope: "objects",
    sort_fields: [{ value: "annotation.updated_at", label: "更新时间" }],
  };
  const empty = select(
    await views(
      [view({ entity_scope: "objects", sort_json: [], columns_json: ["gone"] })],
      objects,
    ),
    "检查中",
  );
  assert.deepEqual(empty.sort_json, [{ field: "annotation.updated_at", direction: "asc" }]);
  assert.deepEqual(empty.columns_json, task.default_columns);
  await assert.rejects(views([view({ entity_scope: "tasks" })], objects), /范围/);
  await assert.rejects(views([view({ project_id: "其他项目" })]), /项目/);
});

test("Scene builtins replace obsolete sorting without dropping interpolated-only filtering", async () => {
  const scene = {
    ...task,
    project_kind: { ...task.project_kind, scene_mode: true },
    filter_fields: [
      ...task.filter_fields,
      {
        key: "annotation.source",
        label: "来源",
        value_type: "select",
        operators: ["eq"],
        options: [{ value: "interpolated", label: "关键帧插值" }],
      },
    ],
  };
  const filter_json = {
    op: "and",
    rules: [{ field: "annotation.source", op: "eq", value: "interpolated" }],
  };
  const builtin = view({
    builtin: true,
    name: "含插值标注",
    filter_json,
    sort_json: [{ field: "scene.frame_index", direction: "asc" }],
  });
  const query = select(await views([builtin], scene), builtin.name);
  assert.deepEqual(query.sort_json, [{ field: "task.updated_at", direction: "asc" }]);
  assert.deepEqual(effectiveFilter(scene, query), filter_json);
  assert.match(describeQuery(scene, query), /含插值标注.*排序失效.*更新时间 升序/);
  for (const override of [
    { builtin: false },
    { invalid_fields: ["annotation.source"] },
    { filter_json: { field: "removed", op: "eq", value: "interpolated" } },
    { sort_json: [{ field: "scene.frame_index", direction: "sideways" }] },
  ]) {
    const menu = await views([{ ...builtin, ...override }], scene);
    assert.throws(() => select(menu, builtin.name), /不支持|失效|方向/);
  }
  const noSort = await views([builtin], { ...scene, sort_fields: [] });
  assert.throws(() => select(noSort, builtin.name), /不支持排序/);
});

test("stale custom views never substitute a broader filter or another sort, and leave valid alternatives usable", async () => {
  const invalid = [
    { invalid_fields: ["annotation.attribute.car.removed"] },
    {
      filter_json: {
        op: "or",
        rules: [
          { op: "and", rules: [] },
          { ...taskStatus, field: "hidden" },
        ],
      },
    },
    { filter_json: { ...taskStatus, op: "ne" } },
    { filter_json: { ...taskStatus, value: 0 } },
    { filter_json: { field: "annotation.imported", op: "eq", value: "false" } },
    { filter_json: { field: "task.status", op: "in", value: [] } },
    { filter_json: { op: "and", rules: [null] } },
    { filter_json: undefined },
    { sort_json: [created, { ...updated, direction: "sideways" }] },
    { sort_json: [created, { field: "deleted", direction: "desc" }] },
  ];
  let deep = taskStatus;
  for (let n = 0; n < 32; n++) deep = { op: "and", rules: [deep] };
  invalid.push({ filter_json: deep });
  const menu = await views([
    view(),
    ...invalid.map((item, i) => view({ name: `过期${i}`, ...item })),
  ]);
  for (const i of invalid.keys())
    assert.throws(() => select(menu, `过期${i}`), /筛选|排序|失效|需要|不支持/);
  assert.deepEqual(select(menu, "检查中").filter_json, taskStatus);
});

test("dynamic multi-select uses wire values, supports undo and does not mutate older menu states", async () => {
  const menu = await edit();
  const wind = select(menu, "天气", "包含全部", /风$/);
  const both = select(wind, /雨雪$/);
  assert.deepEqual(select(both, /^应用/).filter_json, {
    field: "annotation.attribute.car.weather",
    op: "contains_all",
    value: ["wind", "rain,snow"],
  });
  assert.deepEqual(select(both, /风$/, /^应用/).filter_json.value, ["rain,snow"]);
  assert.deepEqual(select(wind, /^应用/).filter_json.value, ["wind"]);
  assert.deepEqual(select(menu, "天气", "缺失").filter_json, {
    field: "annotation.attribute.car.weather",
    op: "missing",
  });
  assert.deepEqual(select(menu, "导入", "等于", "否").filter_json.value, false);
  assert.deepEqual(select(menu, "任务状态", "等于", "待标注").filter_json, taskStatus);
  assert.deepEqual(select(menu, "任务状态", "等于空值").filter_json.value, null);
});

test("a previously saved option stays visible and can be removed even when the schema no longer lists it", async () => {
  const filter_json = {
    field: "annotation.attribute.car.weather",
    op: "contains_any",
    value: ["fog", "wind"],
  };
  const query = select(await views([view({ filter_json })]), "检查中");
  const chosen = select(await edit(query), /修改/, "包含任一", /fog/, /^应用/);
  assert.deepEqual(chosen.filter_json.value, ["wind"]);
  assert.deepEqual(query.filter_json.value, ["fog", "wind"]);
});

test("free input validates quoted lists, finite typed ranges and chronological order before apply", async () => {
  const menu = await edit();
  const text = select(menu, "类别", "属于");
  assert.deepEqual(text.submit('车辆，"路,口", "A""B"').filter_json.value, [
    "车辆",
    "路,口",
    'A"B',
  ]);
  for (const bad of ["", "car,", '"unclosed', "a,".repeat(200) + "a"])
    assert.throws(() => text.submit(bad), /引号|空值|200/);
  const range = select(menu, "速度", "区间");
  assert.deepEqual(range.submit("-.5, 1.2e2").filter_json.value, [-0.5, 120]);
  for (const bad of ["3,2", "3", "2,3,4", "0x1,2", "1e,3", "0,1e999"])
    assert.throws(() => range.submit(bad), /区间|数字/);
  assert.deepEqual(select(menu, "速度", "属于").submit("1, 2,3").filter_json.value, [1, 2, 3]);
  const dates = select(menu, "创建时间", "区间");
  assert.deepEqual(dates.submit("2024-02-29, 2024-03-01").filter_json.value, [
    "2024-02-29",
    "2024-03-01",
  ]);
  assert.throws(() => dates.submit("2024-03-01, 2024-03-01T07:00:00+08:00"), /起点/);
  assert.throws(() => dates.submit("2025-02-29, 2025-03-01"), /日期/);
});

test("nested edits and removal preserve group boundaries, search, sort priorities and return state", async () => {
  const original = select(await views([view()]), "检查中");
  const or = select(await edit(original), /添加.*OR/, "导入", "等于", "是");
  const both = select(await edit(or), /添加.*AND/, "速度", "大于").submit("12");
  assert.deepEqual(effectiveFilter(task, both), {
    op: "and",
    rules: [
      keyword,
      {
        op: "and",
        rules: [
          {
            op: "or",
            rules: [taskStatus, { field: "annotation.imported", op: "eq", value: true }],
          },
          { field: "annotation.attribute.car.speed", op: "gt", value: 12 },
        ],
      },
    ],
  });
  const removed = select(await edit(both), /待标注.*或/, /导入.*是/, "移除此条件");
  assert.deepEqual(removed.filter_json.rules[0], { op: "or", rules: [taskStatus] });
  const cleared = select(await edit(removed), "移除整组条件");
  assert.deepEqual(effectiveFilter(task, cleared), keyword);
  assert.deepEqual(cleared.sort_json, [updated, created]);
  assert.deepEqual(original.filter_json, taskStatus);
});

test("column toggles keep one visible column and sorting changes only the requested priority", async () => {
  const initial = start();
  const one = select(await edit(initial, "columns"), /分辨率$/);
  assert.deepEqual(one.columns_json, ["display_id"]);
  const columns = await edit(one, "columns");
  assert.throws(() => select(columns, /编号$/), /至少保留/);
  const two = select(columns, /未解决问题$/);
  const order = select(await edit(two, "sort"), "更新时间", "追加降序");
  assert.deepEqual(order.sort_json, [created, updated]);
  assert.deepEqual(order.columns_json, ["display_id", "unresolved_issue_count"]);
  assert.deepEqual(select(await edit(order, "sort"), "创建时间", /第 1 项改为降序/).sort_json, [
    { ...created, direction: "desc" },
    updated,
  ]);
  assert.deepEqual(select(await edit(order, "sort"), "创建时间", "移除此排序项").sort_json, [
    updated,
  ]);
  assert.deepEqual(initial.columns_json, ["display_id", "resolution"]);
});
