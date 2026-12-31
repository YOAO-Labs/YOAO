import assert from "node:assert/strict";
import { test } from "node:test";
import { entities, entityDetail } from "../src/features/entities.ts";
import {
  applyQuery,
  back,
  canDrill,
  changeArea,
  enter,
  load,
  projectPage,
} from "../src/features/browser.ts";

const projectId = "project-1";
const base = `/projects/${projectId}/data-manager`;
const query = {
  filter_json: { field: "annotation.class_name", op: "eq", value: "行人" },
  sort_json: [{ field: "annotation.updated_at", direction: "desc" }],
  columns_json: ["class_name", "task_location", "confidence", "attributes"],
  search: "行人",
  view: "personal-view",
};
const trackQuery = {
  ...query,
  sort_json: [],
  columns_json: ["track_id", "range", "coverage", "quality"],
};
const location = {
  project_id: projectId,
  task_id: "task-1",
  task_display_id: "T-1",
  batch_id: "batch-1",
  dataset_item_id: "item-1",
  data_type: "image",
  scene_id: "scene-1",
  scene_name: "十字路口",
  scene_frame_index: 0,
  focus_kind: "annotation",
  annotation_id: "object-1",
};
const object = {
  entity_key: "object:object-1",
  annotation_id: location.annotation_id,
  task_id: location.task_id,
  task_display_id: location.task_display_id,
  file_name: "全角　文件名.jpeg",
  class_name: "行人",
  tool_unit_id: "person",
  annotation_type: "bbox",
  source: "prediction_based",
  confidence: 0,
  attributes: { 眼镜: false, 颜色: "蓝", 手提物: ["包", "水杯"], 年龄: 0 },
  attribute_origins: { 颜色: "ai" },
  location,
};
const track = {
  entity_key: "track:compact:object-1",
  track_ref: "compact:object-1",
  track_id: "person-1",
  compact_annotation_id: "object-1",
  track_kind: "compact_video",
  class_name: "行人",
  start_frame: 0,
  end_frame: 9,
  occurrence_count: 1,
  keyframe_count: 3,
  distinct_frame_count: 2,
  distinct_task_count: 1,
  duplicate_frame_count: 1,
  outside_range_count: 1,
  occluded_count: 1,
  quality_issues: ["duplicate_keyframe"],
  sources: { annotation_sources: { manual: 1 }, keyframe_sources: { manual: 2, ai_tracker: 1 } },
  location: {
    project_id: projectId,
    task_id: "task-1",
    task_display_id: "T-1",
    data_type: "video",
    focus_kind: "track",
    track_id: "person-1",
    annotation_id: "object-1",
    video_frame_index: 0,
  },
};

function member(frame) {
  return {
    annotation_id: track.compact_annotation_id,
    task_id: track.location.task_id,
    task_display_id: track.location.task_display_id,
    class_name: track.class_name,
    source: "manual",
    keyframe_source: "manual",
    frame_index: frame,
    location: { ...track.location, video_frame_index: frame },
  };
}

function page(items, facets = {}) {
  return {
    items,
    total: items.length,
    limit: 50,
    next_cursor: null,
    facets: { matched_total: items.length, task_total: items.length ? 1 : 0, ...facets },
  };
}

function fact(facts, label) {
  return facts.find((entry) => entry.label === label)?.value;
}

const actor = { id: "viewer", edition: "team" };
const oldClass = '旧类 / 甲，"B" + ';
const sourceRule = {
  op: "or",
  rules: ["manual", "imported"].map((value) => ({ field: "annotation.source", op: "eq", value })),
};

function projectReader(queryEntities, classOperators = ["eq"]) {
  const project = {
    id: projectId,
    name: "行人跟踪",
    data_type: "video",
    type_key: "video_detection",
    status: "in_progress",
    total_tasks: 3,
    completed_tasks: 0,
    review_tasks: 0,
    in_progress_tasks: 0,
    ai_completed_tasks: 0,
  };
  return async (path, body) => {
    if (path.startsWith("/projects/query")) return { items: [project], has_more: false };
    if (path === `/projects/${projectId}/access`)
      return { project_id: projectId, user_id: actor.id, capabilities: ["project.read"] };
    if (path.startsWith(`${base}/schema?`)) {
      const scope = path.split("=")[1];
      const keys = scope === "tasks" ? ["file_name"] : ["class_name", "source", "attributes"];
      return {
        entity_scope: scope,
        available_entity_scopes: ["tasks", "objects", "tracks"],
        project_kind: { data_type: "video", type_key: "video_detection", scene_mode: false },
        columns: keys.map((key) => ({ key, label: key, group: "数据" })),
        default_columns: keys,
        sort_fields: [{ value: "annotation.class_name", label: "类别" }],
        filter_fields: [
          { key: "task.keyword", label: "关键词", value_type: "text", operators: ["contains"] },
          { key: "annotation.source", label: "来源", value_type: "select", operators: ["eq"] },
          {
            key: "annotation.class_name",
            label: "类别",
            value_type: "select",
            options: [{ label: "行人", value: "person" }],
            operators: classOperators,
          },
        ].map((field) => ({ group: "数据", ...field })),
      };
    }
    if (path.endsWith("/tasks/query")) return { items: [], has_more: false };
    assert.ok(path === `${base}/objects/query` || path === `${base}/tracks/query`);
    return queryEntities(path, body);
  };
}

for (const [scope, item] of [
  ["objects", object],
  ["tracks", track],
]) {
  test(`${scope}: historical class drill queries the server, preserving search, OR groups and return focus`, async () => {
    const requests = [];
    const cursor = `${scope}/+?甲`;
    const read = projectReader((path, body) => {
      assert.equal(path, `${base}/${scope}/query`);
      requests.push(body);
      const narrowed = body.filter_json.rules?.[1].op === "and";
      const row = narrowed ? { ...item, class_name: oldClass } : item;
      return {
        ...page([row], {
          by_class: { [oldClass]: 1, 已清空: 0 },
          by_tool_unit: { [oldClass]: 1 },
        }),
        next_cursor: body.cursor || narrowed ? null : cursor,
      };
    });
    const tasks = await enter(read, await projectPage(read), actor);
    const data = await changeArea(read, tasks, scope);
    const selected = await applyQuery(read, data, {
      ...data.query,
      search: "夜景",
      filter_json: sourceRule,
      columns_json: ["class_name", "attributes"],
      sort_json: [{ field: "annotation.class_name", direction: "desc" }],
    });
    const original = await load(read, selected, "next", actor);
    const stats = await changeArea(read, original, "statistics");
    assert.equal(canDrill(original), false);
    for (const [index, row] of stats.items.entries()) {
      stats.row = index;
      const actionable = row.values.group === "类别" && row.values.label === oldClass;
      assert.equal(canDrill(stats), actionable);
      if (!actionable) assert.equal(await enter(read, stats, actor), stats);
    }
    stats.row = stats.items.findIndex((row) => row.values.label === oldClass);
    const drilled = await enter(read, stats, actor);
    assert.equal(drilled.items[drilled.row].values.class_name, oldClass);
    assert.deepEqual(requests.at(-1), {
      cursor: null,
      sort_json: selected.query.sort_json,
      columns_json: selected.query.columns_json,
      limit: 50,
      filter_json: {
        op: "and",
        rules: [
          { field: "task.keyword", op: "contains", value: "夜景" },
          {
            op: "and",
            rules: [sourceRule, { field: "annotation.class_name", op: "eq", value: oldClass }],
          },
        ],
      },
    });
    const again = await changeArea(read, drilled, "statistics");
    again.row = stats.row;
    const repeated = await enter(read, again, actor);
    assert.deepEqual(requests.at(-1), requests.at(-2));
    assert.equal(back(await load(read, repeated, "refresh", actor)), stats);
    assert.equal(back(stats).cursor, cursor);
    assert.deepEqual(back(stats).query.filter_json, sourceRule);
  });
}

test("unavailable class equality and empty class distributions never offer drilldown", async () => {
  for (const [operators, by_class] of [
    [["exists"], { 旧类: 1 }],
    [["eq"], {}],
  ]) {
    const read = projectReader(() => page([object], { by_class }), operators);
    const tasks = await enter(read, await projectPage(read), actor);
    const stats = await changeArea(read, await changeArea(read, tasks, "objects"), "statistics");
    stats.row = stats.items.findIndex((row) => row.values.group === "类别");
    assert.equal(canDrill(stats), false);
    assert.equal(await enter(read, stats, actor), stats);
  }
});

test("statistics and scope switches re-read each cursor and refocus reordered entities by stable key", async () => {
  let reverse = false;
  const read = projectReader((path, body) => {
    const scope = path.endsWith("/objects/query") ? "objects" : "tracks";
    const row = scope === "objects" ? object : track;
    const cursor = `page/${scope}`;
    if (!body.cursor) return { ...page([row]), next_cursor: cursor };
    assert.equal(body.cursor, cursor);
    assert.equal(body.filter_json.value, scope);
    const ids = { annotation_id: "object-2" };
    const sibling = {
      ...row,
      entity_key: `${scope}:2`,
      location: { ...row.location, ...ids },
      ...(scope === "objects"
        ? ids
        : { track_ref: "compact:object-2", compact_annotation_id: "object-2" }),
    };
    return page(reverse ? [sibling, row] : [row, sibling]);
  });
  let current = await enter(read, await projectPage(read), actor);
  for (const scope of ["objects", "tracks"]) {
    const data = await changeArea(read, current, scope);
    const filtered = await applyQuery(read, data, scope);
    current = await load(read, filtered, "next", actor);
    current.row = 1;
    current.offset = 1;
    current = await changeArea(read, current, "statistics");
  }
  reverse = true;
  for (const scope of ["objects", "tracks"]) {
    current = await changeArea(read, current, scope);
    assert.equal(current.items[current.row].id, `${scope}:2`);
    assert.equal(current.offset, 1);
    assert.equal(current.cursor, `page/${scope}`);
    assert.equal((await load(read, current, "previous", actor)).cursor, null);
  }
});

test("object paging keeps the server order, opaque cursor, and whole-query distributions", async () => {
  const cursor = "opaque/+?&%甲=";
  const rows = Array.from({ length: 51 }, (_, n) => {
    const annotation_id = `object-${51 - n}`;
    return {
      ...object,
      annotation_id,
      entity_key: `object:${annotation_id}`,
      location: { ...location, annotation_id },
    };
  });
  const request = async (path, body) => {
    assert.equal(path, `${base}/objects/query`);
    const { filter_json, sort_json, columns_json } = query;
    const start = body.cursor === null ? 0 : 50;
    assert.deepEqual(body, {
      filter_json,
      sort_json,
      columns_json,
      limit: 50,
      cursor: start ? cursor : null,
    });
    return {
      items: rows.slice(start, start + body.limit),
      limit: body.limit,
      next_cursor: start ? null : cursor,
      total: 51,
      facets: {
        matched_total: 51,
        task_total: 1,
        by_class: { 行人: 51 },
        by_type: { bbox: 51 },
        by_tool_unit: { person: 51 },
      },
    };
  };
  const first = await entities(request, projectId, "objects", query, null);
  assert.equal(first.hasMore, true);
  const last = await entities(request, projectId, "objects", query, first.nextCursor);
  assert.equal(last.hasMore, false);
  assert.equal(last.total, 51);
  assert.deepEqual(
    [...first.items, ...last.items].map((row) => row.annotationId),
    rows.map((row) => row.annotation_id),
  );
  assert.equal(fact(last.facets, "行人"), "51 个对象");
  assert.equal(fact(last.facets, "2D 矩形框"), "51 个对象");
  assert.equal(fact(last.facets, "涉及任务"), "1 个任务");
  const [row] = last.items;
  assert.equal(row.values.task_location, "T-1 / 十字路口 / F0");
  assert.equal(row.values.confidence, "0.000");
  assert.equal(row.values.tool_geometry, "person / 2D 矩形框");
  assert.equal(row.values.source, "接受 AI 预标");
  assert.equal(row.values.annotation_id, "object-1");
});

test("object drilldown shows the dedicated location and every attribute, not the list preview", async () => {
  const {
    items: [row],
  } = await entities(async () => page([object]), projectId, "objects", query, null);
  const detail = await entityDetail(
    async (path, body) => {
      assert.equal(body, undefined);
      if (path === `${base}/objects/object-1/detail`) return { item: object };
      assert.equal(path, `${base}/objects/object-1/location`);
      return { ...location, scene_frame_index: 8, dataset_item_id: "item-8" };
    },
    projectId,
    row,
  );
  assert.equal(fact(detail.facts, "场景帧"), "F8");
  assert.equal(fact(detail.facts, "数据项 ID"), "item-8");
  assert.equal(fact(detail.facts, "文件"), object.file_name);
  assert.equal(fact(detail.facts, "颜色"), "蓝（AI）");
  assert.equal(fact(detail.facts, "年龄"), "0");
  assert.deepEqual(detail.members, []);
});

test("compact tracks with the same display ID stay separate; duplicate keyframes remain addressable", async () => {
  const sibling = {
    ...track,
    entity_key: "track:compact:object-2",
    track_ref: "compact:object-2",
    compact_annotation_id: "object-2",
    location: { ...track.location, annotation_id: "object-2" },
  };
  const result = await entities(
    async (path) => {
      assert.equal(path, `${base}/tracks/query`);
      return page([track, sibling], {
        by_quality: { duplicate_keyframe: 2 },
        by_source: { manual: 2 },
      });
    },
    projectId,
    "tracks",
    trackQuery,
    null,
  );
  const [row, other] = result.items;
  assert.notEqual(row.id, other.id);
  assert.equal(result.total, 2);
  assert.equal(fact(result.facets, "关键帧重复"), "2 条轨迹");
  assert.equal(row.values.range, "F0 - F9");
  assert.equal(row.values.coverage, "3 关键帧");
  assert.equal(row.values.sources, "人工标注 1");
  const detail = await entityDetail(
    async (path) => {
      assert.equal(path, `${base}/tracks/compact%3Aobject-1/detail`);
      return {
        track,
        members: [
          member(0),
          { ...member(9), keyframe_source: "ai_tracker", occluded: true },
          { ...member(9), outside: true },
        ],
      };
    },
    projectId,
    row,
  );
  assert.equal(fact(detail.facts, "实例"), "1");
  assert.equal(fact(detail.facts, "视频帧"), "F0");
  assert.deepEqual(
    detail.members.map((item) => item.values.visibility),
    ["可见", "遮挡", "不可见"],
  );
  assert.equal(new Set(detail.members.map((item) => item.id)).size, 3);
  assert.equal(detail.members[1].values.keyframe_source, "AI 跨帧追踪");
  assert.equal(fact(detail.members[1].facts, "视频帧"), "F9");
});

test("scene tracks use the opaque reference and each visible member's own location", async () => {
  const scene = {
    entity_key: "track:scene:/%2B?#+甲",
    track_ref: "scene:/%2B?#+甲",
    track_id: "shared",
    track_kind: "scene",
    occurrence_count: 2,
    distinct_frame_count: 1,
    distinct_task_count: 2,
    start_frame: 0,
    end_frame: null,
    quality_issues: ["duplicate_frame"],
    location: { ...location, focus_kind: "track", track_id: "shared" },
  };
  const {
    items: [row],
  } = await entities(async () => page([scene]), projectId, "tracks", trackQuery, null);
  assert.equal(row.values.coverage, "2 实例 / 1 帧");
  assert.equal(row.values.range, "F0 - …");
  const members = [2, 1].map((n) => {
    const ids = { annotation_id: `object-${n}`, task_id: `task-${n}`, task_display_id: `T-${n}` };
    return {
      ...ids,
      frame_index: 0,
      source: "manual",
      class_name: "行人",
      location: { ...scene.location, ...ids },
    };
  });
  const detail = await entityDetail(
    async (path) => {
      assert.equal(path, `${base}/tracks/scene%3A%2F%252B%3F%23%2B%E7%94%B2/detail`);
      return { track: scene, members };
    },
    projectId,
    row,
  );
  assert.deepEqual(
    detail.members.map((item) => fact(item.facts, "任务 ID")),
    ["task-2", "task-1"],
  );
  assert.equal(detail.members[0].values.task_location, "T-2 / 十字路口 / F0");
});

test("wrong projects, entity IDs, and member relationships never leak into the selected detail", async () => {
  const wrongProject = { ...location, project_id: "another-project" };
  const load = (item) => entities(async () => page([item]), projectId, "objects", query, null);
  await assert.rejects(load({ ...object, location: wrongProject }), /实体数据/);
  const {
    items: [row],
  } = await load(object);
  for (const [item, position] of [
    [{ ...object, annotation_id: "other" }, location],
    [{ ...object, location: wrongProject }, location],
    [object, wrongProject],
    [object, { ...location, task_id: "another-task" }],
    [object, { ...location, annotation_id: "other" }],
  ]) {
    await assert.rejects(
      entityDetail(
        async (path) => (path.endsWith("/detail") ? { item } : position),
        projectId,
        row,
      ),
      /实体数据/,
    );
  }
  const {
    items: [selected],
  } = await entities(async () => page([track]), projectId, "tracks", trackQuery, null);
  for (const response of [
    { track: { ...track, track_ref: "other" }, members: [] },
    { track: { ...track, location: { ...track.location, project_id: "other" } }, members: [] },
    { track, members: [{ ...member(0), location: { ...track.location, project_id: "other" } }] },
    { track, members: [{ ...member(0), location: { ...track.location, track_id: "other" } }] },
    { track, members: [{ ...member(0), annotation_id: "other" }] },
    { track, members: [{ ...member(0), frame_index: 9 }] },
  ]) {
    await assert.rejects(
      entityDetail(async () => response, projectId, selected),
      /实体数据/,
    );
  }
});

test("empty results are distinct from malformed cursor or facet data", async () => {
  const read = (body) => entities(async () => body, projectId, "objects", query, null);
  const empty = await read(page([]));
  assert.equal(empty.total, 0);
  assert.match(fact(empty.facets, "全部匹配"), /无数据/);
  await assert.rejects(read({ ...page([object]), next_cursor: "" }), /实体数据/);
  await assert.rejects(read(page([object], { by_class: { 行人: "1" } })), /实体数据/);
});
