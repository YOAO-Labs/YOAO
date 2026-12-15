import { CopyableError } from "@/components/ui/CopyableError";
import { randomId } from "@/utils/id";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualListViewport } from "@/components/ui/VirtualListViewport";
import { listStyles } from "@/components/ui/listStyles";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { normalizeTask } from "@/api/generated/capabilityVocab.gen";
import { useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  learningPoliciesApi,
  type LearningPolicyOut,
  type LearningPolicySave,
  type LearningTask,
} from "@/api/learningPolicies";
import { trainingRunsApi } from "@/api/trainingRuns";
import { trainingDatasetsApi } from "@/api/trainingDatasets";
import { datasetParentReason } from "./datasetCompatibility";
import { instanceMaskBridge, supportsInstanceMaskBridge } from "../Training/trainingDatasetBridges";
import { PageHeader } from "@/components/layout/Page";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { ArrowRight } from "lucide-react";
import { LineageOriginLink } from "../Training/LineageOriginLink";
import { TrainingLoading } from "../Training/TrainingFeedback";
import { Badge } from "@/components/ui/Badge";
import { confirmDialog } from "@/components/ui/decisionDialog";
import { useAuthStore } from "@/stores/authStore";
import {
  recipeCandidate,
  initializationReference,
  trainingRecipesApi,
  type ReusableSnapshot,
  type TrainingReuseCandidate,
} from "@/api/trainingRecipes";
import {
  TrainingRecipeLibrary,
  TrainingRecipeStatus,
} from "@/pages/Training/TrainingRecipeLibrary";
import { TrainingReuseDialog } from "@/pages/Training/TrainingReuseDialog";
import {
  useTrainingSessionRevision,
  useTrainingViewOwner,
} from "@/pages/Training/trainingViewOwner";

const inputClass =
  "h-(--sc-ctrl-h-md) w-full rounded-md border border-border bg-background px-(--sc-ctrl-px-md) py-0 text-sm leading-none text-foreground";
const labels: Record<string, string> = {
  disabled: "已关闭",
  waiting: "等待变化",
  building: "冻结数据中",
  active: "自动实验进行中",
  cooldown: "冷却中",
  invalid_data: "数据需处理",
  suspended: "已停止触发",
  failed: "失败待处理",
  succeeded: "训练完成",
  cancelled: "已取消",
  queued: "实验排队中",
  running: "实验进行中",
  skipped: "未触发训练",
};
function policyStatusVariant(state: string): "danger" | "warning" | "success" | "default" {
  if (["failed", "invalid_data"].includes(state)) return "danger";
  if (["building", "active", "queued", "running", "suspended"].includes(state)) return "warning";
  if (["waiting", "succeeded"].includes(state)) return "success";
  return "default";
}

type Form = {
  enabled: boolean;
  parent: string;
  batch: string | null;
  framework: "ultralytics" | "libreyolo";
  base: string;
  threshold: string;
  interval: string;
  cooldown: string;
  parameters: Record<string, string>;
  originalParameters?: Record<string, string>;
  configuration?: LearningPolicySave["configuration"];
  origin?: LearningPolicySave["origin"];
  initialization?: LearningPolicySave["initialization"];
};
const empty: Form = {
  enabled: false,
  parent: "",
  batch: null,
  framework: "ultralytics",
  base: "",
  threshold: "",
  interval: "5",
  cooldown: "60",
  parameters: { epochs: "50", batch: "8", imgsz: "640", lr0: "0.01", seed: "42", patience: "50" },
};
function initial(policy: LearningPolicyOut | null): Form {
  if (!policy) return empty;
  const c = policy.config as {
    parent_id: string;
    batch_id?: string | null;
    template: { framework: Form["framework"]; base_model: { id: string } };
    min_changed_samples: number;
    check_interval_minutes: number;
    cooldown_minutes: number;
    parameters: Record<string, number>;
    configuration?: ReusableSnapshot["configuration"];
    origin?: LearningPolicySave["origin"];
    initialization?: ReusableSnapshot["initialization"];
  };
  return {
    enabled: policy.enabled,
    parent: c.parent_id,
    batch: c.batch_id ?? null,
    framework: c.template.framework,
    base: c.template.base_model.id,
    threshold: String(c.min_changed_samples),
    interval: String(c.check_interval_minutes),
    cooldown: String(c.cooldown_minutes),
    initialization: initializationReference(c.initialization),
    parameters: Object.fromEntries(Object.entries(c.parameters).map(([k, v]) => [k, String(v)])),
    originalParameters: Object.fromEntries(
      Object.entries(c.parameters).map(([k, v]) => [k, String(v)]),
    ),
    ...(c.configuration
      ? {
          configuration: {
            schema_id: c.configuration.identity.schema_id,
            schema_digest: c.configuration.identity.schema_digest,
            values: c.configuration.user_values,
          },
        }
      : {}),
    ...(c.origin
      ? {
          origin: {
            kind: "recipe" as const,
            recipe_id: c.origin.recipe_id,
            revision_id: c.origin.revision_id,
            digest: c.origin.digest,
          },
        }
      : {}),
  };
}

export function ProjectLearningPolicyPanel({
  projectId,
  taskAvailability,
}: {
  projectId: string;
  taskAvailability?: Record<LearningTask, boolean>;
}) {
  const [params, setParams] = useSearchParams();
  const task: LearningTask =
    params.get("policy_task") === "segment" ||
    (!params.has("policy_task") && taskAvailability?.detect === false)
      ? "segment"
      : "detect";
  const userId = useAuthStore((state) => state.user?.id ?? "");
  const token = useAuthStore((state) => state.token ?? "");
  const sessionRevision = useTrainingSessionRevision();
  const owner = useMemo(
    () => ({ projectId, userId, sessionToken: token, sessionRevision, task, key: randomId() }),
    [projectId, userId, token, sessionRevision, task],
  );
  return (
    <ProjectLearningPolicyContent
      key={owner.key}
      projectId={projectId}
      task={task}
      taskAvailability={taskAvailability}
      returnTo={params.get("returnTo")}
      onTask={(value) =>
        setParams((previous) => {
          const next = new URLSearchParams(previous);
          if (value === "detect") next.delete("policy_task");
          else next.set("policy_task", value);
          return next;
        })
      }
    />
  );
}

function ProjectLearningPolicyContent({
  projectId,
  task,
  onTask,
  taskAvailability,
  returnTo,
}: {
  projectId: string;
  task: LearningTask;
  onTask: (task: LearningTask) => void;
  taskAvailability?: Record<LearningTask, boolean>;
  returnTo?: string | null;
}) {
  const view = useTrainingViewOwner(projectId, `policy:${task}`);
  const supported = taskAvailability?.[task] !== false;
  const [scope] = useState(() => randomId());
  const queryClient = useQueryClient();
  const policy = useQuery({
    queryKey: ["learning-policy", projectId, task, scope],
    queryFn: async () => {
      view.assert();
      const value = await (task === "detect"
        ? learningPoliciesApi.get(projectId)
        : learningPoliciesApi.get(projectId, task));
      view.assert();
      if (value && (value.task ?? "detect") !== task)
        throw new Error("策略响应与所选任务不一致，请重新加载");
      return value;
    },
    refetchInterval: 3000,
  });
  const history = useInfiniteQuery({
    queryKey: ["learning-triggers", projectId, task, scope],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      learningPoliciesApi.triggers(projectId, pageParam, task, 20, { signal }),
    getNextPageParam: (lastPage) =>
      lastPage.has_more ? (lastPage.next_cursor ?? undefined) : undefined,
    refetchInterval: 3000,
  });
  const triggerItems = useMemo(
    () => history.data?.pages.flatMap((page) => page.items) ?? [],
    [history.data?.pages],
  );
  const triggerTotal = history.data?.pages[0]?.total ?? undefined;
  const triggerScrollRef = useRef<HTMLDivElement | null>(null);
  const triggerInfinite = useVirtualInfiniteList({
    itemCount: triggerItems.length,
    estimateSize: 88,
    hasNextPage: Boolean(history.hasNextPage),
    isFetchingNextPage: history.isFetchingNextPage,
    isFetchNextPageError: history.isFetchNextPageError,
    fetchNextPage: () => history.fetchNextPage(),
    resetKey: `${projectId}:${task}:${scope}`,
    scrollElementRef: triggerScrollRef,
    enabled: !history.isPending,
  });
  const catalog = useQuery({
    queryKey: ["training-catalog", projectId, scope],
    queryFn: () => trainingRunsApi.catalog(projectId),
  });
  const datasets = useInfiniteQuery({
    queryKey: ["policy-datasets", projectId, task, scope],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      trainingDatasetsApi.list(projectId, pageParam, undefined, { signal }, { task }, 20),
    getNextPageParam: (lastPage) =>
      lastPage.has_more ? (lastPage.next_cursor ?? undefined) : undefined,
  });
  const datasetItems = useMemo(
    () => datasets.data?.pages.flatMap((page) => page.items) ?? [],
    [datasets.data?.pages],
  );
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<Form>(empty);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");
  const [reuseBusy, setReuseBusy] = useState(false);
  const reuseLock = useRef(false);
  const [preview, setPreview] = useState<{
    candidate: TrainingReuseCandidate;
    before: ReusableSnapshot | null;
    draft: Form;
    revision: number;
  } | null>(null);
  const parameterSchema = useQuery({
    queryKey: ["policy-parameter-schema", projectId, task, scope, draft.framework, draft.base],
    queryFn: async ({ signal }) => {
      view.assert(signal);
      const schema = await trainingRunsApi.parameterSchema(projectId, draft.framework, draft.base, {
        signal,
      });
      view.assert(signal);
      if (schema.task !== task || schema.framework !== draft.framework)
        throw new Error("训练配置与当前任务或训练器不一致");
      return schema;
    },
    enabled:
      editing &&
      task === "segment" &&
      draft.framework === "ultralytics" &&
      draft.base === "yolo11n-seg" &&
      !draft.configuration,
    retry: false,
  });
  const parent = useQuery({
    queryKey: ["policy-parent", projectId, task, scope, draft.parent],
    queryFn: async ({ signal }) => {
      view.assert(signal);
      const result = await trainingDatasetsApi.getSummary(projectId, draft.parent, { signal });
      view.assert(signal);
      if (result.id !== draft.parent) throw new Error("初始划分数据响应与当前选择不一致");
      return result;
    },
    enabled: editing && task === "segment" && !!draft.parent,
    retry: false,
  });
  const selectedParent = parent.data ?? datasetItems.find((d) => d.id === draft.parent);
  const policyBridge =
    typeof policy.data?.config.bridge === "string" ? policy.data.config.bridge : undefined;
  const parentReason =
    task === "segment" && selectedParent
      ? datasetParentReason(selectedParent, task, policyBridge)
      : null;
  const nativeMaskSupported = supportsInstanceMaskBridge(catalog.data);
  const qualifiedSegmentBase = catalog.data?.items.some(
    (item) =>
      item.framework === "ultralytics" &&
      item.compatible !== false &&
      item.base_models.some((base) => base.id === "yolo11n-seg" && base.task === "segment"),
  );
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const refresh = () => {
    for (const key of [
      "learning-policy",
      "learning-triggers",
      "training-runs",
      "training-datasets",
    ])
      void queryClient.invalidateQueries({ queryKey: [key, projectId] });
  };
  const action = useMutation({
    mutationFn: async (kind: "save" | "disable" | "check" | "remove") => {
      view.assert();
      setError("");
      if (kind === "save") {
        if (!supported) throw new Error("项目尚未启用当前任务工具");
        if (task === "segment") {
          if (
            draft.framework !== "ultralytics" ||
            draft.base !== "yolo11n-seg" ||
            !qualifiedSegmentBase
          )
            throw new Error("实例分割自动训练仅支持已资格验证的 yolo11n-seg");
          if (!parent.isSuccess || parentReason)
            throw new Error(parentReason ?? "请等待初始划分数据核验完成");
          if (
            selectedParent?.contract_profile?.bridge === instanceMaskBridge &&
            !nativeMaskSupported
          )
            throw new Error("当前执行器未提供原生实例掩码桥接资格");
          if (
            !draft.configuration &&
            (!parameterSchema.data || parameterSchema.data.task !== "segment")
          )
            throw new Error("请等待读取完整分割训练配置");
        }
        for (const value of [draft.threshold, draft.interval, draft.cooldown])
          if (!value.trim() || !Number.isFinite(Number(value)))
            throw new Error("门槛、检查间隔和冷却时间必须为明确的有限数值");
        const numeric = Object.fromEntries(
          Object.entries(draft.parameters).map(([key, value]) => {
            if (!value.trim() || !Number.isFinite(Number(value)))
              throw new Error(`${key} 必须为明确的有限数值`);
            return [key, Number(value)];
          }),
        );
        const canonical =
          draft.configuration ??
          (task === "segment" && parameterSchema.data
            ? {
                schema_id: parameterSchema.data.schema_id,
                schema_digest: parameterSchema.data.schema_digest,
                values: {},
              }
            : undefined);
        const configuration = canonical
          ? {
              ...canonical,
              values: {
                ...canonical.values,
                ...Object.fromEntries(
                  Object.entries(numeric).filter(
                    ([key]) => draft.parameters[key] !== draft.originalParameters?.[key],
                  ),
                ),
              },
            }
          : null;
        const body: LearningPolicySave = {
          expected_revision: revision,
          ...(task === "segment" ? { task } : {}),
          enabled: draft.enabled,
          parent_id: draft.parent,
          batch_id: draft.batch,
          framework: draft.framework,
          base_model: draft.base,
          ...(configuration
            ? { configuration }
            : { parameters: numeric as LearningPolicySave["parameters"] }),
          ...(draft.origin ? { origin: draft.origin } : {}),
          ...(draft.initialization ? { initialization: draft.initialization } : {}),
          min_changed_samples: Number(draft.threshold),
          check_interval_minutes: Number(draft.interval),
          cooldown_minutes: Number(draft.cooldown),
        };
        await learningPoliciesApi.save(projectId, body);
      } else if (kind === "disable")
        await (task === "detect"
          ? learningPoliciesApi.disable(projectId, policy.data!.revision)
          : learningPoliciesApi.disable(projectId, policy.data!.revision, task));
      else if (kind === "check")
        await (task === "detect"
          ? learningPoliciesApi.check(projectId)
          : learningPoliciesApi.check(projectId, task));
      else if (
        await confirmDialog({
          title: "删除自动策略与触发记录",
          description: "仅在没有被引用的实验后删除。训练数据与当前项目发布保留。",
          confirmLabel: "删除策略",
          tone: "danger",
        })
      ) {
        view.assert();
        await (task === "detect"
          ? learningPoliciesApi.remove(projectId)
          : learningPoliciesApi.remove(projectId, task));
      }
    },
    onSuccess: () => {
      if (!view.owns()) return;
      setEditing(false);
      refresh();
    },
    onError: (e: Error) => {
      if (!view.owns()) return;
      setError(e.message);
      refresh();
    },
  });
  const begin = () => {
    setDraft(initial(policy.data ?? null));
    setRevision(policy.data?.revision ?? 0);
    setEditing(true);
    setError("");
  };
  const change = (
    key:
      | "enabled"
      | "parent"
      | "batch"
      | "framework"
      | "base"
      | "threshold"
      | "interval"
      | "cooldown",
    value: string | boolean,
  ) => setDraft((d) => ({ ...d, [key]: value }));
  const template = catalog.data?.items.find((t) => t.framework === draft.framework);
  const currentConfig = policy.data?.config as
    | { min_changed_samples?: number; check_interval_minutes?: number; cooldown_minutes?: number }
    | undefined;
  const busy = action.isPending || reuseBusy || !!preview;
  const previewRecipe = async (candidate: TrainingReuseCandidate) => {
    if (!editing || busy || reuseLock.current) return;
    const captured = draftRef.current;
    const capturedRevision = revision;
    reuseLock.current = true;
    setReuseBusy(true);
    setError("");
    try {
      const latest = recipeCandidate(
        await trainingRecipesApi.get(
          projectId,
          candidate.origin.recipe_id!,
          candidate.origin.revision_id!,
        ),
      );
      view.assert();
      if (!latest.compatible) throw new Error(latest.incompatibility ?? "配方不兼容");
      if (
        normalizeTask(
          (latest.snapshot as ReusableSnapshot).configuration.identity.task ?? "detect",
        ) !== task
      )
        throw new Error("配方任务与当前自动训练任务不同");
      let before: ReusableSnapshot | null = null;
      if (captured.configuration)
        before = await trainingRecipesApi.resolve(projectId, {
          framework: captured.framework,
          base_model: captured.base,
          ...(captured.initialization ? { initialization: captured.initialization } : {}),
          configuration: {
            ...captured.configuration,
            values: {
              ...captured.configuration.values,
              ...Object.fromEntries(
                Object.entries(captured.parameters)
                  .filter(([key, value]) => value !== captured.originalParameters?.[key])
                  .map(([key, value]) => {
                    if (!value.trim() || !Number.isFinite(Number(value)))
                      throw new Error("请先修正当前参数");
                    return [key, Number(value)];
                  }),
              ),
            },
          },
        });
      if (view.owns() && draftRef.current === captured)
        setPreview({ candidate: latest, before, draft: captured, revision: capturedRevision });
    } catch (reason) {
      if (view.owns() && draftRef.current === captured)
        setError(reason instanceof Error ? reason.message : "核对失败");
    } finally {
      reuseLock.current = false;
      if (view.owns()) setReuseBusy(false);
    }
  };
  const acceptRecipe = async () => {
    if (
      !preview ||
      reuseLock.current ||
      draftRef.current !== preview.draft ||
      revision !== preview.revision
    )
      return;
    reuseLock.current = true;
    setReuseBusy(true);
    setError("");
    try {
      const latest = recipeCandidate(
        await trainingRecipesApi.get(
          projectId,
          preview.candidate.origin.recipe_id!,
          preview.candidate.origin.revision_id!,
        ),
      );
      view.assert();
      if (!latest.compatible || latest.snapshot_digest !== preview.candidate.snapshot_digest)
        throw new Error(latest.incompatibility ?? "配方已变化");
      if (
        normalizeTask(
          (latest.snapshot as ReusableSnapshot).configuration.identity.task ?? "detect",
        ) !== task
      )
        throw new Error("配方任务与当前自动训练任务不同");
      const current = await (task === "detect"
        ? learningPoliciesApi.get(projectId)
        : learningPoliciesApi.get(projectId, task));
      if (current && (current.task ?? "detect") !== task)
        throw new Error("策略响应与所选任务不一致，请重新加载");
      if ((current?.revision ?? 0) !== preview.revision)
        throw new Error("策略已变化，保留编辑内容；请刷新后再采纳");
      if (!view.owns() || draftRef.current !== preview.draft) return;
      const snapshot = latest.snapshot as ReusableSnapshot;
      const parameters = Object.fromEntries(
        Object.entries(snapshot.configuration.effective_values)
          .filter(([key]) => ["epochs", "batch", "imgsz", "lr0", "seed", "patience"].includes(key))
          .map(([key, value]) => [key, String(value)]),
      );
      setDraft({
        ...preview.draft,
        framework: snapshot.framework,
        base: snapshot.base_model.id,
        parameters,
        originalParameters: parameters,
        configuration: {
          schema_id: snapshot.configuration.identity.schema_id,
          schema_digest: snapshot.configuration.identity.schema_digest,
          values: snapshot.configuration.user_values,
        },
        origin: latest.origin,
        initialization: initializationReference(snapshot.initialization),
      });
      setPreview(null);
    } catch (reason) {
      if (view.owns()) setError(reason instanceof Error ? reason.message : "采纳失败");
    } finally {
      reuseLock.current = false;
      if (view.owns()) setReuseBusy(false);
    }
  };
  return (
    <section aria-labelledby="learning-policy-title">
      <PageHeader
        headingId="learning-policy-title"
        title="自动训练"
        description="按已审核数据增量自动触发训练。"
        hints={[
          {
            kind: "help",
            label: "查看自动训练计数规则",
            content:
              "仅统计已审核图片在训练分区的新增或修正内容，相同图片去重合并；各任务独立保存策略与基线，同项目自动训练串行执行。",
          },
          {
            kind: "caution",
            label: "查看候选模型发布限制",
            content: "自动训练完成后不会自动替换预标模型，仍须由负责人人工注册、试用并发布。",
          },
        ]}
        meta={
          <Badge
            dot
            variant={
              policy.error
                ? "danger"
                : policy.data
                  ? policyStatusVariant(policy.data.state)
                  : "default"
            }
          >
            {policy.isPending
              ? "正在读取策略…"
              : policy.error
                ? "策略状态读取失败"
                : policy.data
                  ? (labels[policy.data.state] ?? policy.data.state)
                  : "尚未配置 · 默认关闭"}
          </Badge>
        }
        actions={
          <>
            <LineageOriginLink projectId={projectId} returnTo={returnTo ?? null} />
            {!editing && policy.data && (
              <>
                <Button
                  size="sm"
                  variant="default"
                  onClick={() => action.mutate("check")}
                  disabled={busy}
                >
                  立即检查与同步
                </Button>
                {policy.data.enabled ? (
                  <Button
                    size="sm"
                    variant="default"
                    onClick={() => action.mutate("disable")}
                    disabled={busy}
                  >
                    关闭自动训练
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => action.mutate("remove")}
                    disabled={busy}
                  >
                    删除策略与记录
                  </Button>
                )}
              </>
            )}
            {!editing && (
              <Button
                size="sm"
                variant="primary"
                onClick={begin}
                disabled={busy || policy.isPending || !catalog.data?.enabled || !supported}
              >
                {policy.data ? "编辑自动策略" : "配置自动策略"}
              </Button>
            )}
          </>
        }
      />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <SegmentedControl
          aria-label="自动训练任务"
          value={task}
          onValueChange={(value) => {
            if (value) onTask(value as LearningTask);
          }}
        >
          <SegmentedControlItem value="detect" disabled={taskAvailability?.detect === false}>
            目标检测
          </SegmentedControlItem>
          <SegmentedControlItem value="segment" disabled={taskAvailability?.segment === false}>
            实例分割
          </SegmentedControlItem>
        </SegmentedControl>
      </div>
      <div className="space-y-5">
        {(policy.error || catalog.error || history.error || error) && (
          <p role="alert" className="text-sm text-status-danger">
            <CopyableError
              message={
                error || policy.error?.message || catalog.error?.message || history.error?.message
              }
            />
          </p>
        )}
        {!supported && (
          <p className="text-xs text-status-caution">
            项目尚未启用当前任务工具，仍可关闭已有策略。
          </p>
        )}
        {policy.isPending && <TrainingLoading label="正在加载自动训练策略…" rows={2} />}
        {!policy.isPending && !policy.error && !policy.data && !editing && (
          <div className="rounded-lg bg-muted/40 p-4 sm:p-5">
            <h2 className="text-sm font-medium">按已审核数据的变化触发训练</h2>
            <ol
              aria-label="自动训练流程"
              className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 text-xs text-muted-foreground"
            >
              <li className="flex items-center gap-3">
                审核后数据变化
                <ArrowRight aria-hidden="true" className="size-3" />
              </li>
              <li className="flex items-center gap-3">
                冻结数据版本
                <ArrowRight aria-hidden="true" className="size-3" />
              </li>
              <li>排队训练</li>
            </ol>
            <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
              配置样本门槛、检查间隔与冷却时间。模型发布继续由负责人确认。
            </p>
          </div>
        )}
        {policy.data && (
          <div className="space-y-3 text-xs">
            <dl className="grid grid-cols-2 gap-4 rounded-lg bg-muted/40 p-4 sm:grid-cols-4">
              {[
                ["策略修订", policy.data.revision, ""],
                ["变化样本门槛", currentConfig?.min_changed_samples, "个"],
                ["检查间隔", currentConfig?.check_interval_minutes, "分钟"],
                ["冷却时间", currentConfig?.cooldown_minutes, "分钟"],
              ].map(([label, value, unit]) => (
                <div key={String(label)}>
                  <dt className="text-xs text-muted-foreground">{label}</dt>
                  <dd className="mt-1 font-sans text-sm font-semibold tabular-nums">
                    {value ?? "—"}
                    <span className="ml-1 text-xs font-normal text-muted-foreground">{unit}</span>
                  </dd>
                </div>
              ))}
            </dl>
            <p className="text-muted-foreground">{policy.data.message}</p>
            {initial(policy.data).origin && (
              <TrainingRecipeStatus projectId={projectId} origin={initial(policy.data).origin!} />
            )}
            {initial(policy.data).initialization?.kind === "trained_model" && (
              <p className="flex flex-wrap items-center gap-x-1 text-xs text-muted-foreground">
                初始化候选
                <CopyValueButton
                  value={initial(policy.data).initialization?.model_version_id}
                  kind="id"
                  label="复制初始化模型版本 ID"
                />
                · 来源摘要
                <CopyValueButton
                  value={initial(policy.data).initialization?.source_digest}
                  label="复制初始化来源摘要哈希"
                />
                。每轮创建全新实验，来源不会跟随发布变化。
              </p>
            )}
            <p className="text-muted-foreground">
              成功基线：
              {policy.data.baseline_dataset_id
                ? "最近成功的自动训练数据"
                : "尚无，首轮统计当前合格训练样本"}
            </p>
          </div>
        )}
        {catalog.isSuccess && !catalog.data?.enabled && (
          <p className="text-sm text-muted-foreground">
            管理员配置受控训练执行器后可保存策略；已有策略仍可关闭。
          </p>
        )}
        {editing && (
          <div className="space-y-4">
            <TrainingRecipeLibrary
              projectId={projectId}
              disabled={busy}
              onChoose={(candidate) => void previewRecipe(candidate)}
            />
            {draft.origin && (
              <div className="rounded-md border border-border p-3 text-xs">
                <p>已固定具体配方修订。参数保持只读；另存新修订后可明确采纳。</p>
                <TrainingRecipeStatus projectId={projectId} origin={draft.origin} />
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setDraft((d) => ({ ...d, origin: undefined }))}
                >
                  解除策略配方
                </Button>
              </div>
            )}
            {draft.configuration && (
              <p className="text-xs text-muted-foreground">
                保留完整高级配置。更换训练器、基础权重或高级参数，请在配置工作区保存配方后在此核对采纳。
              </p>
            )}
            {draft.initialization?.kind === "trained_model" && (
              <p className="flex flex-wrap items-center gap-x-1 text-xs text-muted-foreground">
                已固定初始化模型
                <CopyValueButton
                  value={draft.initialization.model_version_id}
                  kind="id"
                  label="复制初始化模型版本 ID"
                />
                ，摘要
                <CopyValueButton
                  value={draft.initialization.source_digest}
                  label="复制初始化来源摘要哈希"
                />
                。解除配方来源会保留权重选择；更换权重请在配置工作区另存配方后采用。
              </p>
            )}
            <fieldset disabled={busy} className="min-w-0 space-y-4">
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                <h3 className="text-xs font-semibold sm:col-span-2 lg:col-span-3">
                  数据与训练模板
                </h3>
                <label className="space-y-1 text-xs">
                  初始划分数据
                  <select
                    aria-label="初始划分数据"
                    className={inputClass}
                    value={draft.parent}
                    onChange={(e) => change("parent", e.target.value)}
                  >
                    <option value="" disabled hidden>
                      选择已就绪版本
                    </option>
                    {draft.parent &&
                      (!selectedParent ||
                        !datasetItems.some((item) => item.id === draft.parent) ||
                        selectedParent.status !== "ready" ||
                        (selectedParent.task ?? "detect") !== task) && (
                        <option value={draft.parent}>
                          {selectedParent?.name ?? "当前策略的初始数据"}（未在可选列表中）
                        </option>
                      )}
                    {datasetItems
                      .filter((d) => d.status === "ready" && (d.task ?? "detect") === task)
                      .map((d) => (
                        <option
                          value={d.id}
                          key={d.id}
                          disabled={
                            task === "segment" && !!datasetParentReason(d, task, policyBridge)
                          }
                        >
                          {d.name}
                          {task === "segment" && datasetParentReason(d, task, policyBridge)
                            ? ` · ${datasetParentReason(d, task, policyBridge)}`
                            : ""}
                        </option>
                      ))}
                  </select>
                </label>
                <label className="space-y-1 text-xs">
                  自动训练器
                  <select
                    aria-label="自动训练器"
                    className={inputClass}
                    value={draft.framework}
                    disabled={!!draft.configuration}
                    onChange={(e) => {
                      change("framework", e.target.value);
                      change("base", "");
                    }}
                  >
                    {catalog.data?.items
                      .filter((t) => task === "detect" || t.framework === "ultralytics")
                      .map((t) => (
                        <option key={t.framework} value={t.framework}>
                          {t.framework} {t.version}
                        </option>
                      ))}
                  </select>
                </label>
                <label className="space-y-1 text-xs">
                  自动基础权重
                  <select
                    aria-label="自动基础权重"
                    className={inputClass}
                    value={draft.base}
                    disabled={!!draft.configuration}
                    onChange={(e) => change("base", e.target.value)}
                  >
                    <option value="" disabled hidden>
                      明确选择基础权重
                    </option>
                    {draft.base &&
                      !template?.base_models.some(
                        (model) =>
                          model.id === draft.base &&
                          (model.task ?? "detect") === task &&
                          (task === "detect" || model.id === "yolo11n-seg"),
                      ) && <option value={draft.base}>{draft.base}（当前不可用）</option>}
                    {template?.base_models
                      .filter(
                        (m) =>
                          (m.task ?? "detect") === task &&
                          (task === "detect" || m.id === "yolo11n-seg"),
                      )
                      .map((m) => (
                        <option value={m.id} key={m.id}>
                          {m.id}
                        </option>
                      ))}
                  </select>
                </label>
                <h3 className="mt-2 text-xs font-semibold sm:col-span-2 lg:col-span-3">触发规则</h3>
                {[
                  ["threshold", "变化样本门槛", 1, 20000],
                  ["interval", "检查间隔（分钟）", 1, 1440],
                  ["cooldown", "冷却时间（分钟）", 0, 10080],
                ].map(([key, label, min, max]) => (
                  <label className="space-y-1 text-xs" key={key}>
                    {label}
                    <input
                      aria-label={String(label)}
                      className={inputClass}
                      type="number"
                      min={min}
                      max={max}
                      value={draft[key as "threshold" | "interval" | "cooldown"]}
                      onChange={(e) =>
                        change(key as "threshold" | "interval" | "cooldown", e.target.value)
                      }
                    />
                  </label>
                ))}
                <h3 className="mt-2 text-xs font-semibold sm:col-span-2 lg:col-span-3">训练参数</h3>
                {(
                  [
                    ["epochs", "自动训练轮数"],
                    ["batch", "自动批大小"],
                    ["imgsz", "自动图片尺寸"],
                    ["lr0", "自动初始学习率"],
                    ["seed", "自动训练种子"],
                    ["patience", "自动早停耐心轮数"],
                  ] as const
                ).map(([key, label]) => (
                  <label className="space-y-1 text-xs" key={key}>
                    {label}
                    <input
                      aria-label={label}
                      className={inputClass}
                      type="number"
                      step={key === "lr0" ? "0.001" : "1"}
                      value={draft.parameters[key]}
                      disabled={!!draft.origin}
                      onChange={(e) =>
                        setDraft((d) => ({
                          ...d,
                          parameters: { ...d.parameters, [key]: e.target.value },
                        }))
                      }
                    />
                  </label>
                ))}
              </div>
              {(datasets.hasNextPage || datasets.isFetchNextPageError) && (
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="text-muted-foreground">
                    已加载 {datasetItems.length} 个初始数据版本
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={datasets.isFetchingNextPage}
                    onClick={() => void datasets.fetchNextPage()}
                  >
                    {datasets.isFetchingNextPage
                      ? "加载中…"
                      : datasets.isFetchNextPageError
                        ? "重试加载更多初始数据"
                        : "加载更多初始数据"}
                  </Button>
                </div>
              )}
              {task === "segment" && (parentReason || parent.error || parameterSchema.error) && (
                <p role="alert" className="text-xs text-status-danger">
                  <CopyableError
                    message={
                      parentReason ?? parent.error?.message ?? parameterSchema.error?.message
                    }
                  />
                </p>
              )}
              {task === "segment" &&
                selectedParent?.contract_profile?.bridge === instanceMaskBridge &&
                !nativeMaskSupported && (
                  <p className="text-xs text-status-caution">
                    当前执行器未提供原生实例掩码桥接资格，暂不能保存此数据的自动训练策略。
                  </p>
                )}
              {task === "segment" && (
                <p className="text-xs text-muted-foreground">
                  实例分割使用完整冻结配置；初始数据、后续基线及训练桥接保持一致。仅接受同任务配方与初始化来源。
                </p>
              )}
              <p className="text-sm text-muted-foreground">
                范围：{draft.batch ? "保留当前策略的指定批次" : "整个项目"}
                。继承初始划分，之后继承最近成功基线；验证集变化不会增加训练样本计数。保存会产生新的策略修订，并取消旧修订尚未开始的候选和排队实验，已经开始的实验继续。
              </p>
              <label className="flex items-center gap-2 text-xs">
                <input
                  type="checkbox"
                  checked={draft.enabled}
                  onChange={(e) => change("enabled", e.target.checked)}
                />
                启用自动训练
              </label>
              <div className="flex gap-2">
                <Button
                  size="sm"
                  variant="primary"
                  disabled={
                    !draft.parent ||
                    !draft.base ||
                    !draft.threshold ||
                    Number(draft.threshold) < 1 ||
                    !template ||
                    (task === "segment" &&
                      (draft.framework !== "ultralytics" ||
                        draft.base !== "yolo11n-seg" ||
                        !qualifiedSegmentBase ||
                        !parent.isSuccess ||
                        !!parentReason ||
                        (!draft.configuration && !parameterSchema.isSuccess) ||
                        (selectedParent?.contract_profile?.bridge === instanceMaskBridge &&
                          !nativeMaskSupported)))
                  }
                  onClick={() => action.mutate("save")}
                >
                  保存自动策略
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
                  取消编辑
                </Button>
              </div>
            </fieldset>
          </div>
        )}
        {preview && (
          <TrainingReuseDialog
            purpose="policy"
            candidate={preview.candidate}
            before={preview.before}
            busy={reuseBusy}
            error={error}
            onCancel={() => {
              setPreview(null);
              setError("");
            }}
            onAccept={() => void acceptRecipe()}
          />
        )}
        <details>
          <summary className="cursor-pointer rounded-sm text-xs font-medium">
            自动触发记录（{triggerTotal ?? triggerItems.length}）
          </summary>
          <div className="mt-3 space-y-3">
            {history.isPending && <TrainingLoading label="正在加载自动触发记录…" rows={2} />}
            {!history.isPending && triggerItems.length === 0 && !history.error && (
              <p className="py-3 text-xs text-muted-foreground">
                尚无自动触发记录。策略启用后将在检查与触发时记录结果。
              </p>
            )}
            {triggerItems.length > 0 && (
              <VirtualListViewport
                items={triggerItems}
                getItemKey={(t) => t.id}
                estimateSize={88}
                ariaLabel="自动触发记录"
                className="max-h-96"
                listClassName="divide-y divide-border"
                scrollElementRef={triggerScrollRef}
                sentinelRef={triggerInfinite.sentinelRef}
                onVisibleRangeChange={triggerInfinite.handleVisibleRange}
                footer={
                  <VirtualListFooter
                    loadedCount={triggerItems.length}
                    total={triggerTotal}
                    hasNextPage={Boolean(history.hasNextPage)}
                    isFetchingNextPage={history.isFetchingNextPage}
                    isFetchNextPageError={history.isFetchNextPageError}
                    onRetryNextPage={() => void history.fetchNextPage()}
                    onLoadMore={() => void history.fetchNextPage()}
                    loadMoreLabel="加载更多触发记录"
                  />
                }
              >
                {(t) => (
                  <div className={`${listStyles.row} space-y-2 text-xs`}>
                    <p>
                      策略 {t.policy_revision} · {labels[t.status] ?? t.status} · 变化{" "}
                      {t.changed_samples} 个
                    </p>
                    <p className="text-muted-foreground">{t.message ?? "等待执行结果"}</p>
                    <p className="flex flex-wrap items-center gap-x-1 text-xs text-muted-foreground">
                      数据版本：
                      <CopyValueButton
                        value={t.dataset_id}
                        kind="id"
                        label="复制触发记录数据版本 ID"
                      />
                      {t.run_id && (
                        <>
                          · 实验：
                          <CopyValueButton value={t.run_id} kind="id" label="复制触发记录实验 ID" />
                        </>
                      )}
                    </p>
                  </div>
                )}
              </VirtualListViewport>
            )}
          </div>
        </details>
      </div>
    </section>
  );
}
