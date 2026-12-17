import { randomId } from "@/utils/id";
import { CopyableError } from "@/components/ui/CopyableError";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualListViewport } from "@/components/ui/VirtualListViewport";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { useMemo, useRef, useState, type RefObject } from "react";
import { useNavigate, useOutletContext, useParams } from "react-router-dom";
import { useInfiniteQuery, useMutation, useQuery } from "@tanstack/react-query";
import {
  activeLearningApi,
  type CreateRound,
  type Preview,
  type SelectionInput,
} from "@/api/activeLearning";
import { trainedModelsApi } from "@/api/trainedModels";
import { useAuthStore } from "@/stores/authStore";
import { useMLBackends } from "@/hooks/useMLBackends";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { InfoHint } from "@/components/ui/InfoHint";
import { Modal } from "@/components/ui/Modal";
import { trainingInputClass } from "./TrainingParameterField";
import { useTrainingViewOwner } from "./trainingViewOwner";
import {
  armLabel,
  activeLearningTask,
  definitiveRejection,
  loadPending,
  savePending,
  useActiveLearningScope,
} from "./useActiveLearning";

export function ActiveLearningCreatePage() {
  const { id = "" } = useParams();
  const scope = useActiveLearningScope(id);
  return <CreateContent key={scope} projectId={id} scope={scope} />;
}

export function CreateContent({ projectId, scope }: { projectId: string; scope: string }) {
  const outlet = useOutletContext<{ createButtonRef?: RefObject<HTMLElement | null> } | null>();
  const { assert } = useTrainingViewOwner(projectId, scope);
  const userId = useAuthStore((state) => state.user?.id);
  const pendingKey = `active-learning-create:${userId}:${projectId}`;
  const navigate = useNavigate();
  const [pending, setPending] = useState(() => loadPending<CreateRound>(pendingKey));
  const [name, setName] = useState("");
  const [modelId, setModelId] = useState("");
  const [deploymentId, setDeploymentId] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [seed, setSeed] = useState("42");
  const [batchSize, setBatchSize] = useState("2");
  const [dispatchBudget, setDispatchBudget] = useState("32");
  const [reviewBudget, setReviewBudget] = useState("4");
  const [confidence, setConfidence] = useState("0.1");
  const [nms, setNms] = useState("0.7");
  const [preview, setPreview] = useState<{ key: string; value: Preview } | null>(null);
  const [storageError, setStorageError] = useState("");
  const input = useMemo<SelectionInput>(
    () => ({
      model_version_id: modelId,
      deployment_id: deploymentId,
      sample_task_ids: [...selected].sort(),
      seed: Number(seed),
      batch_size: Number(batchSize),
      max_inference_dispatches: Number(dispatchBudget),
      max_review_tasks: Number(reviewBudget),
      confidence: Number(confidence),
      nms_iou: Number(nms),
    }),
    [
      modelId,
      deploymentId,
      selected,
      seed,
      batchSize,
      dispatchBudget,
      reviewBudget,
      confidence,
      nms,
    ],
  );
  const guarded = async <T,>(signal: AbortSignal, operation: () => Promise<T>) => {
    assert(signal);
    const value = await operation();
    assert(signal);
    return value;
  };
  const models = useInfiniteQuery({
    queryKey: ["active-learning-models", projectId, scope],
    initialPageParam: undefined as string | undefined,
    retry: false,
    queryFn: async ({ pageParam, signal }) => {
      const value = await guarded(signal, () =>
        trainedModelsApi.list(projectId, pageParam, { signal }, "exclude", undefined, 20),
      );
      if (value.items.some((item) => item.project_id !== projectId))
        throw new Error("候选模型所属项目不符");
      return value;
    },
    getNextPageParam: (lastPage) =>
      lastPage.has_more ? (lastPage.next_cursor ?? undefined) : undefined,
  });
  const modelItems = useMemo(
    () => models.data?.pages.flatMap((page) => page.items) ?? [],
    [models.data?.pages],
  );
  const model = useQuery({
    queryKey: ["active-learning-model", projectId, scope, modelId],
    enabled: !!modelId,
    retry: false,
    queryFn: async ({ signal }) => {
      const value = await guarded(signal, () =>
        trainedModelsApi.get(projectId, modelId, { signal }),
      );
      if (value.model.id !== modelId || value.model.project_id !== projectId)
        throw new Error("候选模型身份不符");
      return value;
    },
  });
  const modelTask = activeLearningTask(model.data?.model.task);
  const inputKey = JSON.stringify([input, modelTask]);
  const currentInput = useRef(inputKey);
  currentInput.current = inputKey;
  const checkedPreview = preview?.key === inputKey ? preview.value : null;
  const backends = useMLBackends(projectId);
  const deploymentOptions = useMemo(() => {
    const ready = (model.data?.deployments ?? [])
      .filter((item) => item.status === "ready")
      .sort(
        (left, right) =>
          left.registry_id.localeCompare(right.registry_id) || left.id.localeCompare(right.id),
      );
    const backendNames = new Map(
      (backends.data ?? []).map(({ id: backendId, name }) => [backendId, name.trim()] as const),
    );
    return ready.map((item, index) => {
      const name = backendNames.get(item.registry_id);
      const checkedAt = item.checked_at ?? item.created_at;
      return {
        item,
        label: [
          `部署 ${index + 1}`,
          name,
          "就绪",
          `${item.checked_at ? "检查于" : "创建于"} ${checkedAt.slice(0, 10)}`,
        ]
          .filter(Boolean)
          .join(" · "),
      };
    });
  }, [backends.data, model.data?.deployments]);
  const pool = useInfiniteQuery({
    queryKey: ["active-learning-pool", projectId, scope],
    initialPageParam: undefined as string | undefined,
    retry: false,
    queryFn: ({ pageParam, signal }) =>
      guarded(signal, () => activeLearningApi.pool(projectId, pageParam, { signal }, 32)),
    getNextPageParam: (lastPage) =>
      lastPage.has_more ? (lastPage.next_cursor ?? undefined) : undefined,
  });
  const poolItems = useMemo(
    () => pool.data?.pages.flatMap((page) => page.items) ?? [],
    [pool.data?.pages],
  );
  const poolTotal = pool.data?.pages[0]?.total ?? undefined;
  const poolScrollRef = useRef<HTMLDivElement | null>(null);
  const poolInfinite = useVirtualInfiniteList({
    itemCount: poolItems.length,
    estimateSize: 44,
    hasNextPage: Boolean(pool.hasNextPage),
    isFetchingNextPage: pool.isFetchingNextPage,
    isFetchNextPageError: pool.isFetchNextPageError,
    fetchNextPage: () => pool.fetchNextPage(),
    resetKey: `${projectId}:${scope}`,
    scrollElementRef: poolScrollRef,
    enabled: !pool.isPending && !pool.error,
  });
  const previewMutation = useMutation({
    mutationFn: async (value: { input: SelectionInput; key: string }) => {
      assert();
      const result = await activeLearningApi.preview(projectId, value.input);
      assert();
      if (activeLearningTask(result.model_ref?.task) !== modelTask)
        throw new Error("选样预览与候选模型任务不一致");
      return { key: value.key, value: result };
    },
    onSuccess: (value) => {
      assert();
      if (currentInput.current === value.key) setPreview(value);
    },
  });
  const create = useMutation({
    mutationFn: async (body: CreateRound) => {
      assert();
      const value = await activeLearningApi.create(projectId, body);
      assert();
      if (value.project_id !== projectId || value.spec.round_id !== value.id)
        throw new Error("创建返回的轮次身份不符");
      return value;
    },
    onSuccess: (value) => {
      assert();
      savePending(pendingKey, null);
      setPending(null);
      navigate(`/projects/${projectId}/learning/active-learning/${value.id}`);
    },
    onError: (error) => {
      try {
        assert();
      } catch {
        return;
      }
      if (definitiveRejection(error)) {
        savePending(pendingKey, null);
        setPending(null);
        setPreview(null);
      }
    },
  });
  const valid =
    model.data?.model.framework === "ultralytics" &&
    modelTask !== null &&
    !model.data?.model.archived &&
    !!modelId &&
    !!deploymentId &&
    !model.error &&
    deploymentOptions.some(({ item }) => item.id === deploymentId) &&
    selected.length >= 2 &&
    selected.length <= 32 &&
    [input.seed, input.batch_size, input.max_inference_dispatches, input.max_review_tasks].every(
      Number.isInteger,
    ) &&
    seed.trim() !== "" &&
    input.seed >= 0 &&
    input.seed <= 2_147_483_647 &&
    input.batch_size >= 1 &&
    input.batch_size <= 16 &&
    selected.length >= input.batch_size * 2 &&
    input.max_inference_dispatches >= selected.length &&
    input.max_inference_dispatches <= 96 &&
    input.max_review_tasks >= input.batch_size * 2 &&
    input.max_review_tasks <= 32 &&
    input.confidence > 0 &&
    input.confidence <= 1 &&
    input.nms_iou > 0 &&
    input.nms_iou <= 1;
  const frozen = !!pending || create.isPending;
  const submit = () => {
    if (!valid || !checkedPreview || !name.trim()) return;
    const body = {
      ...input,
      request_id: randomId(),
      name: name.trim(),
      preview_digest: checkedPreview.preview_digest,
    };
    if (!savePending(pendingKey, body)) {
      setStorageError("无法保存创建请求，请允许本页使用会话存储后重试。");
      return;
    }
    setPending(body);
    create.mutate(body);
  };
  const fields = [
    { label: "随机种子", value: seed, set: setSeed, min: 0, max: 2_147_483_647, step: 1 },
    { label: "每组任务数", value: batchSize, set: setBatchSize, min: 1, max: 16, step: 1 },
    {
      label: "推理派发上限",
      value: dispatchBudget,
      set: setDispatchBudget,
      min: 1,
      max: 96,
      step: 1,
    },
    {
      label: "人工审核任务上限",
      value: reviewBudget,
      set: setReviewBudget,
      min: 2,
      max: 32,
      step: 1,
    },
    { label: "置信度阈值", value: confidence, set: setConfidence, min: 0.001, max: 1, step: 0.01 },
    { label: "NMS IoU", value: nms, set: setNms, min: 0.001, max: 1, step: 0.01 },
  ];
  const closeModal = () =>
    navigate(`/projects/${encodeURIComponent(projectId)}/learning/active-learning`, {
      replace: true,
    });
  const selectedModelName =
    model.data?.model.name ??
    modelItems.find((item) => item.id === modelId)?.name ??
    (modelId ? "已选模型" : "未选择");

  return (
    <Modal
      open
      onClose={closeModal}
      width={1040}
      returnFocusRef={outlet?.createButtonRef}
      title={
        <span className="inline-flex items-center gap-2">
          <span>新建人工选样轮次</span>
          <InfoHint
            kind="caution"
            size="heading"
            label="查看选样接纳流程说明"
            content="接纳后创建普通草稿批次，仍须正常分派、标注与审核。"
          />
        </span>
      }
      footer={
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="text-xs text-muted-foreground">
            {!valid && !pending
              ? "请选择模型、就绪部署和足量候选，并填写有效预算。"
              : checkedPreview
                ? "已完成预览核验，可直接创建选样轮次。"
                : "请先点击「核验并预览」确认候选去重与预算。"}
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" onClick={closeModal} disabled={create.isPending}>
              取消
            </Button>
            <Button
              type="button"
              disabled={
                !valid ||
                frozen ||
                previewMutation.isPending ||
                !!models.error ||
                !!model.error ||
                !!pool.error
              }
              onClick={() => previewMutation.mutate({ input, key: inputKey })}
            >
              {previewMutation.isPending ? "核验图片与历史成员…" : "核验并预览"}
            </Button>
            <Button
              type="button"
              variant="primary"
              disabled={
                !valid || !checkedPreview || !name.trim() || frozen || previewMutation.isPending
              }
              onClick={submit}
            >
              {create.isPending ? "创建中…" : "创建选样轮次"}
            </Button>
          </div>
        </div>
      }
    >
      <p className="mb-4 text-sm text-muted-foreground">
        固定模型从未分派图片中提出标注建议，并保留等量随机对照。
      </p>
      {pending && (
        <div
          role="status"
          className="mb-4 rounded-md bg-status-caution-soft p-3 text-sm text-status-caution"
        >
          已保存创建请求“{pending.name}”。结果尚未确认时，重试会复用同一请求，不会新建重复轮次。
          <Button
            className="mt-2"
            size="sm"
            disabled={create.isPending}
            onClick={() => create.mutate(pending)}
          >
            重试同一创建请求
          </Button>
        </div>
      )}
      <div className="grid min-w-0 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_280px]">
        <fieldset disabled={frozen} className="m-0 min-w-0 space-y-5 border-0 p-0">
          <section className="space-y-4" aria-labelledby="active-model-title">
            <h2 id="active-model-title" className="text-sm font-semibold">
              1. 固定模型与预算
            </h2>
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              <label className="text-xs">
                轮次名称
                <input
                  className={`${trainingInputClass} mt-2 w-full`}
                  value={name}
                  maxLength={120}
                  onChange={(event) => setName(event.target.value)}
                />
              </label>
              <div className="text-xs">
                <label htmlFor="active-learning-model">已注册模型</label>
                <div className="mt-2 flex items-center gap-2">
                  <select
                    id="active-learning-model"
                    className={`${trainingInputClass} min-w-0 flex-1`}
                    value={modelId}
                    onChange={(event) => {
                      setModelId(event.target.value);
                      setDeploymentId("");
                    }}
                  >
                    <option value="" disabled hidden>
                      选择模型
                    </option>
                    {modelId &&
                      (models.error || !modelItems.some((item) => item.id === modelId)) && (
                        <option value={modelId}>
                          {model.data?.model.name ?? "已选候选模型（未在当前列表中）"}
                        </option>
                      )}
                    {!models.error &&
                      modelItems.map((item) => (
                        <option
                          key={item.id}
                          value={item.id}
                          disabled={
                            item.framework !== "ultralytics" ||
                            !activeLearningTask(item.task) ||
                            item.archived
                          }
                        >
                          {item.name} · {item.framework}
                          {activeLearningTask(item.task) === "segment" ? " · 图片实例分割" : ""}
                          {item.framework !== "ultralytics" || !activeLearningTask(item.task)
                            ? " · 尚未通过共享评估资格"
                            : ""}
                          {item.archived ? " · 已归档" : ""}
                        </option>
                      ))}
                  </select>
                  {modelId && (
                    <CopyValueButton value={modelId} kind="id" label="复制候选模型版本 ID" />
                  )}
                </div>
              </div>
              <div className="text-xs">
                <label htmlFor="active-learning-deployment">就绪部署</label>
                <div className="mt-2 flex items-center gap-2">
                  <select
                    id="active-learning-deployment"
                    className={`${trainingInputClass} min-w-0 flex-1`}
                    value={deploymentId}
                    disabled={model.data?.model.framework !== "ultralytics" || !modelTask}
                    onChange={(event) => setDeploymentId(event.target.value)}
                  >
                    <option value="" disabled hidden>
                      选择部署
                    </option>
                    {deploymentId &&
                      (model.error ||
                        !deploymentOptions.some(({ item }) => item.id === deploymentId)) && (
                        <option value={deploymentId} disabled hidden>
                          已选部署（暂不可用，请重新选择）
                        </option>
                      )}
                    {!model.error &&
                      deploymentOptions.map(({ item, label }) => (
                        <option key={item.id} value={item.id}>
                          {label}
                        </option>
                      ))}
                  </select>
                  {deploymentId && (
                    <CopyValueButton value={deploymentId} kind="id" label="复制已选部署 ID" />
                  )}
                </div>
              </div>
              {fields.map((field) => (
                <label key={field.label} className="text-xs">
                  {field.label}
                  <input
                    className={`${trainingInputClass} mt-2 w-full`}
                    type="number"
                    min={field.min}
                    max={field.max}
                    step={field.step}
                    value={field.value}
                    onChange={(event) => field.set(event.target.value)}
                  />
                </label>
              ))}
            </div>
            <p className="mb-0 text-xs text-muted-foreground">
              主动选样支持受控 Ultralytics
              图片目标检测与实例分割，就绪部署仍须通过本轮服务端资格核验。LibreYOLO
              可在模型面板试用、人工发布与回滚。
            </p>
            {(models.hasNextPage || models.isFetchNextPageError) && (
              <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
                <span className="text-muted-foreground">已加载 {modelItems.length} 个模型</span>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={models.isFetchingNextPage}
                  onClick={() => void models.fetchNextPage()}
                >
                  {models.isFetchingNextPage
                    ? "加载中…"
                    : models.isFetchNextPageError
                      ? "重试加载更多模型"
                      : "加载更多模型"}
                </Button>
              </div>
            )}
            <p className="mb-0 mt-3 text-xs text-muted-foreground">
              推理上限按实际派发计数，超时不退款。随机对照与主动建议各占一组；审核预算至少为每组数量的两倍。
            </p>
            {modelTask === "segment" && model.data && (
              <p className="mb-0 mt-3 text-xs text-muted-foreground">
                实例分割按实例置信度与跨类别原图掩码 IoU 排序，不使用像素概率。每张原图最多
                1,280,000 像素、单边 4096、全部实例 RLE 合计 2 MiB，推理最多 100
                个实例；无实例信号时随机补位。
              </p>
            )}
          </section>
          <section className="border-t border-border pt-5" aria-labelledby="active-pool-title">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 id="active-pool-title" className="text-sm font-semibold">
                2. 选择未标注图片 · 已选 {selected.length}/32
              </h2>
              <Button
                type="button"
                size="sm"
                disabled={poolItems.length === 0 || !!pool.error}
                onClick={() => setSelected(poolItems.slice(0, 32).map((item) => item.task_id))}
              >
                选择本页候选
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              仅列出无分派、标注、草稿或编辑锁的待处理图片。预览会按实际图片内容和场景去重，排除保留的训练、验证与测试成员。
            </p>
            {pool.isPending && (
              <p role="status" className="text-sm">
                读取候选池…
              </p>
            )}
            {!pool.isPending && !pool.error && poolItems.length === 0 && (
              <p role="status" className="text-sm">
                当前没有符合资格的图片。请先准备未分派的待标注任务。
              </p>
            )}
            {!pool.error && poolItems.length > 0 && (
              <VirtualListViewport
                items={poolItems}
                getItemKey={(item) => item.task_id}
                estimateSize={44}
                ariaLabel="未标注候选池"
                className="mt-2 max-h-96"
                listClassName="divide-y divide-border"
                scrollElementRef={poolScrollRef}
                sentinelRef={poolInfinite.sentinelRef}
                onVisibleRangeChange={poolInfinite.handleVisibleRange}
                footer={
                  <VirtualListFooter
                    loadedCount={poolItems.length}
                    total={poolTotal}
                    hasNextPage={Boolean(pool.hasNextPage)}
                    isFetchingNextPage={pool.isFetchingNextPage}
                    isFetchNextPageError={pool.isFetchNextPageError}
                    onRetryNextPage={() => void pool.fetchNextPage()}
                    onLoadMore={() => void pool.fetchNextPage()}
                    loadMoreLabel="加载更多候选"
                  />
                }
              >
                {(item) => (
                  <label className="flex cursor-pointer items-start gap-3 py-3 text-xs">
                    <input
                      type="checkbox"
                      aria-label={`选择 ${item.display_id}`}
                      checked={selected.includes(item.task_id)}
                      disabled={!selected.includes(item.task_id) && selected.length >= 32}
                      onChange={(event) =>
                        setSelected((old) =>
                          event.target.checked
                            ? [...old, item.task_id]
                            : old.filter((id) => id !== item.task_id),
                        )
                      }
                    />
                    <span className="min-w-0 break-all">
                      <span className="font-mono">{item.display_id}</span> · {item.file_name}
                    </span>
                  </label>
                )}
              </VirtualListViewport>
            )}
          </section>
          {[
            models.error,
            model.error,
            pool.error,
            previewMutation.variables?.key === inputKey ? previewMutation.error : null,
            create.error,
          ]
            .filter(Boolean)
            .map((error, index) => (
              <p key={index} role="alert" className="text-sm text-status-danger">
                <CopyableError message={error?.message} />
              </p>
            ))}
          {storageError && (
            <p role="alert" className="text-sm text-status-danger">
              {storageError}
            </p>
          )}
        </fieldset>

        <aside
          aria-label="选样预算与核验预览"
          className="flex min-w-0 flex-col gap-3 border-t border-border pt-4 lg:sticky lg:top-0 lg:border-s lg:border-t-0 lg:ps-5 lg:pt-0"
        >
          <h2 id="active-preview-title" className="text-sm font-semibold text-foreground">
            预算与核验预览
          </h2>
          <dl className="space-y-2 text-xs">
            <div className="flex items-baseline justify-between gap-2">
              <dt className="text-muted-foreground">候选模型</dt>
              <dd className="min-w-0 truncate font-medium text-foreground">{selectedModelName}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-2">
              <dt className="text-muted-foreground">已选未标注图</dt>
              <dd className="font-medium text-foreground tabular-nums">{selected.length} / 32</dd>
            </div>
            <div className="flex items-baseline justify-between gap-2">
              <dt className="text-muted-foreground">每组建议数</dt>
              <dd className="text-foreground tabular-nums">{batchSize || "—"} 张</dd>
            </div>
            <div className="flex items-baseline justify-between gap-2">
              <dt className="text-muted-foreground">推理 / 审核上限</dt>
              <dd className="text-foreground tabular-nums">
                {dispatchBudget || "—"} / {reviewBudget || "—"}
              </dd>
            </div>
          </dl>

          <div className="border-t border-border pt-3">
            {checkedPreview && !pending ? (
              <div className="space-y-2">
                <p className="text-sm font-medium text-foreground tabular-nums">
                  {checkedPreview.pool_size} 张输入 → {checkedPreview.candidate_count} 个独立候选
                </p>
                <p className="text-xs text-muted-foreground tabular-nums">
                  排除／去重 {checkedPreview.omitted.length} 张；{armLabel.active}与
                  {armLabel.random_control}各建议 {input.batch_size} 张。
                </p>
                <p className="break-all text-xs text-muted-foreground">
                  预览摘要{" "}
                  <CopyValueButton value={checkedPreview.preview_digest} label="复制选样预览摘要" />
                </p>
                <p className="mb-0 text-xs text-muted-foreground">
                  {modelTask === "segment"
                    ? "本轮按实例置信度与跨类别掩码重叠提出建议；修改候选、模型或预算后须重新预览。"
                    : "本轮只验证选样流程；修改候选、模型或预算后须重新预览。"}
                </p>
              </div>
            ) : (
              <p className="mb-0 text-xs leading-relaxed text-muted-foreground">
                完成模型、部署与未标注候选选择后，点击底部「核验并预览」即可在此查看去重统计与摘要，无需滚动翻找。
              </p>
            )}
          </div>
        </aside>
      </div>
    </Modal>
  );
}
