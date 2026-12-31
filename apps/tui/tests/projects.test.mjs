import assert from "node:assert/strict";
import { test } from "node:test";
import { matches, openProject, projects, tasks } from "../src/features/projects.ts";
import {
  applyQuery,
  back,
  changeArea,
  enter,
  load,
  projectAreas,
  projectPage,
} from "../src/features/browser.ts";
import { infoLines, table, wrap } from "../src/ui/table.ts";
import { pageActions, shortcuts } from "../src/ui/actions.ts";

const projectId = "00000000-0000-4000-8000-000000000001";
const taskId = "00000000-0000-4000-8000-000000000002";
const personId = "00000000-0000-4000-8000-000000000003";
const matchId = "00000000-0000-4000-8000-000000000004";
const opaqueCursor = "y/+&?%=甲";

const actor = { id: personId, edition: "team" };
const schema = {
  entity_scope: "tasks",
  available_entity_scopes: ["tasks", "objects"],
  project_kind: { data_type: "image", type_key: "image_detection", scene_mode: false },
  filter_fields: [
    {
      key: "task.keyword",
      label: "关键词",
      group: "任务",
      value_type: "text",
      operators: ["contains"],
      options: [],
    },
  ],
  sort_fields: [{ value: "task.created_at", label: "创建时间" }],
  columns: [
    { key: "assignee", label: "标注员", group: "人员" },
    { key: "file_name", label: "文件名", group: "任务" },
  ],
  default_columns: ["file_name", "assignee"],
  builtin_views: ["all"],
  metrics: [],
  tool_units: [],
};
const query = (search = "") => ({
  search,
  filter_json: {},
  sort_json: [{ field: "task.created_at", direction: "asc" }],
  columns_json: schema.default_columns,
  view: "全部任务",
});

function lastPage(items = [], total = null) {
  return { items, total, has_more: false, next_cursor: null };
}

test("project paging preserves the opaque cursor and requests the count only on the first page", async () => {
  const firstRow = {
    id: projectId,
    name: "道路目标识别",
    type_key: "image_detection",
    data_type: "image",
    status: "in_progress",
    total_tasks: 7,
    completed_tasks: 2,
    review_tasks: 1,
    in_progress_tasks: 3,
    ai_completed_tasks: 1,
  };
  const search = "  道路 + 夜景 & 雨  ";
  const request = async (...args) => {
    assert.equal(args.length, 1, "project queries must use GET");
    const { pathname, searchParams } = new URL(args[0], "https://platform.example");
    assert.equal(pathname, "/projects/query");
    assert.equal(searchParams.get("search"), search.trim());
    if (searchParams.has("cursor")) {
      assert.equal(searchParams.get("cursor"), opaqueCursor);
      assert.equal(searchParams.get("include_total"), "false");
      return lastPage();
    }
    assert.equal(searchParams.get("include_total"), "true");
    return { items: [firstRow], total: 21, has_more: true, next_cursor: opaqueCursor };
  };

  const first = await projects(request, null, search);
  assert.equal(first.total, 21);
  assert.equal(first.hasMore, true);
  assert.deepEqual(first.items[0], {
    id: projectId,
    title: "道路目标识别",
    typeKey: "image_detection",
    dataType: "image",
    status: "in_progress",
    totalTasks: 7,
    completedTasks: 2,
    reviewTasks: 1,
    inProgressTasks: 3,
    aiCompletedTasks: 1,
  });
  const last = await projects(request, first.nextCursor, search);
  assert.deepEqual(last, { items: [], total: null, nextCursor: null, hasMore: false });
});

test("a missing project.read grant stops before loading the schema", async () => {
  const request = async (...args) => {
    assert.deepEqual(args, [`/projects/${projectId}/access`]);
    return { project_id: projectId, user_id: personId, capabilities: ["task.read"] };
  };
  await assert.rejects(openProject(request, projectId, actor), /没有查看此项目的权限/);
});

test("openProject rejects schemas for a different scope and leaves transport errors intact", async () => {
  const transportError = new Error("test transport failure");
  const request = async (path) =>
    path.endsWith("/access")
      ? { project_id: projectId, user_id: personId, capabilities: ["project.read"] }
      : { ...schema, entity_scope: "objects", detail: "upstream internal message" };
  await assert.rejects(openProject(request, projectId, actor), /配置|范围|schema|结构/);
  await assert.rejects(
    openProject(
      async () => {
        throw transportError;
      },
      projectId,
      actor,
    ),
    (error) => error === transportError,
  );
});

test("task and match reads use the same schema-approved keyword and decode effective assignment", async () => {
  const filename = "路口_夜景 01.jpg";
  const request = async (path, body) => {
    if (path === `/projects/${projectId}/access`) {
      return { project_id: projectId, user_id: personId, capabilities: ["project.read"] };
    }
    if (path === `/projects/${projectId}/data-manager/schema?entity_scope=tasks`) return schema;
    assert.deepEqual(body.filter_json, {
      field: "task.keyword",
      op: "contains",
      value: "路口_夜景",
    });
    if (path === `/projects/${projectId}/tasks/query`) {
      assert.deepEqual(body.sort_json, [{ field: "task.created_at", direction: "asc" }]);
      assert.equal(body.include_total, true);
      return lastPage(
        [
          {
            id: taskId,
            project_id: projectId,
            display_id: "T-17",
            file_name: filename,
            status: "review",
            assignee: null,
            effective_assignee: { id: personId, name: "张三" },
            annotation_count: 2,
            prediction_count: 4,
            unresolved_issue_count: 1,
            comment_count: 3,
          },
        ],
        1,
      );
    }
    assert.equal(path, `/projects/${projectId}/tasks/${taskId}/data-manager/matches`);
    assert.equal(body.cursor, opaqueCursor);
    assert.equal(body.include_total, false);
    return {
      ...lastPage([
        {
          id: matchId,
          entity_kind: "prediction_shape",
          class_name: "车辆",
          shape_index: 0,
          frame_index: 0,
          attributes: { occluded: true },
        },
      ]),
      task_id: taskId,
    };
  };

  const opened = await openProject(request, projectId, actor);
  const page = await tasks(request, projectId, opened.schema, null, query("路口_夜景"));
  assert.equal(page.items[0].id, taskId);
  assert.equal(page.items[0].values.assignee, "张三");
  assert.equal(page.items[0].values.file_name, filename);
  assert.equal(page.items[0].values.status, "待审核");
  const result = await matches(
    request,
    projectId,
    taskId,
    opened.schema,
    opaqueCursor,
    query("路口_夜景"),
  );
  assert.equal(result.taskId, taskId);
  assert.deepEqual(result.items[0], {
    id: matchId,
    entityKind: "prediction_shape",
    shapeIndex: 0,
    trackId: null,
    className: "车辆",
    toolUnitId: null,
    annotationType: null,
    source: null,
    attributes: { occluded: true },
    frameIndex: 0,
  });
});

test("unsupported or overlong keywords never become unfiltered requests", async () => {
  const request = () => assert.fail("invalid search must not fetch a page");
  const withoutContains = {
    ...schema,
    filter_fields: [{ key: "task.keyword", value_type: "text", operators: ["eq"] }],
  };
  await assert.rejects(
    tasks(request, projectId, withoutContains, null, query("道路")),
    /不支持|搜索/,
  );
  await assert.rejects(tasks(request, projectId, schema, null, query("𠮷".repeat(201))), /200/);
  const page = await tasks(
    async (_path, body) => {
      assert.deepEqual(body.filter_json, {});
      return lastPage([], 0);
    },
    projectId,
    withoutContains,
    null,
    query("  "),
  );
  assert.equal(page.total, 0);
});

test("a restricted project keeps one cursor page, restores the selected task by ID and gates direct navigation", async () => {
  const row = (id) => ({
    project_id: projectId,
    id,
    display_id: id,
    status: "review",
    file_name: `全角文件名：路口${id}𠮷.jpg`,
    prediction_count: 0,
  });
  const project = {
    id: projectId,
    name: "测试",
    type_key: "image_detection",
    data_type: "image",
    status: "in_progress",
    total_tasks: 200,
    completed_tasks: 2,
    review_tasks: 5,
    in_progress_tasks: 0,
    ai_completed_tasks: 0,
  };
  let reverse = false;
  const read = async (url, body) => {
    if (url.startsWith("/projects/query")) return lastPage([project]);
    if (url.endsWith("/access"))
      return { project_id: projectId, user_id: personId, capabilities: ["project.read"] };
    if (url.endsWith("schema?entity_scope=tasks")) return schema;
    if (url.endsWith("schema?entity_scope=objects")) return { ...schema, entity_scope: "objects" };
    if (url.endsWith("/objects/query")) {
      assert.deepEqual(body.filter_json, {});
      return { items: [], total: 0, facets: { matched_total: 0, task_total: 0 } };
    }
    if (url.endsWith("/tasks/query")) {
      if (body.cursor !== null) {
        assert.equal(body.cursor, opaqueCursor);
        return lastPage((reverse ? ["T3", "T2"] : ["T2", "T3"]).map(row));
      }
      if (body.filter_json.value === "无匹配") return lastPage([], 0);
      return { items: [row("T1")], has_more: true, total: null, next_cursor: opaqueCursor };
    }
    if (url.endsWith("/T3/data-manager/matches")) return { ...lastPage([], 0), task_id: "T3" };
    assert.fail(`unexpected request: ${url}`);
  };
  const first = await enter(read, await projectPage(read), actor);
  const tabs = projectAreas(first);
  assert.doesNotMatch(tabs.map((tab) => tab.label).join(" "), /轨迹|成员/);
  assert.deepEqual(
    tabs.filter((tab) => tab.active).map((tab) => [tab.key, tab.label]),
    [["2", "任务"]],
  );
  await assert.rejects(changeArea(read, first, "members"), /无权/);
  await assert.rejects(changeArea(read, first, "tracks"), /不支持/);
  const filtered = await applyQuery(read, first, {
    ...query("路口"),
    columns_json: ["file_name"],
    sort_json: [{ field: "task.created_at", direction: "desc" }],
  });
  filtered.marked.add(filtered.items[0].id);
  const second = await load(read, filtered, "next", actor);
  second.marked.add(second.items[1].id);
  assert.equal(second.total, null);
  assert.deepEqual(
    second.items.map((r) => r.id),
    ["T2", "T3"],
  );
  second.row = 1;
  const details = await enter(read, second, actor);
  assert.equal(details.task.id, "T3");
  assert.equal(details.parent.cursor, opaqueCursor);
  const objects = await changeArea(read, details, "objects");
  reverse = true;
  const resumed = await changeArea(read, objects, "tasks");
  assert.equal(resumed.cursor, opaqueCursor);
  assert.equal(resumed.items[resumed.row].id, "T3");
  assert.deepEqual(resumed.query, filtered.query);
  assert.deepEqual([...resumed.marked], ["T1", "T3"]);
  assert.equal(back(resumed).kind, "projects");
  const refreshed = await load(read, details.parent, "refresh", actor);
  assert.equal(refreshed.items[refreshed.row].id, "T3");
  assert.equal((await load(read, refreshed, "previous", actor)).items[0].id, "T1");
  const sorted = await applyQuery(read, resumed, {
    ...resumed.query,
    sort_json: [{ field: "task.created_at", direction: "asc" }],
  });
  assert.deepEqual([...sorted.marked], ["T1", "T3"]);
  const empty = await applyQuery(read, sorted, "无匹配");
  assert.equal(empty.marked.size, 0);
  assert.equal(empty.total, 0);
  assert.equal(empty.history.length, 0);
  assert.equal(empty.cursor, null);
  const afterClear = await changeArea(read, await changeArea(read, empty, "objects"), "tasks");
  assert.equal(afterClear.marked.size, 0);
  assert.equal(afterClear.query.search, "无匹配");
  assert.equal(afterClear.total, 0);
  assert.ok(
    !pageActions(afterClear, false).some(([key]) => ["enter", "space", "a", "e"].includes(key)),
  );
  assert.match(infoLines(afterClear, 75).join(""), /无匹配/);
  const managed = {
    ...resumed,
    access: {
      ...resumed.access,
      isManager: true,
      capabilities: ["project.manage", "export.annotations"],
    },
  };
  const actions = pageActions(managed, true);
  const commands = new Map(shortcuts(managed, 36, actions, true, []).filter(Array.isArray).flat());
  assert.equal(commands.get("tab"), "切换导航与列表");
  assert.equal(commands.get("a"), "分派");
  assert.equal(commands.get("e"), "导出");
  assert.equal(commands.get("u"), "清空勾选");
  assert.equal(commands.get("3"), "对象");
  assert.equal(commands.has("4"), false);
  assert.match(infoLines(refreshed, 70).join(""), /全角文件名：路口T3𠮷.jpg/);

  const other = { id: "other", edition: "team" };
  const reopen = async (url, body) => {
    if (url.endsWith("/access"))
      return { project_id: projectId, user_id: other.id, capabilities: ["project.read"] };
    return read(url, body);
  };
  const fresh = await enter(reopen, back(resumed), other);
  assert.equal(fresh.marked.size, 0);
  assert.deepEqual(fresh.query, query());
  assert.equal(fresh.cursor, null);
});

test("narrow field windows keep a stable first column and preserve full-width filenames", () => {
  const text = "图Ａ𠮷像４.png";
  assert.deepEqual(wrap(text, 4), ["图Ａ", "𠮷像", "４.p", "ng"]);
  const screen = {
    columns: [
      ["display_id", "任务"],
      ["file_name", "文件名"],
      ["status", "状态"],
      ["last_activity_at", "最近活动"],
      ["assignee", "标注员"],
    ],
    items: [{ values: { display_id: "T3", file_name: text, status: "待审核", assignee: "张三" } }],
  };
  const small = table(screen, 40, 0);
  assert.equal(small.data[0].status, "待审核");
  assert.equal(small.data[0].file_name, text);
  assert.ok(small.columns.every((column) => column.width >= 8 * 8));
  assert.ok(small.columns.reduce((sum, column) => sum + column.width, 0) <= 38 * 8);
  const left = table(screen, 60, 0);
  assert.equal(left.data[0].file_name, text);
  assert.ok(left.more);
  const right = table(screen, 60, 3);
  assert.equal(right.data[0].display_id, "T3");
  assert.equal(right.data[0].assignee, "张三");
  assert.equal(right.more, false);
});

test("malformed pages cannot silently truncate results or surface another task's matches", async () => {
  await assert.rejects(
    tasks(async () => ({ ...lastPage(), has_more: true }), projectId, schema, null, query()),
    /任务列表格式不正确/,
  );
  await assert.rejects(
    matches(
      async () => ({ ...lastPage(), task_id: projectId }),
      projectId,
      taskId,
      schema,
      null,
      query(),
    ),
    /任务匹配结果格式不正确/,
  );
});
