import type { ComponentProps } from "react";
import type { HistoryEntry } from "@/api/annotationHistory";
import type { AnnotationHistoryTimeline } from "@/components/AnnotationHistoryTimeline";

type Fixture = Pick<
  ComponentProps<typeof AnnotationHistoryTimeline>,
  "entries" | "scopeLabel" | "loading" | "error" | "presentation"
>;
const annotator = {
  id: "17363230-66b4-46be-ac8a-ae9984ca5601",
  name: "林澄",
  email: "lin@example.invalid",
  role: "employee",
  avatar_initial: "林",
  avatar_ref: "preset:pixel-06",
};
const reviewer = {
  id: "eec7cb01-ad6e-48d8-9704-a3aa17bae301",
  name: "陈屿",
  email: "chen@example.invalid",
  role: "employee",
  avatar_initial: "陈",
  avatar_ref: "preset:pixel-17",
};
const openedAt = Date.now();
const at = (minutesAgo: number) => new Date(openedAt - minutesAgo * 60_000).toISOString();

function audit(
  minutes: number,
  action: string,
  detail: HistoryEntry["detail"] = null,
  actor: HistoryEntry["actor"] = annotator,
): HistoryEntry {
  return {
    kind: "audit",
    timestamp: at(minutes),
    action,
    actor,
    detail,
    body: null,
    comment_id: null,
  };
}
function comment(
  minutes: number,
  actor: HistoryEntry["actor"],
  body: string,
  active = true,
): HistoryEntry {
  return {
    kind: "comment",
    timestamp: at(minutes),
    action: null,
    actor,
    body,
    comment_id: `2517ce59-3c4e-46c0-957b-${String(minutes).padStart(12, "0")}`,
    detail: { is_active: active },
  };
}

const created = audit(96, "annotation.create", { class_name: "行人" });
const adjusted = audit(18, "annotation.update", { fields: ["bbox"] });
const occlusion = audit(24, "annotation.attribute_change", {
  field_key: "遮挡",
  before: "无",
  after: "部分遮挡",
});
const submitted = audit(15, "task.submit");
const rejected = audit(
  33,
  "task.reject",
  { reason: "请沿外套轮廓收紧右侧边界，不要包含相邻骑行者。" },
  reviewer,
);
const review = [
  audit(2, "task.approve", null, reviewer),
  audit(7, "task.review_claim", null, reviewer),
  submitted,
  adjusted,
  occlusion,
  rejected,
  audit(39, "task.review_claim", null, reviewer),
  audit(42, "task.submit"),
  created,
];
const feedback = "雨伞挡住了右肩。请按可见轮廓收框，遮挡程度设为部分遮挡。";
const annotation = [
  adjusted,
  occlusion,
  comment(34, reviewer, feedback),
  audit(34, "annotation.comment_add", null, reviewer),
  created,
];
const replied = [
  comment(0, annotator, "已收紧右侧边界并更新遮挡属性，可以复核。"),
  audit(0.01, "annotation.comment_add"),
  ...annotation,
];
const withdrawn = [
  audit(1, "annotation.comment_delete", null, reviewer),
  comment(4, reviewer, "补充：左侧反光不是第二位行人。", false),
  audit(4.01, "annotation.comment_add", null, reviewer),
  ...annotation,
];
const classes = ["行人", "自行车", "交通信号灯", "机动车", "斑马线", "骑行者"];
const long = [
  ...review,
  audit(102, "task.reopen", null, reviewer),
  audit(114, "task.approve", null, reviewer),
  audit(116, "task.review_claim", null, reviewer),
  audit(118, "task.submit"),
  audit(124, "task.withdraw"),
  audit(126, "task.submit"),
  audit(132, "annotation.group", null, null),
  audit(138, "annotation.delete", { class_name: "机动车" }),
  ...Array.from({ length: 42 }, (_, i) =>
    audit(150 + i * 37, "annotation.create", { class_name: classes[i % classes.length] }),
  ),
];
const task = { scopeLabel: "本任务历史", presentation: "fill" } as const;
const selected = { scopeLabel: "当前标注历史", presentation: "fill" } as const;

type Scene = { id: string; label: string; props: Fixture };
export const defaultScene: Scene = {
  id: "annotation",
  label: "标注与评论",
  props: { ...selected, entries: annotation },
};
export const groups: { label: string; states: Scene[] }[] = [
  {
    label: "读取",
    states: [
      { id: "loading", label: "加载中", props: { ...task, entries: [], loading: true } },
      {
        id: "error",
        label: "加载失败",
        props: { ...task, entries: [], error: new Error("模拟读取失败") },
      },
    ],
  },
  {
    label: "任务历史",
    states: [
      { id: "empty", label: "暂无记录", props: { ...task, entries: [] } },
      { id: "first", label: "首次创建标注", props: { ...task, entries: [created] } },
      { id: "review", label: "一轮质检", props: { ...task, entries: review } },
      { id: "long", label: "长历史", props: { ...task, entries: long } },
    ],
  },
  {
    label: "当前标注",
    states: [
      defaultScene,
      { id: "reply", label: "新增回复", props: { ...selected, entries: replied } },
      { id: "withdrawn", label: "评论已撤回", props: { ...selected, entries: withdrawn } },
      {
        id: "bounded",
        label: "限高查看",
        props: { ...selected, presentation: "bounded", entries: replied },
      },
    ],
  },
];

export const states = groups.flatMap(({ states }) => states);
