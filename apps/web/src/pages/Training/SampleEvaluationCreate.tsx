import { randomId } from "@/utils/id";
import { CopyableError } from "@/components/ui/CopyableError";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualListViewport } from "@/components/ui/VirtualListViewport";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { useMemo, useRef, useState, type RefObject } from "react";
import { useNavigate, useOutletContext, useParams } from "react-router-dom";
import { useInfiniteQuery, useMutation, useQuery } from "@tanstack/react-query";
import { Check, Plus } from "lucide-react";
import { sampleEvaluationsApi, type SampleEvaluationCreate } from "@/api/sampleEvaluations";
import { trainedModelsApi } from "@/api/trainedModels";
import { trainingDatasetsApi } from "@/api/trainingDatasets";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { InfoHint } from "@/components/ui/InfoHint";
import { Modal } from "@/components/ui/Modal";
import { useMLBackends } from "@/hooks/useMLBackends";
import { useAuthStore } from "@/stores/authStore";
import { trainingInputClass } from "./TrainingParameterField";
import { useTrainingSessionRevision, useTrainingViewOwner } from "./trainingViewOwner";

export function SampleEvaluationCreatePage() {
  const { id = "" } = useParams();
  const userId = useAuthStore((s) => s.user?.id);
  const token = useAuthStore((s) => s.token);
  const revision = useTrainingSessionRevision();
  const scope = useMemo(
    () => ({ key: randomId(), id, userId, token, revision }),
    [id, userId, token, revision],
  );
  return <CreateContent key={scope.key} projectId={id} scope={scope.key} />;
}

function CreateContent({ projectId, scope }: { projectId: string; scope: string }) {
  const navigate = useNavigate();
  const outlet = useOutletContext<{ createButtonRef?: RefObject<HTMLElement | null> } | null>();
  const { assert } = useTrainingViewOwner(projectId, scope);
  const [modelId, setModelId] = useState("");
  const [deploymentId, setDeploymentId] = useState("");
  const [datasetId, setDatasetId] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [name, setName] = useState("");
  const [role, setRole] =
    useState<NonNullable<SampleEvaluationCreate["role"]>>("validation_selection");
  const [confirmed, setConfirmed] = useState(false);
  const [confidence, setConfidence] = useState("0.25");
  const [matchingIou, setMatchingIou] = useState("0.5");
  const [nmsIou, setNmsIou] = useState("0.7");
  const guarded = async <T,>(signal: AbortSignal, request: () => Promise<T>) => {
    assert(signal);
    const value = await request();
    assert(signal);
    return value;
  };
  const models = useInfiniteQuery({
    queryKey: ["evaluation-models", projectId, scope],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      guarded(signal, () =>
        trainedModelsApi.list(projectId, pageParam, { signal }, "exclude", undefined, 20),
      ),
    getNextPageParam: (lastPage) =>
      lastPage.has_more ? (lastPage.next_cursor ?? undefined) : undefined,
    retry: false,
  });
  const modelItems = useMemo(
    () => models.data?.pages.flatMap((page) => page.items) ?? [],
    [models.data?.pages],
  );
  const model = useQuery({
    queryKey: ["evaluation-model", projectId, scope, modelId],
    queryFn: async ({ signal }) => {
      const data = await guarded(signal, () =>
        trainedModelsApi.get(projectId, modelId, { signal }),
      );
      if (data.model.id !== modelId || data.model.project_id !== projectId)
        throw new Error("候选模型身份不符");
      return data;
    },
    enabled: !!modelId,
    retry: false,
  });
  const backends = useMLBackends(projectId);
  const task = model.data?.model.task === "segment" ? "segment" : "detect";
  const datasets = useInfiniteQuery({
    queryKey: ["evaluation-datasets", projectId, scope],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      guarded(signal, () =>
        trainingDatasetsApi.list(projectId, pageParam, "ready", { signal }, {}, 20),
      ),
    getNextPageParam: (lastPage) =>
      lastPage.has_more ? (lastPage.next_cursor ?? undefined) : undefined,
    retry: false,
  });
  const datasetItems = useMemo(
    () => datasets.data?.pages.flatMap((page) => page.items) ?? [],
    [datasets.data?.pages],
  );
  const dataset = useQuery({
    queryKey: ["evaluation-dataset", projectId, scope, datasetId, task],
    queryFn: async ({ signal }) => {
      const data = await guarded(signal, () =>
        trainingDatasetsApi.getSummary(projectId, datasetId, { signal }),
      );
      if (data.id !== datasetId || data.project_id !== projectId)
        throw new Error("冻结数据版本身份不符");
      if ((data.task ?? "detect") !== task) throw new Error("冻结数据版本须与候选模型属于同一任务");
      return data;
    },
    enabled: !!datasetId && !!model.data,
    retry: false,
  });
  const samples = useInfiniteQuery({
    queryKey: ["evaluation-selection", projectId, scope, datasetId],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      const data = await guarded(signal, () =>
        trainingDatasetsApi.samples(
          projectId,
          datasetId,
          { split: "val", limit: 12, ...(pageParam ? { cursor: pageParam } : {}) },
          { signal },
        ),
      );
      if (data.source_version_id !== datasetId) throw new Error("验证成员所属版本不符");
      return data;
    },
    getNextPageParam: (lastPage) =>
      lastPage.has_more ? (lastPage.next_cursor ?? undefined) : undefined,
    enabled: !!datasetId && dataset.isSuccess && !dataset.isError,
    retry: false,
  });
  const sampleItems = useMemo(
    () => samples.data?.pages.flatMap((page) => page.items) ?? [],
    [samples.data?.pages],
  );
  const sampleTotal = samples.data?.pages[0]?.total ?? undefined;
  const sampleScrollRef = useRef<HTMLDivElement | null>(null);
  const sampleInfinite = useVirtualInfiniteList({
    itemCount: sampleItems.length,
    estimateSize: 56,
    hasNextPage: Boolean(samples.hasNextPage),
    isFetchingNextPage: samples.isFetchingNextPage,
    isFetchNextPageError: samples.isFetchNextPageError,
    fetchNextPage: () => samples.fetchNextPage(),
    resetKey: `${projectId}:${scope}:${datasetId}`,
    scrollElementRef: sampleScrollRef,
    enabled: !!datasetId && dataset.isSuccess && !samples.isPending && !samples.error,
  });
  const qualification = useQuery({
    queryKey: ["evaluation-qualification", projectId, scope, modelId, deploymentId],
    queryFn: async ({ signal }) => {
      const data = await guarded(signal, () =>
        sampleEvaluationsApi.qualify(projectId, modelId, deploymentId, { signal }),
      );
      if (
        data.model_ref.model_version_id !== modelId ||
        data.model_ref.deployment_id !== deploymentId ||
        data.model_ref.project_id !== projectId
      )
        throw new Error("推理资格返回的模型身份不符");
      return data;
    },
    enabled: !!modelId && !!deploymentId && model.data?.model.framework === "ultralytics",
    retry: false,
  });
  const body = {
    name: name.trim(),
    model_version_id: modelId,
    deployment_id: deploymentId,
    dataset_id: datasetId,
    sample_task_ids: selected,
    role,
    held_out_confirmed: role === "held_out_test" && confirmed,
    confidence: Number(confidence),
    matching_iou: Number(matchingIou),
    nms_iou: Number(nmsIou),
  };
  const identity = JSON.stringify(body);
  const request = useMemo(() => ({ id: randomId(), identity }), [identity]);
  const requestId = request.id;
  const create = useMutation({
    mutationFn: async () => {
      assert();
      const result = await sampleEvaluationsApi.create(projectId, {
        ...body,
        request_id: requestId,
      });
      assert();
      if (result.project_id !== projectId || result.request_id !== requestId)
        throw new Error("创建结果身份不符，请从评估历史核对");
      return result;
    },
    onSuccess: (result) => {
      assert();
      navigate(
        `/projects/${projectId}/learning/evaluations/${result.id}?attempt=${result.current_attempt_id}`,
      );
    },
  });
  const numericValid = [confidence, matchingIou, nmsIou].every(
    (value) =>
      value.trim() && Number.isFinite(Number(value)) && Number(value) >= 0 && Number(value) <= 1,
  );
  const canCreate =
    model.data?.model.framework === "ultralytics" &&
    !!name.trim() &&
    !!qualification.data &&
    !qualification.error &&
    !model.error &&
    model.data?.deployments.some((item) => item.id === deploymentId && item.status === "ready") &&
    !dataset.error &&
    dataset.data?.status === "ready" &&
    (dataset.data.task ?? "detect") === task &&
    selected.length > 0 &&
    selected.length <= 32 &&
    numericValid &&
    (role !== "held_out_test" || confirmed);
  const error = models.error ?? model.error ?? datasets.error ?? dataset.error ?? samples.error;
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
  const selectedDeployment = model.data?.deployments.find((item) => item.id === deploymentId);
  const closeModal = () =>
    navigate(`/projects/${encodeURIComponent(projectId)}/learning/evaluations`, { replace: true });
  const selectedModelName =
    model.data?.model.name ??
    modelItems.find((item) => item.id === modelId)?.name ??
    (modelId ? "已选模型" : "未选择");
  const selectedDatasetName =
    dataset.data?.name ??
    datasetItems.find((item) => item.id === datasetId)?.name ??
    (datasetId ? "已选数据版本" : "未选择");
  const selectedGroundTruthCount = sampleItems
    .filter((item) => selected.includes(item.task_id))
    .reduce((acc, item) => acc + (item.instances ?? 0), 0);

  return (
    <Modal
      open
      onClose={closeModal}
      width={1040}
      returnFocusRef={outlet?.createButtonRef}
      title={
        <span className="inline-flex items-center gap-2">
          <span>新建逐样本评估</span>
          <InfoHint
            kind="help"
            size="heading"
            label="查看逐样本评估保存规则"
            content="评估设置与结果会保留为独立历史记录；如需更改匹配口径，需新建评估。"
          />
        </span>
      }
      footer={
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="text-xs text-muted-foreground">不会写入项目预测或修改标注。</span>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" onClick={closeModal} disabled={create.isPending}>
              取消
            </Button>
            <Button
              type="button"
              variant="primary"
              disabled={!canCreate || create.isPending}
              onClick={() => {
                if (canCreate) create.mutate();
              }}
            >
              <Plus className="size-4" />
              {create.isPending ? "正在冻结并排队…" : "开始逐样本评估"}
            </Button>
          </div>
        </div>
      }
    >
      <p className="mb-4 text-sm text-muted-foreground">
        在冻结验证成员上核对候选模型的误检与漏检。
      </p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (canCreate) create.mutate();
        }}
      >
        <div className="grid min-w-0 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_280px]">
          <fieldset disabled={create.isPending} className="m-0 min-w-0 space-y-5 border-0 p-0">
            <section className="min-w-0" aria-labelledby="evaluation-candidate">
              <h2 id="evaluation-candidate" className="mb-4 text-sm font-semibold">
                1. 候选与运行环境
              </h2>
              <div className="space-y-1 text-xs">
                <label htmlFor="evaluation-model">已注册模型</label>
                <div className="flex items-center gap-2">
                  <select
                    id="evaluation-model"
                    className={`${trainingInputClass} min-w-0 flex-1`}
                    value={modelId}
                    onChange={(e) => {
                      setModelId(e.target.value);
                      setDeploymentId("");
                      setDatasetId("");
                      setSelected([]);
                    }}
                  >
                    <option value="" disabled hidden>
                      选择候选模型
                    </option>
                    {modelId && !modelItems.some((item) => item.id === modelId) && (
                      <option value={modelId}>
                        {model.data?.model.name ?? "已选候选模型（暂不可用）"}
                      </option>
                    )}
                    {modelItems.map((item) => (
                      <option
                        key={item.id}
                        value={item.id}
                        disabled={item.framework !== "ultralytics"}
                      >
                        {item.name} · {item.framework}
                        {item.framework !== "ultralytics" ? " · 尚未通过共享评估资格" : ""}
                      </option>
                    ))}
                  </select>
                  {modelId && (
                    <CopyValueButton value={modelId} kind="id" label="复制候选模型版本 ID" />
                  )}
                </div>
              </div>
              <p className="mt-2 text-xs text-muted-foreground">
                共享样本评估当前仅支持 Ultralytics。LibreYOLO 可在模型面板试用、人工发布与回滚。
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
              <div className="mt-4 space-y-1 text-xs">
                <label htmlFor="evaluation-deployment">已安装部署</label>
                <div className="flex items-center gap-2">
                  <select
                    id="evaluation-deployment"
                    className={`${trainingInputClass} min-w-0 flex-1`}
                    value={deploymentId}
                    onChange={(e) => setDeploymentId(e.target.value)}
                    disabled={
                      !model.data ||
                      model.data.model.framework !== "ultralytics" ||
                      !!model.error ||
                      create.isPending
                    }
                  >
                    <option value="" disabled hidden>
                      选择就绪部署
                    </option>
                    {deploymentId &&
                      !deploymentOptions.some(({ item }) => item.id === deploymentId) && (
                        <option value={deploymentId} disabled hidden>
                          已选部署（暂不可用，请重新选择）
                        </option>
                      )}
                    {deploymentOptions.map(({ item, label }) => (
                      <option key={item.id} value={item.id}>
                        {label}
                      </option>
                    ))}
                  </select>
                  {deploymentId && (
                    <CopyValueButton value={deploymentId} kind="id" label="复制已选部署 ID" />
                  )}
                  {selectedDeployment?.registry_id && (
                    <CopyValueButton
                      value={selectedDeployment.registry_id}
                      kind="id"
                      label="复制推理后端 ID"
                    />
                  )}
                </div>
              </div>
              {model.data && !model.data.deployments.some((item) => item.status === "ready") && (
                <p className="mt-2 text-xs text-muted-foreground">
                  请先在项目模型面板安装并试用这个候选。
                </p>
              )}
              {deploymentId && qualification.isPending && (
                <p role="status" className="mt-3 text-xs text-muted-foreground">
                  正在核对权重、类别与推理环境…
                </p>
              )}
              {qualification.error && (
                <p role="alert" className="mt-3 text-xs text-status-danger">
                  当前部署不具备评估资格：
                  <CopyableError message={qualification.error.message} />
                </p>
              )}
              {qualification.data && !qualification.error && (
                <div className="mt-3 border-s-2 border-status-success py-2 ps-3 text-xs text-status-success">
                  <p className="flex items-center gap-1.5">
                    <Check className="size-3.5" />
                    部署已通过资格核对
                  </p>
                  <p className="mt-1">
                    训练版本 {String(qualification.data.model_ref.framework_version ?? "未知")} ·
                    推理版本 Ultralytics {qualification.data.profile.ultralytics_version} ·{" "}
                    {qualification.data.profile.effective_device} · 640 像素 · 每图最多 100 个预测
                  </p>
                </div>
              )}
            </section>
            <section
              className="min-w-0 border-t border-border pt-5"
              aria-labelledby="evaluation-settings"
            >
              <h2 id="evaluation-settings" className="mb-4 text-sm font-semibold">
                2. 固定评估口径
              </h2>
              <label className="block space-y-1 text-xs">
                评估名称
                <input
                  required
                  maxLength={120}
                  className={trainingInputClass}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <label className="mt-3 block space-y-1 text-xs">
                数据用途
                <select
                  className={trainingInputClass}
                  value={role}
                  aria-describedby="evaluation-purpose-help"
                  onChange={(e) => {
                    setRole(e.target.value as typeof role);
                    setConfirmed(false);
                  }}
                >
                  <option value="validation_selection">验证集</option>
                  <option value="held_out_test">独立测试</option>
                </select>
              </label>
              <p id="evaluation-purpose-help" className="mt-1 text-xs text-muted-foreground">
                {role === "held_out_test"
                  ? "使用未参与候选训练或模型选择的数据进行独立测试。"
                  : "使用验证集评估结果进行模型选择。"}
              </p>
              {role === "held_out_test" && (
                <label className="mt-3 flex items-start gap-2 text-xs">
                  <input
                    type="checkbox"
                    checked={confirmed}
                    onChange={(e) => setConfirmed(e.target.checked)}
                  />
                  我确认这些成员未用于候选训练或模型选择。系统还会拒绝与候选训练、验证图片 SHA
                  重叠的成员。
                </label>
              )}
              <div className="mt-4 grid gap-3 sm:grid-cols-3">
                {[
                  ["预测置信度", confidence, setConfidence],
                  [task === "segment" ? "匹配 Mask IoU" : "匹配 IoU", matchingIou, setMatchingIou],
                  ["NMS IoU", nmsIou, setNmsIou],
                ].map(([label, value, setter]) => (
                  <label key={label as string} className="space-y-1 text-xs">
                    {label as string}
                    <input
                      type="number"
                      min="0"
                      max="1"
                      step="0.01"
                      required
                      className={trainingInputClass}
                      value={value as string}
                      onChange={(e) => (setter as (v: string) => void)(e.target.value)}
                    />
                  </label>
                ))}
              </div>
              <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
                按置信度排序后进行同类一对一匹配，使用包含等号的阈值。报告 TP、FP、FN
                和精确率、召回率、F1，不报告 AP/mAP。
                {task === "segment" &&
                  "分割按原图掩码像素匹配；平均 Mask IoU、Dice 仅统计已匹配实例，漏检另计 FN。"}
              </p>
            </section>
            <section className="border-t border-border pt-5" aria-labelledby="evaluation-members">
              <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                <h2 id="evaluation-members" className="text-sm font-semibold">
                  3. 冻结验证成员
                </h2>
                <span className="text-xs tabular-nums text-muted-foreground">
                  已选 {selected.length} / 32
                </span>
              </div>
              <div className="max-w-xl space-y-1 text-xs">
                <label htmlFor="evaluation-dataset">就绪数据版本</label>
                <div className="flex items-center gap-2">
                  <select
                    id="evaluation-dataset"
                    className={`${trainingInputClass} min-w-0 flex-1`}
                    value={datasetId}
                    disabled={!model.data || !!model.error}
                    onChange={(e) => {
                      setDatasetId(e.target.value);
                      setSelected([]);
                    }}
                  >
                    <option value="" disabled hidden>
                      选择冻结数据版本
                    </option>
                    {datasetId && !datasetItems.some((item) => item.id === datasetId) && (
                      <option value={datasetId}>
                        {dataset.data?.name ?? "已选数据版本（暂不可用）"}
                      </option>
                    )}
                    {datasetItems
                      .filter((item) => (item.task ?? "detect") === task)
                      .map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.name}
                        </option>
                      ))}
                  </select>
                  {datasetId && !datasetItems.some((item) => item.id === datasetId) && (
                    <CopyValueButton value={datasetId} kind="id" label="复制已选数据版本 ID" />
                  )}
                </div>
              </div>
              {(datasets.hasNextPage || datasets.isFetchNextPageError) && (
                <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
                  <span className="text-muted-foreground">
                    已加载 {datasetItems.length} 个数据版本
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={datasets.isFetchingNextPage}
                    onClick={() => void datasets.fetchNextPage()}
                  >
                    {datasets.isFetchingNextPage
                      ? "加载中…"
                      : datasets.isFetchNextPageError
                        ? "重试加载更多数据版本"
                        : "加载更多数据版本"}
                  </Button>
                </div>
              )}
              {datasetId && samples.isPending && (
                <p role="status" className="mt-4 text-xs text-muted-foreground">
                  正在读取冻结验证成员…
                </p>
              )}
              {samples.data && !samples.error && (
                <>
                  {sampleItems.length === 0 ? (
                    <p className="mt-4 text-xs text-muted-foreground">此版本没有可选验证成员。</p>
                  ) : (
                    <VirtualListViewport
                      items={sampleItems}
                      getItemKey={(item) => item.task_id}
                      estimateSize={56}
                      ariaLabel="冻结验证成员列表"
                      className="mt-4 max-h-96"
                      listClassName="divide-y divide-border"
                      scrollElementRef={sampleScrollRef}
                      sentinelRef={sampleInfinite.sentinelRef}
                      onVisibleRangeChange={sampleInfinite.handleVisibleRange}
                      footer={
                        <VirtualListFooter
                          loadedCount={sampleItems.length}
                          total={sampleTotal}
                          hasNextPage={Boolean(samples.hasNextPage)}
                          isFetchingNextPage={samples.isFetchingNextPage}
                          isFetchNextPageError={samples.isFetchNextPageError}
                          onRetryNextPage={() => void samples.fetchNextPage()}
                          onLoadMore={() => void samples.fetchNextPage()}
                          loadMoreLabel="加载更多成员"
                        />
                      }
                    >
                      {(item, index) => {
                        const checked = selected.includes(item.task_id);
                        const unsupported =
                          !item.included ||
                          !!item.issue ||
                          !item.sha256 ||
                          !item.label_sha256 ||
                          !item.width ||
                          !item.height ||
                          (item.instances ?? 201) > 200 ||
                          (item.size_bytes ?? Infinity) > 16 * 1024 * 1024 ||
                          (item.width ?? Infinity) * (item.height ?? Infinity) >
                            (qualification.data?.limits?.pixels ??
                              (task === "segment" ? 1_280_000 : 16_000_000)) ||
                          (task === "segment" &&
                            Math.max(item.width ?? Infinity, item.height ?? Infinity) >
                              (qualification.data?.limits?.max_dimension ?? 4096));
                        return (
                          <div className="flex items-start gap-3 py-3 text-xs">
                            <label className="flex min-w-0 flex-1 items-start gap-3">
                              <input
                                aria-label={`选择验证成员 ${index + 1}（${item.width ?? "?"} × ${item.height ?? "?"}）`}
                                type="checkbox"
                                className="mt-0.5"
                                checked={checked}
                                disabled={
                                  unsupported ||
                                  (!checked && selected.length >= 32) ||
                                  create.isPending
                                }
                                onChange={() =>
                                  setSelected((old) =>
                                    checked
                                      ? old.filter((id) => id !== item.task_id)
                                      : [...old, item.task_id],
                                  )
                                }
                              />
                              <span className="min-w-0">
                                <span className="block font-medium">样本 {index + 1}</span>
                                <span className="block text-muted-foreground">
                                  {item.width ?? "?"} × {item.height ?? "?"} ·{" "}
                                  {item.instances ?? "?"} 个真值
                                  {item.is_negative ? " · 冻结负样本" : ""}
                                  {unsupported
                                    ? ` · 不支持：${item.issue ?? "成员或预算不符合要求"}`
                                    : ""}
                                </span>
                              </span>
                            </label>
                            <CopyValueButton
                              value={item.task_id}
                              kind="id"
                              label="复制验证成员任务 ID"
                            />
                          </div>
                        );
                      }}
                    </VirtualListViewport>
                  )}
                </>
              )}
              <p className="mt-3 text-xs text-muted-foreground">
                选择会跨页保留；相同内容的不同成员分别计数。总真值不超过 2,000
                个，开始前会再次验证完整性与类别绑定。
              </p>
            </section>
            {error && (
              <p role="alert" className="text-sm text-status-danger">
                <CopyableError message={error.message} />
              </p>
            )}
            {create.error && create.error.name !== "AbortError" && (
              <p role="alert" className="text-sm text-status-danger">
                <CopyableError message={create.error.message} />
                。网络响应不确定时，可保持设置再次提交同一请求，或先查看评估历史。
              </p>
            )}
          </fieldset>

          <aside
            aria-label="评估配置与已选成员摘要"
            className="flex min-w-0 flex-col gap-3 border-t border-border pt-4 lg:sticky lg:top-0 lg:border-s lg:border-t-0 lg:ps-5 lg:pt-0"
          >
            <h2 className="text-sm font-semibold text-foreground">评估摘要</h2>
            <dl className="space-y-2 text-xs">
              <div className="flex items-baseline justify-between gap-2">
                <dt className="text-muted-foreground">候选模型</dt>
                <dd className="min-w-0 truncate font-medium text-foreground">
                  {selectedModelName}
                </dd>
              </div>
              <div className="flex items-baseline justify-between gap-2">
                <dt className="text-muted-foreground">部署资格</dt>
                <dd className="font-medium text-foreground">
                  {qualification.data && !qualification.error
                    ? "已通过核对"
                    : qualification.isFetching
                      ? "核对中…"
                      : "待验证"}
                </dd>
              </div>
              <div className="flex items-baseline justify-between gap-2">
                <dt className="text-muted-foreground">数据版本</dt>
                <dd className="min-w-0 truncate text-foreground">{selectedDatasetName}</dd>
              </div>
              <div className="flex items-baseline justify-between gap-2">
                <dt className="text-muted-foreground">数据用途</dt>
                <dd className="text-foreground">
                  {role === "held_out_test" ? "独立测试" : "验证集"}
                </dd>
              </div>
              <div className="flex items-baseline justify-between gap-2">
                <dt className="text-muted-foreground">已选成员</dt>
                <dd className="font-medium text-foreground tabular-nums">{selected.length} / 32</dd>
              </div>
              <div className="flex items-baseline justify-between gap-2">
                <dt className="text-muted-foreground">真值标注数</dt>
                <dd className="text-foreground tabular-nums">{selectedGroundTruthCount} / 2000</dd>
              </div>
              <div className="flex items-baseline justify-between gap-2">
                <dt className="text-muted-foreground">阈值（置信/IoU/NMS）</dt>
                <dd className="text-foreground tabular-nums">
                  {confidence} / {matchingIou} / {nmsIou}
                </dd>
              </div>
            </dl>
          </aside>
        </div>
      </form>
    </Modal>
  );
}
