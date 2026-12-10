import type { ReviewerDashboardStats, ReviewingBatchItem } from "@/api/dashboard";
import type { TaskListResponse } from "@/api/tasks";
import type { AnnotationResponse, TaskResponse, UserBrief } from "@/types";

function svgDataUri(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

const THUMB_NIGHT_ROAD = svgDataUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 200">` +
    `<rect width="320" height="200" fill="#101828"/>` +
    `<rect y="110" width="320" height="90" fill="#1d2939"/>` +
    `<polygon points="120,110 200,110 280,200 40,200" fill="#344054"/>` +
    `<line x1="160" y1="115" x2="160" y2="195" stroke="#f59e0b" stroke-width="3" stroke-dasharray="10 8"/>` +
    `<rect x="128" y="96" width="54" height="36" rx="4" fill="#475467" stroke="#38bdf8" stroke-width="2"/>` +
    `<circle cx="138" cy="118" r="4" fill="#ef4444"/><circle cx="172" cy="118" r="4" fill="#ef4444"/>` +
    `<rect x="214" y="102" width="46" height="44" rx="4" fill="#344054" stroke="#22c55e" stroke-width="2"/>` +
    `</svg>`,
);

const THUMB_WAYBILL_LIGHT = svgDataUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 200">` +
    `<rect width="320" height="200" fill="#fcfcfd"/>` +
    `<rect x="24" y="20" width="272" height="160" rx="6" fill="#ffffff" stroke="#e4e7ec"/>` +
    `<rect x="40" y="36" width="120" height="14" rx="2" fill="#111827"/>` +
    `<rect x="40" y="64" width="190" height="10" rx="2" fill="#98a2b3"/>` +
    `<rect x="40" y="84" width="160" height="10" rx="2" fill="#98a2b3"/>` +
    `<rect x="36" y="112" width="248" height="48" rx="4" fill="none" stroke="#2563eb" stroke-width="2"/>` +
    `<rect x="50" y="126" width="90" height="18" rx="2" fill="#1d2939"/>` +
    `<rect x="156" y="126" width="110" height="18" rx="2" fill="#667085"/>` +
    `</svg>`,
);

const THUMB_BATTERY_CELL = svgDataUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 200">` +
    `<rect width="320" height="200" fill="#0c192c"/>` +
    `<rect x="30" y="24" width="260" height="152" rx="8" fill="#1e3a5f"/>` +
    `<rect x="46" y="42" width="56" height="26" rx="3" fill="#cbd5e1"/>` +
    `<rect x="218" y="42" width="56" height="26" rx="3" fill="#cbd5e1"/>` +
    `<line x1="115" y1="88" x2="215" y2="146" stroke="#f97316" stroke-width="2.5"/>` +
    `<rect x="110" y="82" width="110" height="68" fill="none" stroke="#ef4444" stroke-width="2"/>` +
    `</svg>`,
);

const THUMB_RAIN_INTERCHANGE = svgDataUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 200">` +
    `<rect width="320" height="200" fill="#1e293b"/>` +
    `<rect y="100" width="320" height="100" fill="#334155"/>` +
    `<polygon points="90,100 230,100 310,200 10,200" fill="#475569"/>` +
    `<rect x="86" y="86" width="68" height="42" rx="4" fill="#64748b" stroke="#a855f7" stroke-width="2"/>` +
    `<rect x="188" y="92" width="44" height="34" rx="4" fill="#64748b" stroke="#38bdf8" stroke-width="2"/>` +
    `</svg>`,
);

const ANNOTATORS: Record<string, UserBrief> = {
  lin: {
    id: "u-lin",
    name: "林知夏",
    email: "lin.zhixia@yoao.local",
    role: "employee",
    avatar_initial: "林",
  },
  chen: {
    id: "u-chen",
    name: "陈志远",
    email: "chen.zhiyuan@yoao.local",
    role: "employee",
    avatar_initial: "陈",
  },
  zhou: {
    id: "u-zhou",
    name: "周明轩",
    email: "zhou.mingxuan@yoao.local",
    role: "employee",
    avatar_initial: "周",
  },
  xu: {
    id: "u-xu",
    name: "许佳宁",
    email: "xu.jianing@yoao.local",
    role: "employee",
    avatar_initial: "许",
  },
  shen: {
    id: "u-shen",
    name: "沈昊然",
    email: "shen.haoran@yoao.local",
    role: "employee",
    avatar_initial: "沈",
  },
};

export const REVIEWER_USER: UserBrief = {
  id: "u-reviewer",
  name: "陆清晏",
  email: "lu.qingyan@yoao.local",
  role: "employee",
  avatar_initial: "陆",
};

export const PRIMARY_PROJECT_ID = "proj-adas";
export const PRIMARY_BATCH_ID = "batch-014";
export const LONG_BATCH_ID = "batch-021";
export const EMPTY_BATCH_ID = "batch-019";

export const STANDARD_BATCHES: ReviewingBatchItem[] = [
  {
    batch_id: PRIMARY_BATCH_ID,
    batch_display_id: "B-014",
    batch_name: "夜间高架路口（二期）",
    project_id: PRIMARY_PROJECT_ID,
    project_name: "城市高架夜视检测",
    total_tasks: 50,
    review_tasks: 12,
    completed_tasks: 34,
    thumbnail_url: THUMB_NIGHT_ROAD,
    annotator: ANNOTATORS.lin,
  },
  {
    batch_id: "batch-015",
    batch_display_id: "B-015",
    batch_name: "雨雾立交匝道汇入",
    project_id: PRIMARY_PROJECT_ID,
    project_name: "城市高架夜视检测",
    total_tasks: 40,
    review_tasks: 18,
    completed_tasks: 19,
    thumbnail_url: THUMB_RAIN_INTERCHANGE,
    annotator: ANNOTATORS.chen,
  },
  {
    batch_id: EMPTY_BATCH_ID,
    batch_display_id: "B-019",
    batch_name: "园区晴天巡检补录",
    project_id: PRIMARY_PROJECT_ID,
    project_name: "城市高架夜视检测",
    total_tasks: 30,
    review_tasks: 0,
    completed_tasks: 28,
    thumbnail_url: THUMB_RAIN_INTERCHANGE,
    annotator: ANNOTATORS.zhou,
  },
  {
    batch_id: LONG_BATCH_ID,
    batch_display_id: "B-021",
    batch_name: "极耳焊印高速线抽检",
    project_id: "proj-battery",
    project_name: "锂电电芯外观缺陷质检",
    total_tasks: 160,
    review_tasks: 128,
    completed_tasks: 26,
    thumbnail_url: THUMB_BATTERY_CELL,
    annotator: ANNOTATORS.xu,
  },
  {
    batch_id: "batch-022",
    batch_display_id: "B-022",
    batch_name: "蓝膜划痕与凹坑复核",
    project_id: "proj-battery",
    project_name: "锂电电芯外观缺陷质检",
    total_tasks: 80,
    review_tasks: 22,
    completed_tasks: 58,
    thumbnail_url: THUMB_BATTERY_CELL,
    annotator: ANNOTATORS.shen,
  },
  {
    batch_id: "batch-031",
    batch_display_id: "B-031",
    batch_name: "手写快递面单难例",
    project_id: "proj-ocr",
    project_name: "物流运单 OCR 结构化",
    total_tasks: 60,
    review_tasks: 15,
    completed_tasks: 41,
    thumbnail_url: THUMB_WAYBILL_LIGHT,
    annotator: ANNOTATORS.lin,
  },
  {
    batch_id: "batch-032",
    batch_display_id: "B-032",
    batch_name: "折叠反光冷链运单",
    project_id: "proj-ocr",
    project_name: "物流运单 OCR 结构化",
    total_tasks: 45,
    review_tasks: 9,
    completed_tasks: 36,
    thumbnail_url: THUMB_WAYBILL_LIGHT,
    annotator: ANNOTATORS.chen,
  },
];

export const MANY_BATCHES: ReviewingBatchItem[] = (() => {
  const projects = [
    { id: "proj-adas", name: "城市高架夜视检测", thumb: THUMB_NIGHT_ROAD },
    { id: "proj-battery", name: "锂电电芯外观缺陷质检", thumb: THUMB_BATTERY_CELL },
    { id: "proj-ocr", name: "物流运单 OCR 结构化", thumb: THUMB_WAYBILL_LIGHT },
    { id: "proj-port", name: "港口集卡自动驾驶感知", thumb: THUMB_RAIN_INTERCHANGE },
    { id: "proj-pcb", name: "SMT 焊点 AOI 复判", thumb: THUMB_BATTERY_CELL },
  ];
  const staff = Object.values(ANNOTATORS);
  const topics = [
    "早高峰汇入路段",
    "隧道口强逆光",
    "暴雨反光路面",
    "夜间非机动车混行",
    "高架施工导流",
    "高速服务区入口",
  ];
  return Array.from({ length: 26 }, (_, idx) => {
    const project = projects[idx % projects.length];
    const total = 40 + (idx % 5) * 20;
    const review = 6 + ((idx * 7) % 28);
    const completed = Math.min(total - review, 8 + ((idx * 5) % 24));
    return {
      batch_id: `batch-many-${idx + 1}`,
      batch_display_id: `B-${String(101 + idx).padStart(3, "0")}`,
      batch_name: `${topics[idx % topics.length]} #${idx + 1}`,
      project_id: project.id,
      project_name: project.name,
      total_tasks: total,
      review_tasks: review,
      completed_tasks: completed,
      thumbnail_url: project.thumb,
      annotator: staff[idx % staff.length],
    };
  });
})();

export function buildReviewerStats(batches: ReviewingBatchItem[]): ReviewerDashboardStats {
  const pendingTotal = batches.reduce((sum, b) => sum + b.review_tasks, 0);
  return {
    pending_review_count: pendingTotal,
    today_reviewed: 47,
    approval_rate: 91.4,
    approval_rate_24h: 93.6,
    total_reviewed: 1842,
    pending_tasks: [],
    reviewing_batches: batches,
    median_review_duration_ms: 48_000,
    reopen_after_approve_rate: 1.8,
    weekly_compare_pct: 12,
    daily_review_counts: [32, 41, 38, 52, 44, 49, 47],
  };
}

interface TaskSeed {
  id: string;
  displayId: string;
  fileName: string;
  projectId: string;
  batchId: string;
  thumb: string;
  assignee: UserBrief;
  annotations: Array<{ className: string; confidence: number | null; fromAi: boolean }>;
  predictions: number;
  skipReason?: string | null;
  reopenedCount?: number;
}

const PRIMARY_TASK_SEEDS: TaskSeed[] = [
  {
    id: "task-01401",
    displayId: "T-01401",
    fileName: "cam_front_20261209_213418_f0042.jpg",
    projectId: PRIMARY_PROJECT_ID,
    batchId: PRIMARY_BATCH_ID,
    thumb: THUMB_NIGHT_ROAD,
    assignee: ANNOTATORS.lin,
    predictions: 6,
    annotations: [
      { className: "小型乘用车", confidence: 0.96, fromAi: true },
      { className: "重型卡车", confidence: 0.91, fromAi: true },
      { className: "电动两轮车", confidence: null, fromAi: false },
      { className: "行人", confidence: 0.78, fromAi: true },
      { className: "施工锥桶", confidence: null, fromAi: false },
      { className: "限速标志", confidence: 0.88, fromAi: true },
      { className: "导流护栏", confidence: null, fromAi: false },
      { className: "红绿灯-红", confidence: 0.93, fromAi: true },
    ],
  },
  {
    id: "task-01402",
    displayId: "T-01402",
    fileName: "cam_front_20261209_213422_f0048.jpg",
    projectId: PRIMARY_PROJECT_ID,
    batchId: PRIMARY_BATCH_ID,
    thumb: THUMB_NIGHT_ROAD,
    assignee: ANNOTATORS.lin,
    predictions: 4,
    reopenedCount: 1,
    annotations: [
      { className: "小型乘用车", confidence: 0.94, fromAi: true },
      { className: "公交车", confidence: 0.89, fromAi: true },
      { className: "电动两轮车", confidence: null, fromAi: false },
    ],
  },
  {
    id: "task-01403",
    displayId: "T-01403",
    fileName: "cam_front_20261209_213430_glare_f0061.jpg",
    projectId: PRIMARY_PROJECT_ID,
    batchId: PRIMARY_BATCH_ID,
    thumb: THUMB_WAYBILL_LIGHT,
    assignee: ANNOTATORS.lin,
    predictions: 1,
    skipReason: "夜间对向远光灯严重过曝，前方车道目标完全不可辨认",
    annotations: [],
  },
  {
    id: "task-01404",
    displayId: "T-01404",
    fileName: "cam_front_20261209_213504_f0093.jpg",
    projectId: PRIMARY_PROJECT_ID,
    batchId: PRIMARY_BATCH_ID,
    thumb: THUMB_RAIN_INTERCHANGE,
    assignee: ANNOTATORS.chen,
    predictions: 5,
    annotations: [
      { className: "小型乘用车", confidence: 0.92, fromAi: true },
      { className: "小型乘用车", confidence: 0.84, fromAi: true },
      { className: "施工锥桶", confidence: null, fromAi: false },
      { className: "临时指示牌", confidence: null, fromAi: false },
    ],
  },
  {
    id: "task-01405",
    displayId: "T-01405",
    fileName: "cam_front_20261209_213519_f0112.jpg",
    projectId: PRIMARY_PROJECT_ID,
    batchId: PRIMARY_BATCH_ID,
    thumb: THUMB_NIGHT_ROAD,
    assignee: ANNOTATORS.lin,
    predictions: 3,
    annotations: [
      { className: "重型卡车", confidence: 0.95, fromAi: true },
      { className: "行人", confidence: null, fromAi: false },
    ],
  },
  {
    id: "task-01406",
    displayId: "T-01406",
    fileName: "cam_front_20261209_213540_f0140.jpg",
    projectId: PRIMARY_PROJECT_ID,
    batchId: PRIMARY_BATCH_ID,
    thumb: THUMB_RAIN_INTERCHANGE,
    assignee: ANNOTATORS.chen,
    predictions: 7,
    annotations: [
      { className: "小型乘用车", confidence: 0.97, fromAi: true },
      { className: "小型乘用车", confidence: 0.91, fromAi: true },
      { className: "小型乘用车", confidence: 0.87, fromAi: true },
      { className: "电动两轮车", confidence: 0.72, fromAi: true },
      { className: "行人", confidence: null, fromAi: false },
      { className: "交通标志", confidence: 0.89, fromAi: true },
      { className: "防撞水马", confidence: null, fromAi: false },
    ],
  },
  {
    id: "task-01407",
    displayId: "T-01407",
    fileName: "cam_front_20261209_213602_f0171.jpg",
    projectId: PRIMARY_PROJECT_ID,
    batchId: PRIMARY_BATCH_ID,
    thumb: THUMB_NIGHT_ROAD,
    assignee: ANNOTATORS.lin,
    predictions: 2,
    annotations: [
      { className: "小型乘用车", confidence: 0.94, fromAi: true },
      { className: "导流护栏", confidence: null, fromAi: false },
    ],
  },
  {
    id: "task-01408",
    displayId: "T-01408",
    fileName: "cam_front_20261209_213618_f0199.jpg",
    projectId: PRIMARY_PROJECT_ID,
    batchId: PRIMARY_BATCH_ID,
    thumb: THUMB_WAYBILL_LIGHT,
    assignee: ANNOTATORS.lin,
    predictions: 4,
    annotations: [
      { className: "收件人姓名", confidence: 0.92, fromAi: true },
      { className: "运单条码", confidence: 0.98, fromAi: true },
      { className: "目的分拨编码", confidence: null, fromAi: false },
    ],
  },
  {
    id: "task-01409",
    displayId: "T-01409",
    fileName: "cam_front_20261209_213644_f0226.jpg",
    projectId: PRIMARY_PROJECT_ID,
    batchId: PRIMARY_BATCH_ID,
    thumb: THUMB_NIGHT_ROAD,
    assignee: ANNOTATORS.chen,
    predictions: 3,
    annotations: [
      { className: "重型卡车", confidence: 0.86, fromAi: true },
      { className: "小型乘用车", confidence: 0.91, fromAi: true },
    ],
  },
  {
    id: "task-01410",
    displayId: "T-01410",
    fileName: "cam_front_20261209_213701_f0255.jpg",
    projectId: PRIMARY_PROJECT_ID,
    batchId: PRIMARY_BATCH_ID,
    thumb: THUMB_RAIN_INTERCHANGE,
    assignee: ANNOTATORS.lin,
    predictions: 5,
    annotations: [
      { className: "小型乘用车", confidence: 0.95, fromAi: true },
      { className: "电动两轮车", confidence: null, fromAi: false },
      { className: "施工锥桶", confidence: 0.81, fromAi: true },
    ],
  },
  {
    id: "task-01411",
    displayId: "T-01411",
    fileName: "cam_front_20261209_213729_f0288.jpg",
    projectId: PRIMARY_PROJECT_ID,
    batchId: PRIMARY_BATCH_ID,
    thumb: THUMB_NIGHT_ROAD,
    assignee: ANNOTATORS.chen,
    predictions: 2,
    annotations: [{ className: "小型乘用车", confidence: 0.93, fromAi: true }],
  },
  {
    id: "task-01412",
    displayId: "T-01412",
    fileName: "cam_front_20261209_213805_f0314.jpg",
    projectId: PRIMARY_PROJECT_ID,
    batchId: PRIMARY_BATCH_ID,
    thumb: THUMB_NIGHT_ROAD,
    assignee: ANNOTATORS.lin,
    predictions: 4,
    annotations: [
      { className: "重型卡车", confidence: 0.9, fromAi: true },
      { className: "小型乘用车", confidence: 0.94, fromAi: true },
      { className: "限速标志", confidence: 0.87, fromAi: true },
    ],
  },
];

function makeTask(seed: TaskSeed): TaskResponse {
  return {
    id: seed.id,
    project_id: seed.projectId,
    display_id: seed.displayId,
    file_name: seed.fileName,
    file_url: null,
    file_type: "image",
    tags: [],
    status: "review",
    assignee_id: seed.assignee.id,
    assignee: seed.assignee,
    reviewer: REVIEWER_USER,
    is_labeled: seed.annotations.length > 0,
    overlap: 1,
    total_annotations: seed.annotations.length,
    total_predictions: seed.predictions,
    batch_id: seed.batchId,
    sequence_order: null,
    image_width: 1920,
    image_height: 1080,
    thumbnail_url: seed.thumb,
    blurhash: null,
    video_metadata: null,
    submitted_at: "2026-12-09T14:22:00Z",
    reviewer_id: REVIEWER_USER.id,
    reviewer_claimed_at: null,
    reviewed_at: null,
    reject_reason: null,
    skip_reason: seed.skipReason ?? null,
    skipped_at: seed.skipReason ? "2026-12-09T14:15:00Z" : null,
    reopened_count: seed.reopenedCount ?? 0,
    last_reopened_at: seed.reopenedCount ? "2026-12-09T12:10:00Z" : null,
    created_at: "2026-12-09T09:00:00Z",
    updated_at: "2026-12-09T14:22:00Z",
  };
}

function makeAnnotations(seed: TaskSeed): AnnotationResponse[] {
  return seed.annotations.map((ann, idx) => ({
    id: `${seed.id}-ann-${idx + 1}`,
    task_id: seed.id,
    project_id: seed.projectId,
    user_id: seed.assignee.id,
    source: ann.fromAi ? "prediction_accepted" : "manual",
    annotation_type: "bbox",
    class_name: ann.className,
    geometry: { type: "bbox", x: 0.12 + idx * 0.05, y: 0.2, w: 0.14, h: 0.18 },
    confidence: ann.confidence,
    parent_prediction_id: ann.fromAi ? `${seed.id}-pred-${idx + 1}` : null,
    parent_annotation_id: null,
    lead_time: 18.4,
    is_active: true,
    ground_truth: false,
    created_at: "2026-12-09T14:10:00Z",
    updated_at: "2026-12-09T14:20:00Z",
  }));
}

export const PRIMARY_TASKS: TaskResponse[] = PRIMARY_TASK_SEEDS.map(makeTask);
export const ASSIGNEE_FILTERED_TASKS: TaskResponse[] = PRIMARY_TASK_SEEDS.filter(
  (s) => s.assignee.id === ANNOTATORS.lin.id,
).map(makeTask);

export const LONG_TASK_SEEDS: TaskSeed[] = Array.from({ length: 32 }, (_, idx) => {
  const defectPool = ["极耳虚焊", "蓝膜划痕", "焊印偏位", "压痕凹坑", "异物残留", "封口毛刺"];
  const count = (idx % 5) + 1;
  return {
    id: `task-021${String(idx + 1).padStart(2, "0")}`,
    displayId: `T-021${String(idx + 1).padStart(2, "0")}`,
    fileName: `cell_line3_cam2_20261209_${String(9001 + idx)}.jpg`,
    projectId: "proj-battery",
    batchId: LONG_BATCH_ID,
    thumb: idx % 4 === 0 ? THUMB_WAYBILL_LIGHT : THUMB_BATTERY_CELL,
    assignee: idx % 2 === 0 ? ANNOTATORS.xu : ANNOTATORS.shen,
    predictions: count + 1,
    annotations: Array.from({ length: count }, (_, j) => ({
      className: defectPool[(idx + j) % defectPool.length],
      confidence: j % 2 === 0 ? 0.82 + ((idx + j) % 15) * 0.01 : null,
      fromAi: j % 2 === 0,
    })),
  };
});

export const LONG_TASKS: TaskResponse[] = LONG_TASK_SEEDS.map(makeTask);

export const ALL_ANNOTATIONS_BY_TASK: Record<string, AnnotationResponse[]> = Object.fromEntries(
  [...PRIMARY_TASK_SEEDS, ...LONG_TASK_SEEDS].map((seed) => [seed.id, makeAnnotations(seed)]),
);

export function makeTaskPage(
  items: TaskResponse[],
  total: number,
  hasMore = false,
): TaskListResponse {
  return {
    items,
    total,
    has_more: hasMore,
    next_cursor: hasMore ? "cursor-page-2" : null,
  };
}
