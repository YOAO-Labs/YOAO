import type { ProjectPipeline, ProjectPipelineScope } from "@/api/projectPipelines";
import type { PipelineStagePayload } from "@/hooks/usePreannotation";
import { roleOf, type StageRole } from "../utils/pipelineGraph";

export const PIPELINE_SCOPE_LABELS: Record<ProjectPipelineScope, string> = {
  private: "项目私有",
  organization: "组织共享",
  public: "全局公共",
};

export interface PipelineModalityInfo {
  kind: "image" | "video";
  label: string;
  executionUnit?: "video" | "frame";
}

export function resolvePipelineModality(
  pipeline: Pick<ProjectPipeline, "stages">,
): PipelineModalityInfo {
  const root = pipeline.stages.find((s) => s.parent_stage == null) ?? pipeline.stages[0];
  const dt = root?.source?.data_type;
  const unit = root?.source?.execution_unit;
  if (dt === "video" || root?.task === "tracker") {
    const executionUnit = unit === "frame" ? "frame" : "video";
    return {
      kind: "video",
      executionUnit,
      label: executionUnit === "frame" ? "视频 · 逐帧检测" : "视频 · 整段追踪",
    };
  }
  return { kind: "image", label: "图像" };
}

export function describePipelineError(error: unknown, fallback = "操作未完成"): string {
  const detailRaw =
    error && typeof error === "object" && "detailRaw" in error
      ? (error as { detailRaw?: unknown }).detailRaw
      : undefined;
  if (
    detailRaw &&
    typeof detailRaw === "object" &&
    "unenabled_backends" in detailRaw &&
    Array.isArray((detailRaw as { unenabled_backends?: unknown }).unenabled_backends)
  ) {
    const ids = (detailRaw as { unenabled_backends: string[] }).unenabled_backends;
    return `目标项目尚未启用编排所需的模型服务（${ids.join("、")}）。请先在项目设置中启用对应服务，或编辑编排替换为已启用服务。`;
  }
  const status =
    error && typeof error === "object" && "status" in error
      ? (error as { status?: unknown }).status
      : undefined;
  const message = error instanceof Error && error.message.trim() ? error.message.trim() : "";
  if (status === 403) {
    return message
      ? `${message}。如需调整内容，可先复制为自己可编辑的编排。`
      : "当前账号没有编辑此编排的权限，可先复制为新编排后再修改。";
  }
  if (status === 404) {
    return "找不到该编排，可能已被删除或已超出当前账号可见范围。请返回列表刷新查看。";
  }
  if (message) {
    return `${message}。请检查配置或网络连接后重试。`;
  }
  return `${fallback}，请检查网络连接后重试。`;
}

export interface PipelineActorLike {
  id?: string | null;
  role?: string | null;
}

export function canEditPipeline(
  pipeline: Pick<ProjectPipeline, "scope" | "created_by">,
  user: PipelineActorLike | null | undefined,
): boolean {
  if (!user) return false;
  if (user.role === "super_admin") return true;
  if (user.id && pipeline.created_by === user.id) return true;
  if (pipeline.scope === "organization") return true;
  return false;
}

export function canCreatePublicPipeline(user: PipelineActorLike | null | undefined): boolean {
  return user?.role === "super_admin";
}

export function isProjectOwnedPrivatePipeline(
  pipeline: Pick<ProjectPipeline, "scope" | "project_id">,
  projectId: string,
): boolean {
  return pipeline.scope === "private" && pipeline.project_id === projectId;
}

export function formatDraftSavedAt(updatedAt: number, now = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((now - updatedAt) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  const d = new Date(updatedAt);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function filterProjectCompatiblePipelines(
  pipelines: readonly ProjectPipeline[],
  projectId: string,
  isVideo: boolean,
): ProjectPipeline[] {
  return pipelines.filter((p) => {
    if ((p.stages?.length ?? 0) === 0) return false;
    if (p.scope === "private" && p.project_id && p.project_id !== projectId) return false;
    const mod = resolvePipelineModality(p);
    if (isVideo) {
      return p.stages.length === 1;
    }
    return mod.kind !== "video";
  });
}

export function countMissingProjectBackends(
  stages: readonly PipelineStagePayload[],
  enabledBackendIds: ReadonlySet<string>,
): number {
  if (stages.length === 0) return 0;
  const missing = new Set<string>();
  for (const stage of stages) {
    if (stage.ml_backend_id && !enabledBackendIds.has(stage.ml_backend_id)) {
      missing.add(stage.ml_backend_id);
    }
  }
  return missing.size;
}

export function stageRoleSummary(stage: PipelineStagePayload): StageRole {
  if (stage.parent_stage == null) {
    return {
      label: stage.task === "tracker" ? "视频追踪" : "源检测",
      variant: "accent",
      icon: "box",
    };
  }
  return roleOf(stage);
}

export interface StageTreeNode {
  stage: PipelineStagePayload;
  displayNumber: number;
  depth: number;
  children: StageTreeNode[];
}

export function buildStageTree(stages: readonly PipelineStagePayload[]): {
  roots: StageTreeNode[];
  hasBranches: boolean;
} {
  if (stages.length === 0) return { roots: [], hasBranches: false };
  const sorted = stages.slice().sort((a, b) => a.stage - b.stage);
  const nodeByStage = new Map<number, StageTreeNode>();
  sorted.forEach((stage, idx) => {
    nodeByStage.set(stage.stage, {
      stage,
      displayNumber: idx + 1,
      depth: 0,
      children: [],
    });
  });

  const roots: StageTreeNode[] = [];
  for (const stage of sorted) {
    const node = nodeByStage.get(stage.stage)!;
    if (
      stage.parent_stage != null &&
      nodeByStage.has(stage.parent_stage) &&
      stage.parent_stage !== stage.stage
    ) {
      nodeByStage.get(stage.parent_stage)!.children.push(node);
    } else {
      roots.push(node);
    }
  }

  let hasBranches = roots.length > 1;
  const assignDepth = (node: StageTreeNode, depth: number, seen: Set<number>) => {
    if (seen.has(node.stage.stage)) return;
    seen.add(node.stage.stage);
    node.depth = depth;
    if (node.children.length > 1) hasBranches = true;
    for (const child of node.children) {
      assignDepth(child, depth + 1, seen);
    }
  };
  for (const root of roots) {
    assignDepth(root, 0, new Set());
  }

  return { roots, hasBranches };
}
