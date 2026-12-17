import { ExternalLink } from "lucide-react";
import { Link, useLocation, useSearchParams } from "react-router-dom";

import type { LineageNode, NodeKind } from "@/api/modelLineage";
import { buttonVariants } from "@/components/shadcn/ui/button";
import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { Sheet, SheetContent, SheetTitle } from "@/components/shadcn/ui/sheet";
import { LineageNodePanel } from "./ModelLineagePage";
import { TrainingDatasetDetailBody } from "./TrainingDatasetPage";
import { TrainingModelDetailBody } from "./TrainingModelPage";

const VALID_LINEAGE_KINDS = new Set<NodeKind>([
  "dataset",
  "run",
  "attempt",
  "model",
  "deployment",
  "release",
  "recipe",
  "recipe_revision",
  "evaluation",
]);

export type LearningDrawerTarget =
  | { readonly kind: "model"; readonly id: string }
  | { readonly kind: "dataset"; readonly id: string }
  | { readonly kind: "lineage"; readonly lineageKind: NodeKind; readonly id: string };

export function parseLearningDrawer(raw: string | null): LearningDrawerTarget | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("model:")) {
    const id = trimmed.slice("model:".length).trim();
    return id ? { kind: "model", id } : null;
  }
  if (trimmed.startsWith("dataset:")) {
    const id = trimmed.slice("dataset:".length).trim();
    return id ? { kind: "dataset", id } : null;
  }
  if (trimmed.startsWith("lineage:")) {
    const rest = trimmed.slice("lineage:".length);
    const sep = rest.indexOf(":");
    if (sep <= 0) return null;
    const lineageKind = rest.slice(0, sep) as NodeKind;
    const id = rest.slice(sep + 1).trim();
    if (!id || !VALID_LINEAGE_KINDS.has(lineageKind)) return null;
    return { kind: "lineage", lineageKind, id };
  }
  return null;
}

export function serializeLearningDrawer(target: LearningDrawerTarget): string {
  if (target.kind === "lineage") return `lineage:${target.lineageKind}:${target.id}`;
  return `${target.kind}:${target.id}`;
}

export function learningDrawerUrl(
  pathname: string,
  currentParams: URLSearchParams,
  target: LearningDrawerTarget,
): string {
  const next = new URLSearchParams(currentParams);
  next.set("drawer", serializeLearningDrawer(target));
  const qs = next.toString();
  return qs ? `${pathname}?${qs}` : pathname;
}

const DRAWER_SCOPED_PARAMS = [
  "drawer",
  "model_view",
  "relation",
  "cursor",
  "before",
  "data_view",
  "data_class",
  "data_split",
  "data_kind",
  "data_page",
  "data_baseline",
  "data_change",
] as const;

export function clearLearningDrawerParams(params: URLSearchParams): URLSearchParams {
  const next = new URLSearchParams(params);
  for (const key of DRAWER_SCOPED_PARAMS) next.delete(key);
  return next;
}

function standaloneUrlForTarget(projectId: string, target: LearningDrawerTarget): string {
  const encodedProject = encodeURIComponent(projectId);
  const encodedId = encodeURIComponent(target.id);
  if (target.kind === "model") {
    return `/projects/${encodedProject}/learning/models/${encodedId}`;
  }
  if (target.kind === "dataset") {
    return `/projects/${encodedProject}/learning/data/${encodedId}`;
  }
  return `/projects/${encodedProject}/learning/lineage/${encodeURIComponent(target.lineageKind)}/${encodedId}`;
}

function titleForTarget(target: LearningDrawerTarget): string {
  if (target.kind === "model") return "模型详情与操作";
  if (target.kind === "dataset") return "训练数据详情";
  return "血缘与关联记录";
}

export function LearningDetailDrawer({
  projectId,
  target,
  onClose,
}: {
  projectId: string;
  target: LearningDrawerTarget | null;
  onClose: () => void;
}) {
  const location = useLocation();
  const [params] = useSearchParams();
  const buildDrawerNodeHref = (node: LineageNode) => {
    const next = new URLSearchParams(params);
    next.delete("cursor");
    next.delete("relation");
    if (node.kind === "model") {
      next.set("model_view", "records");
      return learningDrawerUrl(location.pathname, next, { kind: "model", id: node.id });
    }
    if (node.kind === "dataset") {
      next.delete("model_view");
      return learningDrawerUrl(location.pathname, next, { kind: "dataset", id: node.id });
    }
    next.delete("model_view");
    return learningDrawerUrl(location.pathname, next, {
      kind: "lineage",
      lineageKind: node.kind,
      id: node.id,
    });
  };

  return (
    <Sheet
      open={target !== null}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <SheetContent data-testid="learning-detail-drawer" className="w-full gap-0 p-0 sm:max-w-2xl">
        {target && (
          <>
            <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border py-(--sc-pad-panel-bar-y) ps-(--sc-pad-panel) pe-12">
              <SheetTitle className="min-w-0 truncate">{titleForTarget(target)}</SheetTitle>
              <Link
                to={standaloneUrlForTarget(projectId, target)}
                className={buttonVariants({ variant: "ghost", size: "sm" })}
              >
                <ExternalLink aria-hidden="true" className="size-3.5" />
                独立页查看
              </Link>
            </div>
            <ScrollArea className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-(--sc-pad-panel)">
              {target.kind === "model" && (
                <TrainingModelDetailBody
                  projectId={projectId}
                  modelId={target.id}
                  showOriginLink={false}
                  buildLineageNodeHref={buildDrawerNodeHref}
                />
              )}
              {target.kind === "dataset" && (
                <TrainingDatasetDetailBody
                  projectId={projectId}
                  datasetId={target.id}
                  onDeleted={onClose}
                  embedded
                />
              )}
              {target.kind === "lineage" && (
                <LineageNodePanel
                  projectId={projectId}
                  kind={target.lineageKind}
                  nodeId={target.id}
                  buildNodeHref={buildDrawerNodeHref}
                />
              )}
            </ScrollArea>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
