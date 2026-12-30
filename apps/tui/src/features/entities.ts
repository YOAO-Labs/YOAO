import type {
  DataManagerEntityFacets,
  DataManagerEntityLocation,
  DataManagerEntityQueryRequest,
  DataManagerObjectDetailResponse,
  DataManagerObjectOut,
  DataManagerObjectQueryResponse,
  DataManagerTrackDetailResponse,
  DataManagerTrackMemberOut,
  DataManagerTrackOut,
  DataManagerTrackQueryResponse,
} from "@yoao/api-types";
import type { DataRow, Fact, Query } from "./model.ts";
import type { CursorPage, Request } from "./projects.ts";

export type EntityRow = DataRow &
  ({ kind: "objects"; annotationId: string } | { kind: "tracks"; trackRef: string });

export type EntityFacet = Fact & { classValue?: string; countValue?: number };

export const trackMemberColumns: [string, string][] = [
  ["task_location", "任务 / 帧"],
  ["annotation_id", "标注 ID"],
  ["class_name", "类别"],
  ["source", "标注来源"],
  ["keyframe_source", "关键帧来源"],
  ["visibility", "可见性"],
  ["attributes", "属性"],
];

const EMPTY = "—";
const SOURCES = {
  manual: "人工标注",
  prediction_based: "接受 AI 预标",
  ai_tracker: "AI 跨帧追踪",
  interpolated: "关键帧插值",
  imported: "外部导入",
  external_import: "外部导入",
};
const GEOMETRY = {
  bbox: "2D 矩形框",
  polygon: "多边形",
  polyline: "折线",
  keypoint: "关键点",
  rotated_bbox: "旋转框",
  brush: "画笔掩码",
  mask: "像素掩码",
  raster_mask: "栅格掩码",
  cuboid: "3D 立体框",
  box_3d: "3D 框",
  point_mask_3d: "点云掩码",
  classification: "分类标签",
};
const QUALITY = {
  missing_keyframes: "缺少关键帧",
  track_identity_mismatch: "轨迹标识不一致",
  inconsistent_class: "类别不一致",
  inconsistent_attributes: "属性不一致",
  multiple_scenes: "跨多个 Scene",
  duplicate_frame: "同帧重复",
  duplicate_keyframe: "关键帧重复",
  member_outside_interval: "成员超出轨迹区间",
};

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("服务器返回的实体数据格式不正确或与当前请求不符。");
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function count(value: unknown): number {
  check(typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
  return value;
}

function name(labels: Record<string, string>, key?: string | null): string {
  if (key == null) return EMPTY;
  check(typeof key === "string");
  return Object.hasOwn(labels, key) ? labels[key] : key;
}

function facets(scope: EntityRow["kind"], data: DataManagerEntityFacets): EntityFacet[] {
  const unit = scope === "objects" ? "个对象" : "条轨迹";
  const matched = count(data.matched_total);
  const group = scope === "objects" ? "当前筛选 · 对象" : "当前筛选 · 轨迹";
  const facts: EntityFacet[] = [
    { group, label: "全部匹配", value: `${matched} ${unit}${matched === 0 ? "（无数据）" : ""}` },
    { group, label: "涉及任务", value: `${count(data.task_total)} 个任务` },
  ];
  function distribution(
    group: string,
    dimension: "by_source" | "by_class" | "by_tool_unit" | "by_type" | "by_quality",
    labels?: Record<string, string>,
  ) {
    const values = data[dimension];
    if (values === undefined) return;
    check(record(values));
    const entries = Object.entries(values).sort((a, b) => b[1] - a[1]);
    if (!entries.length && matched) facts.push({ group, label: group, value: "无数据" });
    for (const [key, value] of entries) {
      const n = count(value);
      const fact: EntityFacet = {
        group,
        label: labels ? name(labels, key) : key,
        value: `${n} ${unit}`,
        countValue: n,
      };
      if (dimension === "by_class" && n > 0) fact.classValue = key;
      facts.push(fact);
    }
  }
  distribution("来源", "by_source", SOURCES);
  distribution("类别", "by_class");
  distribution("工具", "by_tool_unit");
  distribution("几何类型", "by_type", GEOMETRY);
  if (scope === "tracks") distribution("质量异常", "by_quality", QUALITY);
  return facts;
}

function attributeValue(value: unknown): string {
  if (Array.isArray(value)) return value.map(attributeValue).join(", ");
  if (record(value)) {
    return Object.entries(value)
      .map(([key, item]) => `${key}=${attributeValue(item)}`)
      .join("，");
  }
  return String(value ?? EMPTY);
}

function attributes({
  attributes = {},
  attribute_origins = {},
}: DataManagerObjectOut | DataManagerTrackOut | DataManagerTrackMemberOut) {
  check(record(attributes) && record(attribute_origins));
  const facts: Fact[] = [];
  const preview: string[] = [];
  for (const [label, item] of Object.entries(attributes)) {
    const value = attributeValue(item);
    const origin = attribute_origins[label];
    const suffix = origin === "ai" ? "（AI）" : origin === "human" ? "（人工）" : "";
    facts.push({ group: "属性", label, value: value + suffix });
    if (preview.length < 3) preview.push(`${label}=${value}`);
  }
  return { facts, summary: preview.join(" / ") || EMPTY };
}

function describe(
  group: string,
  fields: Record<string, string | number | null | undefined>,
): Fact[] {
  const facts: Fact[] = [];
  for (const [label, value] of Object.entries(fields)) {
    if (value == null) continue;
    check(typeof value === "string" || typeof value === "number");
    facts.push({ group, label, value: String(value) });
  }
  return facts;
}

function frame(index?: number | null): string | undefined {
  return index == null ? undefined : `F${count(index)}`;
}

function checkLocation(
  location: DataManagerEntityLocation,
  projectId: string,
  focus: DataManagerEntityLocation["focus_kind"],
) {
  check(
    location?.project_id === projectId &&
      location.focus_kind === focus &&
      nonempty(location.task_id) &&
      nonempty(location.task_display_id) &&
      nonempty(location.data_type),
  );
}

function taskLocation(location: DataManagerEntityLocation): string {
  return [
    location.task_display_id,
    location.scene_name,
    frame(location.scene_frame_index ?? location.video_frame_index),
  ]
    .filter(Boolean)
    .join(" / ");
}

function locationFacts(location: DataManagerEntityLocation): Fact[] {
  return describe("定位", {
    任务: location.task_display_id,
    "任务 ID": location.task_id,
    "项目 ID": location.project_id,
    "批次 ID": location.batch_id,
    "数据项 ID": location.dataset_item_id,
    数据类型: location.data_type,
    "标注 ID": location.annotation_id,
    "轨迹 ID": location.track_id,
    场景: location.scene_name,
    "场景 ID": location.scene_id,
    场景帧: frame(location.scene_frame_index),
    视频帧: frame(location.video_frame_index),
  });
}

function shortDate(value?: string | null): string {
  if (!value) return EMPTY;
  const date = new Date(value);
  check(Number.isFinite(date.getTime()));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function objectLocation(
  item: DataManagerObjectOut,
  projectId: string,
  location: DataManagerEntityLocation,
) {
  checkLocation(location, projectId, "annotation");
  check(
    location.annotation_id === item.annotation_id &&
      location.task_id === item.task_id &&
      location.track_id === item.track_id,
  );
}

function objectRow(
  item: DataManagerObjectOut,
  projectId: string,
  location = item.location,
): EntityRow {
  check(
    nonempty(item.entity_key) &&
      nonempty(item.annotation_id) &&
      nonempty(item.task_id) &&
      typeof item.class_name === "string" &&
      typeof item.tool_unit_id === "string" &&
      typeof item.annotation_type === "string" &&
      typeof item.source === "string" &&
      (item.confidence == null || Number.isFinite(item.confidence)) &&
      (item.imported === undefined || typeof item.imported === "boolean"),
  );
  objectLocation(item, projectId, item.location);
  if (location !== item.location) objectLocation(item, projectId, location);
  const attrs = attributes(item);
  const values = {
    class_name: item.class_name,
    source: name(SOURCES, item.source),
    tool_geometry: `${item.tool_unit_id} / ${name(GEOMETRY, item.annotation_type)}`,
    track_id: item.track_id ?? EMPTY,
    attributes: attrs.summary,
    task_location: taskLocation(location),
    feedback: count(item.unresolved_feedback_count ?? 0),
    updated_at: shortDate(item.updated_at),
    confidence: item.confidence?.toFixed(3) ?? EMPTY,
    created_by: item.created_by_name ?? EMPTY,
    annotation_id: item.annotation_id,
  };
  return {
    id: item.entity_key,
    kind: "objects",
    annotationId: item.annotation_id,
    values,
    facts: [
      ...describe("对象", {
        类别: values.class_name,
        来源: values.source,
        外部导入: item.imported ? "是" : "否",
        "工具 / 几何": values.tool_geometry,
        文件: item.file_name,
        置信度: values.confidence,
        未解决问题: values.feedback,
        创建者: values.created_by,
        "创建者 ID": item.created_by_id,
        创建时间: item.created_at,
        更新时间: item.updated_at,
        "父预测 ID": item.parent_prediction_id,
        "父标注 ID": item.parent_annotation_id,
      }),
      ...locationFacts(location),
      ...attrs.facts,
    ],
  };
}

function sourceSummary(values: Record<string, number> = {}): string {
  check(record(values));
  return (
    Object.entries(values)
      .filter(([, n]) => count(n) > 0)
      .map(([key, n]) => `${name(SOURCES, key)} ${n}`)
      .join(" / ") || EMPTY
  );
}

function trackRow(track: DataManagerTrackOut, projectId: string): EntityRow {
  const { location, quality_issues: issues = [], sources = {} } = track;
  const video = track.track_kind === "compact_video";
  checkLocation(location, projectId, "track");
  check(
    nonempty(track.entity_key) &&
      nonempty(track.track_ref) &&
      nonempty(track.track_id) &&
      location.track_id === track.track_id &&
      (video || track.track_kind === "scene") &&
      (!video ||
        (nonempty(track.compact_annotation_id) &&
          location.annotation_id === track.compact_annotation_id)) &&
      Array.isArray(issues) &&
      record(sources),
  );
  const attrs = attributes(track);
  const start = frame(track.start_frame);
  const end = frame(track.end_frame);
  const instances = count(track.occurrence_count ?? 0);
  const frames = count(track.distinct_frame_count ?? 0);
  const keyframes = count(track.keyframe_count ?? 0);
  const values = {
    track_id: track.track_id,
    class_name: track.class_name ?? "不一致",
    track_kind: video ? "视频轨迹" : "Scene 轨迹",
    range: start
      ? `${start} - ${end ?? "…"}`
      : issues.includes("multiple_scenes")
        ? "跨多个 Scene"
        : EMPTY,
    coverage: video ? `${keyframes} 关键帧` : `${instances} 实例 / ${frames} 帧`,
    visibility: `${count(track.outside_range_count ?? 0)} 不可见 / ${count(track.occluded_count ?? 0)} 遮挡`,
    sources: sourceSummary(sources.annotation_sources),
    attributes: attrs.summary,
    quality: issues.map((issue) => name(QUALITY, issue)).join(" / ") || "正常",
  };
  return {
    id: track.entity_key,
    kind: "tracks",
    trackRef: track.track_ref,
    values,
    facts: [
      ...describe("轨迹", {
        轨迹引用: track.track_ref,
        类型: values.track_kind,
        类别: values.class_name,
        工具: track.tool_unit_id,
        几何类型: name(GEOMETRY, track.annotation_type),
        范围: values.range,
        跨度: track.span == null ? null : `${count(track.span)} 帧`,
        实例: instances,
        涉及任务: count(track.distinct_task_count ?? 0),
        不同帧: frames,
        关键帧: keyframes,
        缺帧: count(track.missing_frame_count ?? 0),
        重复帧: count(track.duplicate_frame_count ?? 0),
        可见性: values.visibility,
        质量: values.quality,
        标注来源: values.sources,
        关键帧来源: sourceSummary(sources.keyframe_sources),
      }),
      ...locationFacts(location),
      ...attrs.facts,
    ],
  };
}

function trackMembers(
  projectId: string,
  track: DataManagerTrackOut,
  members: DataManagerTrackMemberOut[],
): DataRow[] {
  const occurrences = new Map<string, number>();
  return members.map((member) => {
    check(
      member &&
        nonempty(member.annotation_id) &&
        typeof member.class_name === "string" &&
        typeof member.source === "string",
    );
    const { location } = member;
    checkLocation(location, projectId, "track");
    const video = track.track_kind === "compact_video";
    check(
      location.track_id === track.track_id &&
        location.task_id === member.task_id &&
        location.annotation_id === member.annotation_id &&
        (!video ||
          (member.annotation_id === track.compact_annotation_id &&
            member.task_id === track.location.task_id)) &&
        (member.frame_index == null ||
          member.frame_index ===
            (video ? location.video_frame_index : location.scene_frame_index)) &&
        (member.outside === undefined || typeof member.outside === "boolean") &&
        (member.occluded === undefined || typeof member.occluded === "boolean"),
    );
    const key = `${member.annotation_id}:${member.frame_index ?? "-"}`;
    const occurrence = occurrences.get(key) ?? 0;
    occurrences.set(key, occurrence + 1);
    const attrs = attributes(member);
    const values = {
      task_location: taskLocation(location),
      annotation_id: member.annotation_id,
      class_name: member.class_name,
      source: name(SOURCES, member.source),
      keyframe_source: name(SOURCES, member.keyframe_source),
      visibility:
        [member.outside && "不可见", member.occluded && "遮挡"].filter(Boolean).join(" / ") ||
        "可见",
      attributes: attrs.summary,
    };
    return {
      id: occurrence ? `${key}:${occurrence}` : key,
      values,
      facts: [
        ...describe("成员", {
          类别: values.class_name,
          帧: frame(member.frame_index),
          标注来源: values.source,
          关键帧来源: values.keyframe_source,
          可见性: values.visibility,
        }),
        ...locationFacts(location),
        ...attrs.facts,
      ],
    };
  });
}

function path(projectId: string, scope: EntityRow["kind"]) {
  return `/projects/${encodeURIComponent(projectId)}/data-manager/${scope}`;
}

export async function entities(
  request: Request,
  projectId: string,
  scope: EntityRow["kind"],
  { filter_json, sort_json, columns_json }: Query,
  cursor: string | null,
): Promise<CursorPage<EntityRow> & { facets: EntityFacet[] }> {
  const body: DataManagerEntityQueryRequest = {
    filter_json,
    sort_json,
    columns_json,
    limit: 50,
    cursor,
  };
  const page = (await request(`${path(projectId, scope)}/query`, body)) as
    | DataManagerObjectQueryResponse
    | DataManagerTrackQueryResponse;
  check(Array.isArray(page?.items) && record(page.facets));
  const nextCursor = page.next_cursor ?? null;
  check(nextCursor === null || nonempty(nextCursor));
  const items = page.items.map((item: DataManagerObjectOut | DataManagerTrackOut) => {
    check(record(item));
    if ("track_ref" in item) {
      check(scope === "tracks");
      return trackRow(item, projectId);
    }
    check(scope === "objects");
    return objectRow(item, projectId);
  });
  return {
    items,
    nextCursor,
    hasMore: nextCursor !== null,
    total: count(page.total),
    facets: facets(scope, page.facets),
  };
}

export async function entityDetail(
  request: Request,
  projectId: string,
  row: EntityRow,
): Promise<{ facts: Fact[]; members: DataRow[] }> {
  const base = path(projectId, row.kind);
  if (row.kind === "objects") {
    const url = `${base}/${encodeURIComponent(row.annotationId)}`;
    const [detail, location] = (await Promise.all([
      request(`${url}/detail`),
      request(`${url}/location`),
    ])) as [DataManagerObjectDetailResponse, DataManagerEntityLocation];
    check(
      detail?.item?.annotation_id === row.annotationId &&
        detail.item.entity_key === row.id &&
        location,
    );
    return { facts: objectRow(detail.item, projectId, location).facts, members: [] };
  }
  const detail = (await request(
    `${base}/${encodeURIComponent(row.trackRef)}/detail`,
  )) as DataManagerTrackDetailResponse;
  check(
    detail?.track?.track_ref === row.trackRef &&
      detail.track.entity_key === row.id &&
      Array.isArray(detail.members),
  );
  return {
    facts: trackRow(detail.track, projectId).facts,
    members: trackMembers(projectId, detail.track, detail.members),
  };
}
