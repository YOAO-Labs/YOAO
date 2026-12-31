import type { RoundOut, Selection } from "@yoao/api-types";
import { learningPage } from "./ai-access.ts";
import {
  check,
  count,
  limit,
  pageInfo,
  query,
  uuid,
  type Content,
  type Link,
  type Route,
} from "./desk.ts";
import type { Request } from "./projects.ts";

export const tasks = { detect: "目标检测", segment: "实例分割" };
export type Task = keyof typeof tasks;
export const arms = { active: "主动建议", random_control: "随机对照" };
export type Arm = keyof typeof arms;
export type Sample = {
  ordinal: number;
  task_id: string;
  arm: Arm;
  width: number;
  height: number;
  sha256: string;
  derived_sha256: string;
  size_bytes: number;
  scene_id: string | null;
  group_task_ids: string[];
};

type Attempt = Pick<RoundOut, "id" | "status" | "completed_at" | "error_code" | "error_message"> & {
  ordinal: number;
  started_at: string | null;
  heartbeat_at: string | null;
  has_report: boolean;
};

type Spec = Omit<Selection, "model_version_id" | "deployment_id" | "sample_task_ids"> & {
  round_id: string;
  schema: number;
  task?: string;
  model_ref: {
    project_id: string;
    model_version_id: string;
    deployment_id: string;
    registry_id: string;
    task?: string;
    sha256: string;
    framework: string;
    framework_version: string;
    provenance?: { run_id?: string; attempt_id?: string; dataset_id?: string };
  };
  pool_size: number;
  candidate_count: number;
  exclusion_reference_count: number;
  samples: Sample[];
  omitted: { task_id: string; reason: string; representative_task_id?: string }[];
  profile_digest: string;
  preview_digest: string;
  issued_at: number;
  expires_at: number;
};
export type ActiveRound = Omit<RoundOut, "spec" | "attempts"> & { spec: Spec; attempts: Attempt[] };
export type Scope = { projectId: string; id: string; digest?: string };

export const base = (projectId: string) => `/projects/${uuid(projectId)}/active-learning-rounds`;
export const taskLink = (projectId: string, id: string): Link => ({
  kind: "task",
  projectId,
  taskId: uuid(id),
});

export async function readPage<T>(
  read: Request,
  path: string,
  cursor: string | null,
  filters: { task?: Task; limit?: number; archive?: "exclude" } = {},
) {
  const data = (await read(path + query({ limit, cursor, include_total: true, ...filters }))) as {
    items: T[];
    total: number | null;
    has_more: boolean;
    next_cursor: string | null;
  };
  return { items: data.items, page: pageInfo(data, cursor) };
}

export function activeTask(value = "detect"): Task | null {
  if (
    ["detect", "detection", "image-detection", "image_detection", "object_detection"].includes(
      value,
    )
  )
    return "detect";
  if (
    [
      "segment",
      "segmentation",
      "image-instance-segmentation",
      "image_instance_segmentation",
      "instance-segmentation",
      "instance_segmentation",
    ].includes(value)
  )
    return "segment";
  return null;
}

export function checkRound(r: ActiveRound, projectId: string, id: string): Task {
  check(
    r?.id === uuid(id) &&
      r.project_id === projectId &&
      r.spec?.round_id === id &&
      r.spec.model_ref?.project_id === projectId,
    "选样轮次或固定模型与项目不符，请刷新轮次列表",
  );
  const task = activeTask(r.spec.model_ref.task ?? r.spec.task);
  check(
    task &&
      (task === "segment" ? r.spec.schema === 2 && r.spec.task === "segment" : r.spec.schema === 1),
    "选样任务或规格不受支持",
  );
  check(typeof r.spec_digest === "string" && r.spec_digest.length > 0);
  return task;
}

export function checkSnapshot(r: ActiveRound, item: { round_id: string; spec_digest: string }) {
  check(
    item?.round_id === r.id && item.spec_digest === r.spec_digest,
    "选样记录与轮次或规格不符，请刷新轮次",
  );
}

export function sampleFor(r: ActiveRound, item: { ordinal: number; task_id: string; arm?: Arm }) {
  const sample = r.spec.samples[count(item.ordinal)];
  check(
    sample &&
      sample.task_id === item.task_id &&
      (item.arm === undefined || sample.arm === item.arm),
    "候选序号、任务或分组与冻结记录不符，请刷新轮次",
  );
  return sample;
}

export function roundPage(
  { projectId, id, digest }: Scope,
  title: string,
  render: (
    r: ActiveRound,
    task: Task,
    read: Request,
    path: string,
    cursor: string | null,
  ) => Promise<Content> | Content,
): Route {
  const path = `${base(projectId)}/${uuid(id)}`;
  return learningPage(projectId, title, async (read, cursor) => {
    const r = (await read(path)) as ActiveRound;
    const task = checkRound(r, projectId, id);
    check(digest === undefined || r.spec_digest === digest, "轮次规格已变化，请重新打开轮次");
    const { samples, candidate_count, omitted, pool_size } = r.spec;
    check(
      Array.isArray(samples) &&
        samples.length === count(candidate_count) &&
        Array.isArray(omitted) &&
        samples.length + omitted.length === count(pool_size),
      "候选数与冻结窗口不符，请刷新轮次",
    );
    samples.forEach((s, i) =>
      check(
        s.ordinal === i &&
          uuid(s.task_id) &&
          Object.hasOwn(arms, s.arm) &&
          Array.isArray(s.group_task_ids) &&
          s.group_task_ids.includes(s.task_id),
        "冻结候选序号或分组不符，请刷新轮次",
      ),
    );
    check(Array.isArray(r.attempts));
    for (const a of r.attempts)
      check(uuid(a.id) && count(a.ordinal) > 0 && typeof a.has_report === "boolean");
    return render(r, task, read, path, cursor);
  });
}
