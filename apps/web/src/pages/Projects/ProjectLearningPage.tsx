import {
  readDatasetTrainingFilter,
  datasetTrainingFilterSummary,
} from "../Datasets/datasetTrainingSelection";
import type { DatasetItemFilters } from "@/api/datasets";
import { randomId } from "@/utils/id";
import { CopyableError } from "@/components/ui/CopyableError";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Link, Navigate, Outlet, useParams, useSearchParams, useLocation } from "react-router-dom";
import { Database, FlaskConical, GitBranch, Layers, Settings2 } from "lucide-react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/shadcn/ui/tabs";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { batchesApi } from "@/api/batches";
import { asyncJobsApi } from "@/api/asyncJobs";
import { tasksApi } from "@/api/tasks";
import { trainingRunsApi } from "@/api/trainingRuns";
import {
  trainingDatasetsApi,
  type TrainingDatasetSummary,
  type TrainingDatasetPreflight,
  type TrainingDatasetSelection,
  type TrainingDatasetCreate,
} from "@/api/trainingDatasets";
import { useProject } from "@/hooks/useProjects";
import { useProjectDatasets } from "@/hooks/useDatasets";
import { Page } from "@/components/layout/Page";
import { Button } from "@/components/ui/Button";
import { InfoHint } from "@/components/ui/InfoHint";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualListViewport } from "@/components/ui/VirtualListViewport";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { NativeSelect } from "@/components/ui/NativeSelect";
import { listStyles } from "@/components/ui/listStyles";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { Modal } from "@/components/ui/Modal";
import { confirmDialog } from "@/components/ui/decisionDialog";
import { ProjectTrainingDataVersions } from "./ProjectTrainingDataVersions";
import { ProjectLearningSectionHeader } from "./ProjectLearningSectionHeader";
import { TrainingError } from "../Training/TrainingFeedback";
import { ProjectTrainingPanel } from "./ProjectTrainingPanel";
import { LineageOriginLink } from "../Training/LineageOriginLink";
import { ProjectModelsPanel } from "./ProjectModelsPanel";
import { ProjectLearningPolicyPanel } from "./ProjectLearningPolicyPanel";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { useTrainingListFilters, trainingRecordPath } from "../Training/TrainingListControls";
import { useAuthStore } from "@/stores/authStore";
import { segmentationTask, trainingTaskLabel } from "../Training/trainingPresentation";
import { newTrainingVersionName } from "../Training/trainingNames";
import { TASKS } from "@/api/generated/capabilityVocab.gen";
import type { ProjectTaskDatasetOut } from "@/api/generated/types.gen";
import { datasetParentReason } from "./datasetCompatibility";
import {
  CHECKING_DRAFT_STATE,
  isDraftStorageBlocked,
  toDraftStorageState,
  type CommitLifecycleState,
  type DraftStorageState,
  type StoredDatasetDraftEntry,
} from "./projectLearningDraftState";
import { ApiError } from "@/api/client";
import { useTrainingSessionRevision, useTrainingViewOwner } from "../Training/trainingViewOwner";
import {
  readTrainingDatasetDraft,
  saveTrainingDatasetDraft,
  removeMatchingTrainingDatasetDraft,
  upgradeTrainingDatasetDraft,
  discardTrainingDatasetDraft,
  trainingDatasetDraftSnapshot,
  type TrainingDatasetDraftOwner,
} from "../Training/trainingDatasetDraftStorage";

import {
  datasetDraftScope,
  nativeBridgeOf,
  supportsInstanceMaskBridge,
  instanceMaskBridge,
  type InstanceMaskBridge,
} from "../Training/trainingDatasetBridges";

type DatasetTask = ProjectTaskDatasetOut["task"];
type DatasetTaskFilter = DatasetTask | "all";
const datasetTasks: DatasetTask[] = ["detect", "segment", "classify", "pose", "obb"];
const isDatasetTask = (value: unknown): value is DatasetTask =>
  datasetTasks.includes(value as DatasetTask);
const isDatasetTaskFilter = (value: unknown): value is DatasetTaskFilter =>
  value === "all" || isDatasetTask(value);

export type ProjectLearningOutletContext = {
  createButtonRef: RefObject<HTMLButtonElement | null>;
};

const inputClass =
  "w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground";
const exclusionReasons: Record<string, string> = {
  unsupported_media: "不是图片任务",
  unusable_sample: "本轮标记为损坏、模糊或不可用",
  not_reviewed: "尚未审核通过",
  unconfirmed_negative: "空标注尚未明确确认为无目标",
};

function issueSamplePath(issue: TrainingDatasetPreflight["issues"][number]): string | null {
  const datasetId = issue.dataset_id;
  const itemId = issue.dataset_item_id;
  const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (
    typeof datasetId !== "string" ||
    !idPattern.test(datasetId) ||
    typeof itemId !== "string" ||
    !idPattern.test(itemId)
  )
    return null;
  return `/datasets/${datasetId}?${new URLSearchParams({ tab: "data", item: itemId })}`;
}

export function ProjectLearningPage() {
  const { id = "" } = useParams();
  const createButtonRef = useRef<HTMLButtonElement>(null);
  const [params] = useSearchParams();
  const location = useLocation();
  const userId = useAuthStore((state) => state.user?.id);
  const token = useAuthStore((state) => state.token);
  const revision = useTrainingSessionRevision();
  const sourceDataset = params.get("dataset_id") ?? "";
  const filterUrl = params.get("dataset_filter");
  const owner = useMemo(
    () => ({ id, userId, token, revision, sourceDataset, filterUrl, key: randomId() }),
    [id, userId, token, revision, sourceDataset, filterUrl],
  );
  if (params.get("new") === "1") {
    const next = new URLSearchParams();
    const framework = params.get("framework");
    if (framework === "ultralytics" || framework === "libreyolo") next.set("framework", framework);
    if (params.get("run")) next.set("return_run", params.get("run")!);
    return <Navigate replace to={`/projects/${id}/learning/new${next.size ? `?${next}` : ""}`} />;
  }
  if (!location.pathname.endsWith("/new")) {
    const activeTab = params.get("tab");
    if (activeTab === "models" && params.get("model"))
      return (
        <Navigate replace to={trainingRecordPath(id, "models", params.get("model")!, params)} />
      );
    const kind = activeTab === "data" ? "data" : "experiments";
    const selectedId =
      kind === "data" ? params.get("dataset") : (params.get("run") ?? params.get("return_run"));
    if (selectedId && (!activeTab || activeTab === "data" || activeTab === "training"))
      return <Navigate replace to={trainingRecordPath(id, kind, selectedId, params)} />;
  }
  return (
    <>
      <ProjectLearningContent
        key={owner.key}
        projectId={id}
        scope={owner.key}
        createButtonRef={createButtonRef}
      />
      <Outlet context={{ createButtonRef } satisfies ProjectLearningOutletContext} />
    </>
  );
}

function ProjectLearningContent({
  projectId,
  scope,
  createButtonRef,
}: {
  projectId: string;
  scope: string;
  createButtonRef: RefObject<HTMLButtonElement | null>;
}) {
  const [params, setParams] = useSearchParams();
  const { owner, owns, assert } = useTrainingViewOwner(projectId, scope);
  const datasetOwner = useCallback(
    (task: "detect" | "segment", bridge?: InstanceMaskBridge): TrainingDatasetDraftOwner => ({
      userId: owner.userId ?? "",
      sessionId: owner.sessionId ?? "",
      projectId,
      task,
      ...(bridge ? { bridge } : {}),
    }),
    [owner.userId, owner.sessionId, projectId],
  );
  const initialTask = params.get("data_task") === segmentationTask ? segmentationTask : "detect";
  const initialBridge =
    initialTask === "segment" && params.get("data_bridge") === instanceMaskBridge
      ? instanceMaskBridge
      : undefined;
  const [storedRequests] = useState(
    () =>
      new Map<string, StoredDatasetDraftEntry>([
        [datasetDraftScope("detect"), { body: null, storage: CHECKING_DRAFT_STATE }],
        [datasetDraftScope("segment"), { body: null, storage: CHECKING_DRAFT_STATE }],
        [
          datasetDraftScope("segment", instanceMaskBridge),
          { body: null, storage: CHECKING_DRAFT_STATE },
        ],
      ]),
  );
  const initialRequest = storedRequests.get(datasetDraftScope(initialTask, initialBridge))!;
  const initialBody = initialRequest.body;
  const tab = ["training", "data", "models", "automation"].includes(params.get("tab") ?? "")
    ? params.get("tab")!
    : "training";
  const changeTab = (value: string) =>
    setParams((previous) => {
      const next = new URLSearchParams(previous);
      next.set("tab", value);
      next.delete("new");
      return next;
    });
  const client = useQueryClient();
  const project = useProject(projectId);
  const datasetForm = useRef<HTMLElement>(null);
  const prepareButtonRef = useRef<HTMLButtonElement>(null);
  const versionNameRef = useRef<HTMLInputElement>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState(() => initialBody?.name ?? newTrainingVersionName());
  const [batchId, setBatchId] = useState(initialBody?.batch_id ?? "");
  const [sourceDatasetId, setSourceDatasetId] = useState(
    initialBody ? (initialBody.dataset_id ?? "") : (params.get("dataset_id") ?? ""),
  );
  const initialFilter = initialBody
    ? readDatasetTrainingFilter(
        initialBody.dataset_filter == null ? null : JSON.stringify(initialBody.dataset_filter),
        initialBody.dataset_id ?? "",
      )
    : readDatasetTrainingFilter(params.get("dataset_filter"), params.get("dataset_id") ?? "");
  const [datasetFilter, setDatasetFilter] = useState<DatasetItemFilters | undefined>(
    initialFilter.filter,
  );
  const [datasetFilterError, setDatasetFilterError] = useState(initialFilter.error);
  const [sourceDatasetConfirmed, setSourceDatasetConfirmed] = useState(false);
  const projectDatasets = useProjectDatasets(projectId);
  const [bridge, setBridge] = useState<InstanceMaskBridge | undefined>(
    nativeBridgeOf(initialBody?.bridge) ?? initialBridge,
  );
  const [parentId, setParentId] = useState(initialBody?.parent_id ?? "");
  const [trainingTask, setTrainingTask] =
    useState<NonNullable<TrainingDatasetSelection["task"]>>(initialTask);
  const [browseTask, setBrowseTask] = useState<DatasetTaskFilter>(
    isDatasetTaskFilter(params.get("data_task"))
      ? (params.get("data_task") as DatasetTaskFilter)
      : "detect",
  );
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const taskChosen = useRef(params.has("data_task") || params.has("dataset"));
  const [mode, setMode] = useState<"reviewed" | "manager_confirmed">(
    initialBody?.mode ?? "reviewed",
  );
  const [seed, setSeed] = useState(String(initialBody?.seed ?? 42));
  const [fraction, setFraction] = useState(String((initialBody?.validation_fraction ?? 0.2) * 100));
  const [selected, setSelected] = useState<string[]>(initialBody?.task_ids ?? []);
  const [negatives, setNegatives] = useState<string[]>(initialBody?.confirmed_negative_ids ?? []);
  const datasetList = useTrainingListFilters("data_list");
  const datasetSearch = useDebouncedValue(datasetList.filters.q);
  const setDetailId = (value: string) => {
    if (!owns()) return;
    setParams((previous) => {
      const next = new URLSearchParams(previous);
      if (value) next.set("dataset", value);
      else next.delete("dataset");
      ["data_class", "data_split", "data_kind", "data_page"].forEach((key) => next.delete(key));
      if (!value || next.get("data_baseline") === value) {
        next.delete("data_baseline");
        next.delete("data_change");
      }
      if (!value) next.delete("data_view");
      return next;
    });
  };
  const [report, setReport] = useState<TrainingDatasetPreflight | null>(null);
  const [error, setError] = useState("");
  const [pendingCreate, setPendingCreate] = useState<TrainingDatasetCreate | null>(initialBody);
  const [storageState, setStorageState] = useState<DraftStorageState>(initialRequest.storage);
  const [commitLifecycle, setCommitLifecycle] = useState<CommitLifecycleState>("idle");
  const commitCleanupCountRef = useRef(0);
  const requestId = useRef(initialBody?.request_id ?? randomId());
  const checkedDigest = useRef<string | null>(null);
  const selectionEpoch = useRef(0);
  const issueTaskOrdinals = useMemo(() => {
    const ordinals = new Map<string, number>();
    report?.issues.forEach((issue) => {
      const taskId = issue.task_id;
      if (typeof taskId !== "string" || !taskId || ordinals.has(taskId)) return;
      ordinals.set(taskId, ordinals.size + 1);
    });
    return ordinals;
  }, [report?.issues]);
  const draftSnapshot = {
    name,
    batchId,
    sourceDatasetId,
    datasetFilter,
    datasetFilterError,
    parentId,
    bridge,
    mode,
    seed,
    fraction,
    selected,
    negatives,
    report,
    requestId: requestId.current,
    checkedDigest: checkedDigest.current,
    error,
    pendingCreate,
    storageState,
  };
  const currentDraft = useRef(draftSnapshot);
  currentDraft.current = draftSnapshot;
  const taskDrafts = useRef(new Map<string, typeof draftSnapshot>());
  const activeDraft = useRef(datasetDraftScope(trainingTask, bridge));
  const preferredBridges = useRef(
    new Map<string, InstanceMaskBridge | undefined>([[initialTask, bridge]]),
  );
  const applyStoredRequest = useCallback(
    (scopeKey: string, stored: { body: TrainingDatasetCreate | null; error: string | null }) => {
      const nextEntry: StoredDatasetDraftEntry = {
        body: stored.body,
        storage: toDraftStorageState(stored.error),
      };
      storedRequests.set(scopeKey, nextEntry);
      taskDrafts.current.delete(scopeKey);
      if (activeDraft.current !== scopeKey) return;
      setStorageState(nextEntry.storage);
      setError("");
      setPendingCreate(nextEntry.body);
      requestId.current = nextEntry.body?.request_id ?? randomId();
      checkedDigest.current = null;
      setReport(null);
      if (nextEntry.body) {
        const body = nextEntry.body;
        setName(body.name);
        setBatchId(body.batch_id ?? "");
        setSourceDatasetId(body.dataset_id ?? "");
        const filter = readDatasetTrainingFilter(
          body.dataset_filter == null ? null : JSON.stringify(body.dataset_filter),
          body.dataset_id ?? "",
        );
        setDatasetFilter(filter.filter);
        setDatasetFilterError(filter.error);
        setParentId(body.parent_id ?? "");
        setMode(body.mode ?? "reviewed");
        setSeed(String(body.seed ?? 42));
        setFraction(String((body.validation_fraction ?? 0.2) * 100));
        setSelected(body.task_ids ?? []);
        setNegatives(body.confirmed_negative_ids ?? []);
      }
    },
    [storedRequests],
  );
  useEffect(() => {
    if (!owns()) return;
    const entries = [
      { task: "detect" as const },
      { task: "segment" as const },
      { task: "segment" as const, bridge: instanceMaskBridge },
    ] as const;
    void Promise.all(
      entries.map(async (entry) => {
        const bridge = "bridge" in entry ? entry.bridge : undefined;
        return [
          datasetDraftScope(entry.task, bridge),
          await readTrainingDatasetDraft(datasetOwner(entry.task, bridge)),
        ] as const;
      }),
    ).then((results) => {
      if (!owns()) return;
      results.forEach(([key, stored]) => applyStoredRequest(key, stored));
    });
  }, [applyStoredRequest, datasetOwner, owns]);
  const [recoveringRequest, setRecoveringRequest] = useState(false);
  const recoverStoredRequest = async (kind: "upgrade" | "legacy" | "current") => {
    if (!owns() || recoveringRequest) return;
    const selectedOwner = datasetOwner(trainingTask, bridge);
    const scopeKey = datasetDraftScope(trainingTask, bridge);
    let expected: string | null = null;
    if (kind !== "upgrade") {
      try {
        expected = trainingDatasetDraftSnapshot(selectedOwner)[kind];
      } catch {
        setStorageState({ kind: "corrupted", message: "无法读取浏览器存储，原记录未更改。" });
        return;
      }
      if (expected === null) {
        setStorageState({ kind: "corrupted", message: "指定记录已不存在，请刷新后检查。" });
        return;
      }
      if (
        !(await confirmDialog({
          title: kind === "legacy" ? "忽略旧版创建请求？" : "删除新版创建请求？",
          description:
            kind === "legacy"
              ? "旧记录仍会保留；若此前请求已提交，请先核对数据版本，避免重复创建。"
              : "删除后无法恢复新版记录。若此前请求已提交，请先核对数据版本。",
          confirmLabel: kind === "legacy" ? "忽略旧记录" : "删除记录",
          tone: "danger",
        }))
      )
        return;
    }
    if (!owns()) return;
    setRecoveringRequest(true);
    const failure =
      kind === "upgrade"
        ? await upgradeTrainingDatasetDraft(selectedOwner, assert)
        : await discardTrainingDatasetDraft(selectedOwner, kind, expected!, assert);
    if (!owns()) return;
    setRecoveringRequest(false);
    if (failure) {
      if (activeDraft.current === scopeKey) {
        setStorageState({ kind: "corrupted", message: failure });
      }
      return;
    }
    const stored = await readTrainingDatasetDraft(selectedOwner);
    if (!owns()) return;
    applyStoredRequest(scopeKey, stored);
  };
  const selection: TrainingDatasetSelection = useMemo(
    () => ({
      task: trainingTask,
      ...(bridge ? { bridge } : {}),
      batch_id: batchId || null,
      ...(sourceDatasetId ? { dataset_id: sourceDatasetId } : {}),
      ...(datasetFilter !== undefined ? { dataset_filter: datasetFilter } : {}),
      parent_id: parentId || null,
      mode,
      seed: Number(seed),
      validation_fraction: Number(fraction) / 100,
      task_ids: mode === "manager_confirmed" ? selected : [],
      confirmed_negative_ids: mode === "manager_confirmed" ? negatives : [],
    }),
    [
      trainingTask,
      bridge,
      batchId,
      sourceDatasetId,
      datasetFilter,
      parentId,
      mode,
      seed,
      fraction,
      selected,
      negatives,
    ],
  );
  const versions = useInfiniteQuery({
    queryKey: [
      "training-datasets",
      projectId,
      scope,
      browseTask,
      datasetSearch,
      datasetList.filters.status,
      datasetList.filters.created_from,
      datasetList.filters.created_to,
    ],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      trainingDatasetsApi.list(
        projectId,
        pageParam,
        undefined,
        { signal },
        {
          ...(browseTask !== "all" && { task: browseTask }),
          ...(datasetSearch && { q: datasetSearch }),
          ...(datasetList.filters.status && { status: datasetList.filters.status }),
          ...(datasetList.filters.created_from && {
            created_from: datasetList.filters.created_from,
          }),
          ...(datasetList.filters.created_to && { created_to: datasetList.filters.created_to }),
        },
        20,
      ),
    getNextPageParam: (lastPage) =>
      lastPage.has_more ? (lastPage.next_cursor ?? undefined) : undefined,
    enabled: tab === "data",
    refetchInterval: (query) =>
      tab === "data" &&
      query.state.data?.pages.some((p) =>
        p.items.some((item) => ["pending", "running"].includes(item.status)),
      )
        ? 2000
        : false,
  });
  const versionItems = useMemo(
    () => versions.data?.pages.flatMap((p) => p.items) ?? [],
    [versions.data],
  );
  const versionTotal = versions.data?.pages[0]?.total ?? null;
  const fetchNextVersions = useCallback(() => {
    void versions.fetchNextPage();
  }, [versions]);
  const taskDatasets = useQuery({
    queryKey: ["task-datasets", projectId, scope],
    queryFn: ({ signal }) => trainingDatasetsApi.taskDatasets(projectId, { signal }),
    enabled: tab === "data",
    retry: false,
    refetchInterval: (query) =>
      query.state.data?.items.some(
        (item) => (item.status_counts.pending ?? 0) + (item.status_counts.running ?? 0) > 0,
      )
        ? 2000
        : false,
  });
  const diagnostics = useInfiniteQuery({
    queryKey: ["task-dataset-diagnostics", projectId, scope],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      trainingDatasetsApi.unrecognizedVersions(projectId, pageParam, { signal }, 20),
    getNextPageParam: (lastPage) =>
      lastPage.has_more ? (lastPage.next_cursor ?? undefined) : undefined,
    enabled: tab === "data" && diagnosticsOpen,
    retry: false,
  });
  const diagnosticItems = useMemo(
    () => diagnostics.data?.pages.flatMap((p) => p.items) ?? [],
    [diagnostics.data],
  );
  const diagnosticsScrollRef = useRef<HTMLDivElement | null>(null);
  const fetchNextDiagnostics = useCallback(() => diagnostics.fetchNextPage(), [diagnostics]);
  const diagnosticsInfinite = useVirtualInfiniteList({
    itemCount: diagnosticItems.length,
    estimateSize: 56,
    hasNextPage: Boolean(diagnostics.hasNextPage),
    isFetchingNextPage: diagnostics.isFetchingNextPage,
    isFetchNextPageError: diagnostics.isFetchNextPageError,
    fetchNextPage: fetchNextDiagnostics,
    resetKey: `${projectId}:${scope}`,
    scrollElementRef: diagnosticsScrollRef,
    enabled: tab === "data" && diagnosticsOpen,
  });
  const catalog = useQuery({
    queryKey: ["training-catalog", projectId, scope],
    queryFn: ({ signal }) => trainingRunsApi.catalog(projectId, { signal }),
    enabled: tab === "data" && createOpen && trainingTask === "segment",
    retry: false,
  });
  const nativeMaskSupported = supportsInstanceMaskBridge(catalog.data);
  const bridgeQualified = bridge !== instanceMaskBridge || nativeMaskSupported;
  const parents = useInfiniteQuery({
    queryKey: ["training-dataset-parents", projectId, scope, trainingTask, bridge],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      trainingDatasetsApi.list(
        projectId,
        pageParam,
        "ready",
        { signal },
        { task: trainingTask },
        20,
      ),
    getNextPageParam: (lastPage) =>
      lastPage.has_more ? (lastPage.next_cursor ?? undefined) : undefined,
    enabled: tab === "data" && createOpen,
  });
  const parentItems = useMemo(
    () => parents.data?.pages.flatMap((p) => p.items) ?? [],
    [parents.data],
  );
  const parentTotal = parents.data?.pages[0]?.total ?? null;
  const selectedParent = useQuery({
    queryKey: ["training-dataset-parent", projectId, scope, parentId],
    queryFn: ({ signal }) => trainingDatasetsApi.getSummary(projectId, parentId, { signal }),
    enabled: createOpen && !!parentId,
  });
  const batches = useQuery({
    queryKey: ["batches", projectId, scope],
    queryFn: () => batchesApi.list(projectId),
    enabled: tab === "data",
  });
  const taskList = useInfiniteQuery({
    queryKey: ["learning-tasks", projectId, scope, sourceDatasetId, datasetFilter, batchId],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      assert(signal);
      const value = await tasksApi.listByProject(
        projectId,
        {
          dataset_id: sourceDatasetId || undefined,
          dataset_filter: datasetFilter,
          batch_id: batchId || undefined,
          limit: 50,
          ...(pageParam ? { cursor: pageParam } : {}),
        },
        { signal },
      );
      assert(signal);
      return value;
    },
    getNextPageParam: (lastPage) => lastPage.next_cursor ?? undefined,
    enabled: tab === "data" && mode === "manager_confirmed" && !datasetFilterError,
  });
  const learningTaskItems = useMemo(
    () => taskList.data?.pages.flatMap((page) => page.items) ?? [],
    [taskList.data?.pages],
  );
  const learningTasksScrollRef = useRef<HTMLDivElement | null>(null);
  const learningTasksInfinite = useVirtualInfiniteList({
    itemCount: learningTaskItems.length,
    estimateSize: 38,
    hasNextPage: Boolean(taskList.hasNextPage),
    isFetchingNextPage: taskList.isFetchingNextPage,
    isFetchNextPageError: taskList.isFetchNextPageError,
    fetchNextPage: () => taskList.fetchNextPage(),
    resetKey: JSON.stringify([projectId, scope, sourceDatasetId, datasetFilter, batchId]),
    scrollElementRef: learningTasksScrollRef,
    enabled:
      tab === "data" && mode === "manager_confirmed" && !datasetFilterError && !taskList.isLoading,
  });
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ["task-datasets", projectId] });
    void client.invalidateQueries({ queryKey: ["training-datasets", projectId] });
    void client.invalidateQueries({ queryKey: ["training-dataset", projectId] });
    void client.invalidateQueries({ queryKey: ["training-dataset-parents", projectId] });
  };
  const preflight = useMutation({
    mutationFn: () => {
      assert();
      if (
        commitCleanupCountRef.current > 0 ||
        currentDraft.current.pendingCreate ||
        isDraftStorageBlocked(currentDraft.current.storageState)
      )
        throw new DOMException("请先确认原创建请求", "AbortError");
      if (
        sourceDatasetId &&
        (!sourceDatasetConfirmed ||
          !projectDatasets.data?.some((dataset) => dataset.id === sourceDatasetId))
      )
        throw new Error("请确认当前项目关联的数据集范围后再检查");
      if (datasetFilterError) throw new Error(datasetFilterError);
      if (!bridgeQualified) throw new Error("当前训练执行器未提供原生实例掩码桥接资格");
      return trainingDatasetsApi.preflight(projectId, selection);
    },
    onMutate: () => selectionEpoch.current,
    onSuccess: (value, _variables, epoch) => {
      if (!owns() || epoch !== selectionEpoch.current) return;
      if (checkedDigest.current && checkedDigest.current !== value.digest)
        requestId.current = randomId();
      checkedDigest.current = value.digest;
      setReport(value);
      setError("");
    },
    onError: (reason: Error, _variables, epoch) => {
      if (!owns() || epoch !== selectionEpoch.current) return;
      setReport(null);
      setError(reason.message);
    },
  });
  const create = useMutation({
    mutationFn: async (body: TrainingDatasetCreate) => {
      assert();
      const stored = await readTrainingDatasetDraft(
        datasetOwner(body.task ?? "detect", nativeBridgeOf(body.bridge)),
      );
      assert();
      if (stored.error || JSON.stringify(stored.body) !== JSON.stringify(body))
        throw new Error(stored.error ?? "本地创建请求已变化，请刷新后核对。");
      return trainingDatasetsApi.create(projectId, body);
    },
    onMutate: async (body) => {
      assert();
      const epoch = selectionEpoch.current;
      const scopeKey = datasetDraftScope(body.task ?? "detect", nativeBridgeOf(body.bridge));
      const failure = await saveTrainingDatasetDraft(
        datasetOwner(body.task ?? "detect", nativeBridgeOf(body.bridge)),
        body,
        localStorage,
        assert,
      );
      assert();
      if (failure) {
        const stored = await readTrainingDatasetDraft(
          datasetOwner(body.task ?? "detect", nativeBridgeOf(body.bridge)),
        );
        assert();
        const entry: StoredDatasetDraftEntry = {
          body: stored.body,
          storage: toDraftStorageState(stored.error),
        };
        storedRequests.set(scopeKey, entry);
        if (epoch === selectionEpoch.current && stored.error) setStorageState(entry.storage);
        throw new Error(failure);
      }
      if (epoch !== selectionEpoch.current) {
        const latest = await readTrainingDatasetDraft(
          datasetOwner(body.task ?? "detect", nativeBridgeOf(body.bridge)),
        );
        storedRequests.set(scopeKey, {
          body: latest.body,
          storage: toDraftStorageState(latest.error),
        });
        assert();
        throw new DOMException("已切换任务，请确认原创建请求。", "AbortError");
      }
      currentDraft.current.pendingCreate = body;
      setPendingCreate(body);
      return epoch;
    },
    onSuccess: async (value, body, epoch) => {
      if (!owns()) return;
      commitCleanupCountRef.current += 1;
      setCommitLifecycle("committing_cleanup");
      try {
        const scopeKey = datasetDraftScope(body.task ?? "detect", nativeBridgeOf(body.bridge));
        const ownerForBody = datasetOwner(body.task ?? "detect", nativeBridgeOf(body.bridge));
        const failure = await removeMatchingTrainingDatasetDraft(
          ownerForBody,
          body,
          localStorage,
          assert,
        );
        if (!owns()) return;
        if (failure) {
          const stored = await readTrainingDatasetDraft(ownerForBody);
          if (!owns()) return;
          const entry: StoredDatasetDraftEntry = {
            body: stored.body,
            storage: toDraftStorageState(stored.error),
          };
          storedRequests.set(scopeKey, entry);
          if (epoch === selectionEpoch.current) {
            if (stored.error) setStorageState(entry.storage);
            setError(failure);
          }
          return;
        }
        const latest = await readTrainingDatasetDraft(ownerForBody);
        storedRequests.set(scopeKey, {
          body: latest.body,
          storage: toDraftStorageState(latest.error),
        });
        if (!owns()) return;
        refresh();
        const previous = taskDrafts.current.get(scopeKey);
        if (
          previous?.pendingCreate &&
          JSON.stringify(previous.pendingCreate) === JSON.stringify(body)
        )
          taskDrafts.current.set(scopeKey, {
            ...previous,
            pendingCreate: null,
            report: null,
            error: "",
            requestId: randomId(),
            checkedDigest: null,
          });
        setPendingCreate((current) =>
          current && JSON.stringify(current) === JSON.stringify(body) ? null : current,
        );
        if (epoch !== selectionEpoch.current) return;
        setDetailId(value.id);
        setCreateOpen(false);
        setName(newTrainingVersionName());
        setReport(null);
        requestId.current = randomId();
        checkedDigest.current = null;
      } finally {
        commitCleanupCountRef.current = Math.max(0, commitCleanupCountRef.current - 1);
        if (commitCleanupCountRef.current === 0 && owns()) {
          setCommitLifecycle("idle");
        }
      }
    },
    onError: async (reason: Error, body, epoch) => {
      if (!owns()) return;
      const scopeKey = datasetDraftScope(body.task ?? "detect", nativeBridgeOf(body.bridge));
      if (epoch === undefined && activeDraft.current !== scopeKey) return;
      commitCleanupCountRef.current += 1;
      setCommitLifecycle("committing_cleanup");
      try {
        const ownerForBody = datasetOwner(body.task ?? "detect", nativeBridgeOf(body.bridge));
        const stored = await readTrainingDatasetDraft(ownerForBody);
        if (!owns()) return;
        if (
          stored.error &&
          activeDraft.current === scopeKey &&
          (epoch === undefined || epoch === selectionEpoch.current)
        )
          setStorageState(toDraftStorageState(stored.error));
        const transientConflict =
          reason instanceof ApiError &&
          reason.status === 409 &&
          typeof reason.detailRaw === "object" &&
          reason.detailRaw !== null &&
          "reason" in reason.detailRaw &&
          ["project_busy", "account_busy", "membership_busy"].includes(
            String(reason.detailRaw.reason),
          );
        const refused =
          reason instanceof ApiError &&
          reason.status >= 400 &&
          reason.status < 500 &&
          ![408, 425, 429].includes(reason.status) &&
          !transientConflict;
        if (refused) {
          const failure = await removeMatchingTrainingDatasetDraft(
            ownerForBody,
            body,
            localStorage,
            assert,
          );
          if (!owns()) return;
          if (failure) {
            if (epoch === selectionEpoch.current) setError(failure);
            return;
          }
          const latest = await readTrainingDatasetDraft(ownerForBody);
          storedRequests.set(scopeKey, {
            body: latest.body,
            storage: toDraftStorageState(latest.error),
          });
          if (!owns()) return;
          const previous = taskDrafts.current.get(scopeKey);
          if (
            previous?.pendingCreate &&
            JSON.stringify(previous.pendingCreate) === JSON.stringify(body)
          )
            taskDrafts.current.set(scopeKey, {
              ...previous,
              pendingCreate: null,
              report: null,
              error: reason.message,
            });
          setPendingCreate((current) =>
            current && JSON.stringify(current) === JSON.stringify(body) ? null : current,
          );
        }
        if (epoch !== undefined && epoch !== selectionEpoch.current) return;
        setError(reason.message);
        if (refused) setReport(null);
      } finally {
        commitCleanupCountRef.current = Math.max(0, commitCleanupCountRef.current - 1);
        if (commitCleanupCountRef.current === 0 && owns()) {
          setCommitLifecycle("idle");
        }
      }
    },
  });
  const action = useMutation({
    mutationFn: async ({
      kind,
      version,
    }: {
      kind: "retry" | "download" | "delete" | "cancel";
      version: TrainingDatasetSummary;
    }) => {
      if (kind === "download") {
        const result = await trainingDatasetsApi.download(projectId, version.id);
        if (!owns()) return;
        const link = document.createElement("a");
        link.href = result.url;
        link.download = `${version.name}.zip`;
        link.rel = "noopener";
        link.click();
      } else if (kind === "retry") await trainingDatasetsApi.retry(projectId, version.id);
      else if (kind === "cancel" && version.async_job_id)
        await asyncJobsApi.cancel(version.async_job_id);
      else if (
        await confirmDialog({
          title: `删除训练数据版本“${version.name}”`,
          description: "将删除冻结图片和训练包。被后续版本引用的数据不能删除。",
          tone: "danger",
          confirmLabel: "删除数据版本",
        })
      ) {
        if (!owns()) return;
        await trainingDatasetsApi.remove(projectId, version.id);
        if (!owns()) return;
        setParams((previous) => {
          if (previous.get("dataset") !== version.id) return previous;
          const next = new URLSearchParams(previous);
          [
            "dataset",
            "data_baseline",
            "data_view",
            "data_change",
            "data_class",
            "data_split",
            "data_kind",
            "data_page",
          ].forEach((key) => next.delete(key));
          return next;
        });
      }
    },
    onSuccess: refresh,
    onError: (reason: Error) => setError(reason.message),
  });
  const draftBlocked = isDraftStorageBlocked(storageState);
  const busy = preflight.isPending || create.isPending || commitLifecycle === "committing_cleanup";
  const updateSelection = (update: () => void) => {
    if (
      !owns() ||
      busy ||
      commitCleanupCountRef.current > 0 ||
      currentDraft.current.pendingCreate ||
      draftBlocked
    )
      return;
    update();
    selectionEpoch.current += 1;
    requestId.current = randomId();
    checkedDigest.current = null;
    setReport(null);
    setError("");
  };
  const activateTask = useCallback(
    (task: typeof trainingTask, requestedBridge?: InstanceMaskBridge | "polygon") => {
      const nextBridge =
        task === "segment"
          ? requestedBridge === "polygon"
            ? undefined
            : (requestedBridge ?? preferredBridges.current.get(task))
          : undefined;
      const draftKey = datasetDraftScope(task, nextBridge);
      if (activeDraft.current === draftKey) return;
      taskDrafts.current.set(activeDraft.current, currentDraft.current);
      activeDraft.current = draftKey;
      preferredBridges.current.set(task, nextBridge);
      selectionEpoch.current += 1;
      const stored = storedRequests.get(draftKey)!;
      const body = stored.body;
      const draft =
        taskDrafts.current.get(draftKey) ??
        (body
          ? {
              name: body.name,
              batchId: body.batch_id ?? "",
              sourceDatasetId: body.dataset_id ?? "",
              datasetFilter: readDatasetTrainingFilter(
                body.dataset_filter == null ? null : JSON.stringify(body.dataset_filter),
                body.dataset_id ?? "",
              ).filter,
              datasetFilterError: "",
              parentId: body.parent_id ?? "",
              bridge: nativeBridgeOf(body.bridge),
              mode: body.mode ?? "reviewed",
              seed: String(body.seed ?? 42),
              fraction: String((body.validation_fraction ?? 0.2) * 100),
              selected: body.task_ids ?? [],
              negatives: body.confirmed_negative_ids ?? [],
              report: null,
              error: "",
              pendingCreate: body,
              storageState: stored.storage,
              requestId: body.request_id,
              checkedDigest: null,
            }
          : undefined);
      setTrainingTask(task);
      setBridge(nextBridge);
      setName(draft?.name ?? newTrainingVersionName());
      setBatchId(draft?.batchId ?? "");
      setSourceDatasetId(draft?.sourceDatasetId ?? params.get("dataset_id") ?? "");
      setDatasetFilter(
        draft
          ? draft.datasetFilter
          : readDatasetTrainingFilter(params.get("dataset_filter"), params.get("dataset_id") ?? "")
              .filter,
      );
      setDatasetFilterError(
        draft
          ? draft.datasetFilterError
          : readDatasetTrainingFilter(params.get("dataset_filter"), params.get("dataset_id") ?? "")
              .error,
      );
      setSourceDatasetConfirmed(false);
      setParentId(draft?.parentId ?? "");
      setMode(draft?.mode ?? "reviewed");
      setSeed(draft?.seed ?? "42");
      setFraction(draft?.fraction ?? "20");
      setSelected(draft?.selected ?? []);
      setNegatives(draft?.negatives ?? []);
      setReport(draft?.report ?? null);
      setError(draft?.error ?? "");
      setPendingCreate(draft?.pendingCreate ?? null);
      setStorageState(draft?.storageState ?? stored.storage);
      requestId.current = draft?.requestId ?? randomId();
      checkedDigest.current = draft?.checkedDigest ?? null;
    },
    [storedRequests, params],
  );
  const chooseTask = (task: DatasetTaskFilter, resetFilters = false) => {
    taskChosen.current = true;
    setBrowseTask(task);
    if (task === "detect" || task === "segment") activateTask(task);
    else {
      selectionEpoch.current += 1;
      setCreateOpen(false);
    }
    setParams((previous) => {
      const next = new URLSearchParams(previous);
      next.set("data_task", task);
      const nextBridge = task === "segment" ? preferredBridges.current.get(task) : undefined;
      if (nextBridge) next.set("data_bridge", nextBridge);
      else next.delete("data_bridge");
      next.delete("data_list_page");
      if (resetFilters)
        [...next.keys()]
          .filter((key) => key.startsWith("data_list_"))
          .forEach((key) => next.delete(key));
      [
        "dataset",
        "data_baseline",
        "data_view",
        "data_change",
        "data_class",
        "data_split",
        "data_kind",
        "data_page",
      ].forEach((key) => next.delete(key));
      return next;
    });
  };
  const toggleTask = (id: string) =>
    updateSelection(() => {
      setSelected((current) =>
        current.includes(id) ? current.filter((key) => key !== id) : [...current, id],
      );
      setNegatives((current) => current.filter((key) => key !== id));
    });
  const unsupported = project.data && (project.data.data_type ?? "image") !== "image";
  const detectionEnabled = !!project.data?.tool_bindings?.bbox?.enabled;
  const segmentationEnabled = !!project.data?.tool_bindings?.region?.enabled;
  const selectedTool = trainingTask === segmentationTask ? "region" : "bbox";
  const selectedBinding = project.data?.tool_bindings?.[selectedTool];
  const selectedClasses = selectedBinding?.classes ?? [];
  const selectedTaskEnabled =
    trainingTask === segmentationTask ? segmentationEnabled : detectionEnabled;
  const taskDataset = taskDatasets.data?.items.find((item) => item.task === browseTask);
  const createCapability = (
    browseTask === "all"
      ? taskDatasets.data?.items.find((item) => item.task === trainingTask)
      : taskDataset
  )?.capabilities.create_version;
  const qualifiedTask = browseTask === "all" || browseTask === "detect" || browseTask === "segment";
  const parentReason =
    parentId && selectedParent.data
      ? datasetParentReason(
          selectedParent.data,
          trainingTask,
          bridge ??
            (trainingTask === "segment" ? "ultralytics-simple-polygon-1" : "ultralytics-bbox-1"),
        )
      : null;
  useEffect(() => {
    if (taskChosen.current || !project.data) return;
    if (!segmentationEnabled && !detectionEnabled) {
      const first = taskDatasets.data?.items[0]?.task;
      if (first) {
        taskChosen.current = true;
        setBrowseTask(first);
      }
      return;
    }
    taskChosen.current = true;
    if (segmentationEnabled && !detectionEnabled) {
      activateTask(segmentationTask);
      setBrowseTask(segmentationTask);
    }
  }, [project.data, segmentationEnabled, detectionEnabled, activateTask, taskDatasets.data]);
  useEffect(() => {
    const rawTask = params.get("data_task");
    if (
      !isDatasetTaskFilter(rawTask) ||
      (rawTask !== "detect" && rawTask !== "segment" && rawTask === browseTask)
    )
      return;
    const requestedBridge =
      rawTask === "segment" && params.get("data_bridge") === instanceMaskBridge
        ? instanceMaskBridge
        : undefined;
    if (
      rawTask === browseTask &&
      activeDraft.current === datasetDraftScope(rawTask as "detect" | "segment", requestedBridge)
    )
      return;
    taskChosen.current = true;
    setBrowseTask(rawTask);
    if (rawTask === "detect" || rawTask === "segment")
      activateTask(rawTask, requestedBridge ?? "polygon");
    else {
      selectionEpoch.current += 1;
      setCreateOpen(false);
    }
  }, [params, browseTask, activateTask]);

  return (
    <Page>
      <header className="mb-5 grid grid-cols-[minmax(0,1fr)_auto] items-start gap-3">
        <div className="min-w-0">
          <h1
            title={project.data?.name}
            className="line-clamp-2 break-words text-heading font-semibold tracking-tight"
          >
            {project.data?.name ?? "项目训练"}
          </h1>
          <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span className={project.data?.display_id ? "font-mono" : undefined}>
              {project.data?.display_id ?? "项目训练"}
            </span>
            <span aria-hidden="true">/</span>
            <span>数据、实验与模型发布</span>
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-3">
          <LineageOriginLink projectId={projectId} returnTo={params.get("returnTo")} />
          <Link
            to={`/projects/${projectId}/settings`}
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-3 py-2 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <Settings2 aria-hidden="true" className="size-3.5" />
            项目设置
          </Link>
        </div>
      </header>
      {project.error && (
        <div className="mb-4">
          <TrainingError message={project.error.message} onRetry={() => void project.refetch()} />
        </div>
      )}
      <Tabs value={tab} activation="manual" onValueChange={changeTab}>
        <TabsList aria-label="项目训练功能" className="mb-5 gap-1 sm:gap-4">
          <TabsTrigger
            value="training"
            className="flex-1 px-1 text-xs sm:flex-none sm:px-2 sm:text-sm"
          >
            <FlaskConical className="hidden size-4 sm:block" />
            训练实验
          </TabsTrigger>
          <TabsTrigger value="data" className="flex-1 px-1 text-xs sm:flex-none sm:px-2 sm:text-sm">
            <Database className="hidden size-4 sm:block" />
            训练数据
          </TabsTrigger>
          <TabsTrigger
            value="models"
            className="flex-1 px-1 text-xs sm:flex-none sm:px-2 sm:text-sm"
          >
            <Layers className="hidden size-4 sm:block" />
            模型与发布
          </TabsTrigger>
          <TabsTrigger
            value="automation"
            className="flex-1 px-1 text-xs sm:flex-none sm:px-2 sm:text-sm"
          >
            <GitBranch className="hidden size-4 sm:block" />
            自动训练
          </TabsTrigger>
        </TabsList>
        <TabsContent value="data" keepMounted>
          {error && !createOpen && (
            <p
              role="alert"
              className="mb-4 rounded-md bg-status-danger-soft p-3 text-sm text-status-danger"
            >
              <CopyableError message={error} />
            </p>
          )}
          <ProjectLearningSectionHeader
            title="项目衍生数据集"
            hints={[
              {
                kind: "help",
                label: "查看衍生数据集说明",
                content: "按任务冻结训练与验证数据版本，查看样本分布与迭代变化。",
              },
            ]}
            actions={
              <>
                <Button
                  ref={prepareButtonRef}
                  size="sm"
                  variant="primary"
                  disabled={
                    !qualifiedTask ||
                    (!pendingCreate &&
                      (!!unsupported ||
                        !selectedTaskEnabled ||
                        createCapability?.supported === false))
                  }
                  onClick={() => setCreateOpen(true)}
                >
                  准备新版本
                </Button>
              </>
            }
          />
          {taskDatasets.error && (
            <TrainingError
              message={taskDatasets.error.message}
              onRetry={() => void taskDatasets.refetch()}
            />
          )}
          {taskDataset && (
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <p>
                本任务 {taskDataset.version_count} 个版本 · 已就绪{" "}
                {taskDataset.status_counts.ready ?? 0} 个
                {taskDataset.pending_membership_count > 0 &&
                  ` · ${taskDataset.pending_membership_count} 个历史版本待关联序号`}
              </p>
              <details>
                <summary className="cursor-pointer">查看任务能力</summary>
                <dl className="mt-2 grid gap-2 sm:grid-cols-2">
                  {(
                    [
                      ["create_version", "创建版本"],
                      ["qualified_training", "合格训练"],
                      ["overview_statistics", "概览统计"],
                      ["task_statistics", "任务统计"],
                      ["sample_preview", "样本预览"],
                      ["semantic_comparison", "语义比较"],
                    ] as const
                  ).map(([key, label]) => (
                    <div key={key}>
                      <dt className="inline font-medium text-foreground">{label}：</dt>
                      <dd className="inline">
                        {taskDataset.capabilities[key].supported
                          ? "可用"
                          : (taskDataset.capabilities[key].reason ?? "尚未资格验证")}
                      </dd>
                    </div>
                  ))}
                </dl>
              </details>
            </div>
          )}
          {(!qualifiedTask || createCapability?.supported === false) && (
            <p className="mb-4 rounded-md bg-muted p-3 text-xs text-muted-foreground">
              {createCapability?.reason ??
                "该任务的冻结、导出与训练链路尚未资格验证，暂不能创建版本。"}
            </p>
          )}
          {!!taskDatasets.data?.unrecognized_version_count && (
            <section className="mb-4 rounded-lg border border-border p-3 text-xs">
              <Button
                size="sm"
                variant="ghost"
                aria-expanded={diagnosticsOpen}
                onClick={() => setDiagnosticsOpen((value) => !value)}
              >
                未识别的历史版本 · {taskDatasets.data.unrecognized_version_count}
              </Button>
              {diagnosticsOpen && (
                <div className="mt-2 space-y-2">
                  <p className="text-muted-foreground">
                    这些记录未分配到任务版本流，原始冻结数据保持不变。
                  </p>
                  {diagnostics.isLoading && <p role="status">正在读取诊断…</p>}
                  {diagnostics.isError && diagnosticItems.length === 0 && (
                    <TrainingError
                      message={diagnostics.error.message}
                      onRetry={() => void diagnostics.refetch()}
                    />
                  )}
                  {diagnosticItems.length > 0 && (
                    <VirtualListViewport
                      items={diagnosticItems}
                      getItemKey={(item) => item.id}
                      estimateSize={56}
                      ariaLabel="历史版本诊断列表"
                      className="max-h-64 rounded-md border border-border"
                      scrollElementRef={diagnosticsScrollRef}
                      sentinelRef={diagnosticsInfinite.sentinelRef}
                      onVisibleRangeChange={diagnosticsInfinite.handleVisibleRange}
                      footer={
                        <VirtualListFooter
                          loadedCount={diagnosticItems.length}
                          total={diagnostics.data?.pages[0]?.total ?? null}
                          hasNextPage={Boolean(diagnostics.hasNextPage)}
                          isFetchingNextPage={diagnostics.isFetchingNextPage}
                          isFetchNextPageError={diagnostics.isFetchNextPageError}
                          onRetryNextPage={() => void diagnostics.fetchNextPage()}
                          onLoadMore={() => void diagnostics.fetchNextPage()}
                        />
                      }
                    >
                      {(item, index) => (
                        <div className={listStyles.row}>
                          <p className="flex min-w-0 items-center gap-1 font-medium">
                            <span className="min-w-0 truncate" title={item.name}>
                              {item.name}
                            </span>
                            <span className="shrink-0 text-xs font-normal text-muted-foreground">
                              记录 {index + 1}
                            </span>
                            <CopyValueButton
                              value={item.id}
                              kind="id"
                              label="复制历史数据版本 ID"
                            />
                          </p>
                          <p className="mt-1 break-all text-muted-foreground">
                            {item.raw_task ?? "任务缺失或非字符串"} · {item.reason}
                          </p>
                        </div>
                      )}
                    </VirtualListViewport>
                  )}
                </div>
              )}
            </section>
          )}
          {unsupported && (
            <p className="mb-4 rounded-md bg-muted p-3 text-xs text-muted-foreground">
              当前支持图片矩形框检测和单多边形实例分割数据，请切换到图片项目。
            </p>
          )}
          <ProjectTrainingDataVersions
            items={versionItems}
            total={versionTotal}
            loading={versions.isLoading}
            error={versions.error?.message}
            pending={action.isPending}
            hasNextPage={Boolean(versions.hasNextPage)}
            isFetchingNextPage={versions.isFetchingNextPage}
            isFetchNextPageError={versions.isFetchNextPageError}
            onFetchNextPage={fetchNextVersions}
            resetKey={`${browseTask}:${datasetSearch}:${datasetList.filters.status}:${datasetList.filters.created_from}:${datasetList.filters.created_to}`}
            onRetry={() => void versions.refetch()}
            href={(id) => trainingRecordPath(projectId, "data", id, params)}
            onAction={(kind, version) => action.mutate({ kind, version })}
            filters={datasetList.filters}
            onFilter={datasetList.update}
            onReset={() => chooseTask("all", true)}
            hasExtraFilters={browseTask !== "all"}
            showTask={browseTask === "all"}
            taskFilter={
              <NativeSelect
                aria-label="数据类型筛选"
                value={browseTask}
                disabled={busy}
                onChange={(event) => chooseTask(event.target.value as DatasetTaskFilter)}
              >
                <option value="all">全部类型</option>
                {[
                  ...new Set<DatasetTask>([
                    "detect",
                    "segment",
                    ...(taskDatasets.data?.items.map((item) => item.task) ?? []),
                    ...(browseTask === "all" ? [] : [browseTask]),
                  ]),
                ].map((task) => (
                  <option value={task} key={task}>
                    {task === "detect"
                      ? "目标检测"
                      : task === "segment"
                        ? "实例分割"
                        : TASKS[task].label}
                  </option>
                ))}
              </NativeSelect>
            }
          />
          <Modal
            open={createOpen}
            onClose={() => setCreateOpen(false)}
            title="新建数据版本"
            width={880}
            returnFocusRef={prepareButtonRef}
            initialFocusRef={versionNameRef}
          >
            <section ref={datasetForm} aria-labelledby="create-dataset-title" className="min-w-0">
              {storageState.kind === "checking" && (
                <p role="status" className="mb-4 text-xs text-muted-foreground">
                  正在检查本地创建请求…
                </p>
              )}
              {storageState.kind === "corrupted" && (
                <div className="mb-4">
                  <p role="alert" className="text-sm text-status-danger">
                    {storageState.message}
                  </p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      disabled={recoveringRequest}
                      onClick={() => void recoverStoredRequest("upgrade")}
                    >
                      升级旧版请求
                    </Button>
                    <Button
                      size="sm"
                      disabled={recoveringRequest}
                      onClick={() => void recoverStoredRequest("legacy")}
                    >
                      忽略旧版记录
                    </Button>
                    <Button
                      size="sm"
                      disabled={recoveringRequest}
                      onClick={() => void recoverStoredRequest("current")}
                    >
                      删除新版记录
                    </Button>
                  </div>
                </div>
              )}
              {error && (
                <p
                  role="alert"
                  className="mb-4 rounded-md bg-status-danger-soft p-3 text-sm text-status-danger"
                >
                  <CopyableError message={error} />
                </p>
              )}
              <div className="mb-4 flex items-center gap-1.5">
                <h2 id="create-dataset-title" className="text-sm font-semibold">
                  创建训练数据版本
                </h2>
                <InfoHint
                  kind="help"
                  label="查看训练数据冻结规则"
                  content="冻结本轮图片、标注与类别并生成含原图的训练包；后续修改标注不会改变已有版本。"
                />
              </div>
              {pendingCreate && (
                <div
                  role="status"
                  className="mb-4 rounded-md bg-status-caution-soft p-3 text-xs text-status-caution"
                >
                  <p>
                    上次创建结果尚未确认，原始请求已保留。确认会复用同一请求，避免重复创建；确认前暂时锁定编辑与重新检查。
                  </p>
                </div>
              )}
              {trainingTask === "segment" && (
                <label className="mb-4 grid gap-1.5 text-xs font-medium">
                  分割训练桥接
                  <select
                    className={inputClass}
                    value={bridge ?? "polygon"}
                    onChange={(event) => {
                      const nextBridge =
                        event.target.value === instanceMaskBridge ? instanceMaskBridge : "polygon";
                      activateTask("segment", nextBridge);
                      setParams(
                        (previous) => {
                          const next = new URLSearchParams(previous);
                          next.set("data_task", "segment");
                          if (nextBridge === instanceMaskBridge)
                            next.set("data_bridge", nextBridge);
                          else next.delete("data_bridge");
                          return next;
                        },
                        { replace: true },
                      );
                    }}
                  >
                    <option value="polygon">多边形训练</option>
                    <option value={instanceMaskBridge} disabled={!nativeMaskSupported}>
                      原生实例掩码训练{!nativeMaskSupported ? "（当前执行器尚未取得资格）" : ""}
                    </option>
                  </select>
                </label>
              )}
              <fieldset
                disabled={busy || !!pendingCreate || draftBlocked}
                className="grid gap-4 border-0 p-0 sm:grid-cols-2"
              >
                <label className="grid gap-1.5 text-xs font-medium sm:col-span-2">
                  训练任务
                  <select
                    className={inputClass}
                    value={trainingTask}
                    onChange={(event) => chooseTask(event.target.value as typeof trainingTask)}
                  >
                    <option value="detect" disabled={!detectionEnabled}>
                      图片目标检测 · 矩形框
                    </option>
                    <option value={segmentationTask} disabled={!segmentationEnabled}>
                      图片实例分割
                    </option>
                  </select>
                </label>
                <label className="grid gap-1.5 text-xs font-medium sm:col-span-2">
                  版本名称
                  <input
                    ref={versionNameRef}
                    className={inputClass}
                    value={name}
                    maxLength={120}
                    onChange={(event) => {
                      if (!owns() || busy || pendingCreate || draftBlocked) return;
                      setName(event.target.value);
                      requestId.current = randomId();
                    }}
                    placeholder="例如：路口车辆首轮数据"
                  />
                </label>
                <label className="grid gap-1.5 text-xs font-medium sm:col-span-2">
                  限定数据集
                  <select
                    aria-label="限定数据集"
                    className={inputClass}
                    value={sourceDatasetId}
                    disabled={projectDatasets.isLoading || !!projectDatasets.error}
                    onChange={(event) =>
                      updateSelection(() => {
                        setSourceDatasetId(event.target.value);
                        setDatasetFilter(undefined);
                        setDatasetFilterError("");
                        setSourceDatasetConfirmed(false);
                        setSelected([]);
                        setNegatives([]);
                      })
                    }
                  >
                    <option value="">整个项目的任务</option>
                    {sourceDatasetId &&
                      !projectDatasets.data?.some((dataset) => dataset.id === sourceDatasetId) && (
                        <option value={sourceDatasetId}>指定数据集</option>
                      )}
                    {projectDatasets.data?.map((dataset) => (
                      <option key={dataset.id} value={dataset.id}>
                        {dataset.name}
                      </option>
                    ))}
                  </select>
                </label>
                {(datasetFilter !== undefined || datasetFilterError) && (
                  <div className="space-y-2 rounded-md border border-border p-3 text-sm sm:col-span-2">
                    <p className="font-medium">数据集筛选范围</p>
                    {datasetFilterError ? (
                      <p role="alert" className="text-status-danger">
                        {datasetFilterError}
                      </p>
                    ) : (
                      <p className="break-all text-xs leading-relaxed text-muted-foreground">
                        {datasetTrainingFilterSummary(datasetFilter!)}
                      </p>
                    )}
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      仅选择当前项目中匹配条件的任务，再应用下方批次与标注资格。预检与创建核对成员，创建后固定范围；没有项目任务的样本不纳入。
                    </p>
                    <Button
                      type="button"
                      size="sm"
                      disabled={busy || !!pendingCreate || draftBlocked}
                      onClick={() =>
                        updateSelection(() => {
                          setDatasetFilter(undefined);
                          setDatasetFilterError("");
                          setSelected([]);
                          setNegatives([]);
                          setSourceDatasetConfirmed(false);
                        })
                      }
                    >
                      清除数据集筛选
                    </Button>
                  </div>
                )}
                {sourceDatasetId && (
                  <div className="rounded-md bg-muted p-3 text-xs sm:col-span-2">
                    <p className="mb-2">
                      仅纳入当前项目中属于所选数据集的任务，并继续应用下方批次与标注范围。不会纳入其他项目的标注。
                    </p>
                    <label className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={sourceDatasetConfirmed}
                        disabled={
                          !projectDatasets.data?.some((dataset) => dataset.id === sourceDatasetId)
                        }
                        onChange={(event) => setSourceDatasetConfirmed(event.target.checked)}
                      />
                      我已确认所选数据集与当前项目的冻结范围
                    </label>
                    {!projectDatasets.isLoading &&
                      !projectDatasets.error &&
                      !projectDatasets.data?.some((dataset) => dataset.id === sourceDatasetId) && (
                        <p role="alert" className="mt-2 text-status-danger">
                          此数据集未关联当前项目或已无权访问，请重新选择。
                        </p>
                      )}
                  </div>
                )}
                {projectDatasets.error && (
                  <p role="alert" className="text-xs text-status-danger sm:col-span-2">
                    数据集关联核验失败，请关闭后重试；不能扩大为整个项目。
                  </p>
                )}
                <label className="grid gap-1.5 text-xs font-medium">
                  数据范围
                  <select
                    className={inputClass}
                    value={batchId}
                    onChange={(event) =>
                      updateSelection(() => {
                        setBatchId(event.target.value);
                        setSelected([]);
                        setNegatives([]);
                      })
                    }
                  >
                    <option value="">
                      {sourceDatasetId ? "所选数据集内全部批次" : "整个项目"}
                    </option>
                    {batches.data?.map((batch) => (
                      <option key={batch.id} value={batch.id}>
                        {batch.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="grid gap-1.5 text-xs font-medium">
                  标注纳入方式
                  <select
                    className={inputClass}
                    value={mode}
                    onChange={(event) =>
                      updateSelection(() => {
                        setMode(event.target.value as typeof mode);
                        setSelected([]);
                        setNegatives([]);
                      })
                    }
                  >
                    <option value="reviewed">已审核通过</option>
                    <option value="manager_confirmed">负责人明确确认</option>
                  </select>
                </label>
                <label className="grid gap-1.5 text-xs font-medium sm:col-span-2">
                  继承数据划分
                  <select
                    className={inputClass}
                    value={parentId}
                    onChange={(event) => updateSelection(() => setParentId(event.target.value))}
                  >
                    <option value="">首次划分</option>
                    {parentId && !parentItems.some((version) => version.id === parentId) && (
                      <option value={parentId}>
                        {selectedParent.data?.name ?? "正在核验父版本…"}
                      </option>
                    )}
                    {parentItems
                      .filter(
                        (version) =>
                          version.status === "ready" && (version.task ?? "detect") === trainingTask,
                      )
                      .map((version) => (
                        <option
                          key={version.id}
                          value={version.id}
                          disabled={
                            !!datasetParentReason(
                              version,
                              trainingTask,
                              bridge ??
                                (trainingTask === "segment"
                                  ? "ultralytics-simple-polygon-1"
                                  : "ultralytics-bbox-1"),
                            )
                          }
                        >
                          {version.name}
                          {datasetParentReason(
                            version,
                            trainingTask,
                            bridge ??
                              (trainingTask === "segment"
                                ? "ultralytics-simple-polygon-1"
                                : "ultralytics-bbox-1"),
                          )
                            ? ` · ${datasetParentReason(version, trainingTask, bridge ?? (trainingTask === "segment" ? "ultralytics-simple-polygon-1" : "ultralytics-bbox-1"))}`
                            : ""}
                        </option>
                      ))}
                  </select>
                </label>
                {(parents.error || selectedParent.error) && (
                  <p role="alert" className="text-xs text-status-danger sm:col-span-2">
                    <CopyableError
                      message={parents.error?.message ?? selectedParent.error?.message}
                    />
                  </p>
                )}
                {parentReason && (
                  <p role="alert" className="text-xs text-status-caution sm:col-span-2">
                    父版本不可用：{parentReason}。服务端还会核验冻结分组证据。
                  </p>
                )}
                {(parents.hasNextPage || (parentTotal != null && parentTotal > 20)) && (
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground sm:col-span-2">
                    <span className="tabular-nums">
                      已加载 {parentItems.length}
                      {parentTotal != null ? ` / 共 ${parentTotal}` : ""} 个已就绪版本
                    </span>
                    {parents.hasNextPage && (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={parents.isFetchingNextPage}
                        onClick={() => void parents.fetchNextPage()}
                      >
                        {parents.isFetchingNextPage ? "正在加载…" : "加载更多父版本"}
                      </Button>
                    )}
                  </div>
                )}
                <div className="rounded-md bg-muted p-3 text-xs sm:col-span-2" aria-live="polite">
                  <p className="font-medium">
                    抽取范围：{trainingTaskLabel(trainingTask)} · {selectedTool} 工具
                  </p>
                  <p className="mt-1 text-muted-foreground">
                    类别（{selectedClasses.length}）：
                    {selectedClasses
                      .map((value) => (typeof value === "string" ? value : value.name))
                      .join("、") || "尚未配置"}
                  </p>
                  <p className="mt-1 text-muted-foreground">
                    每个版本固定一个训练任务。同一项目可分别创建检测、分割等数据版本；其他工具标注会排除并计数。无目标确认仅针对当前所选任务。
                  </p>
                </div>
                {trainingTask === segmentationTask && !nativeMaskSupported && (
                  <p className="text-xs text-muted-foreground sm:col-span-2">
                    {catalog.isFetching
                      ? "正在确认原生实例掩码训练资格…"
                      : "当前训练执行器未提供原生实例掩码桥接资格，暂不能选择该训练方式。"}
                  </p>
                )}
                {trainingTask === segmentationTask && bridge === instanceMaskBridge && (
                  <p className="text-xs leading-relaxed text-muted-foreground sm:col-span-2">
                    使用冻结的逐实例 RLE，纳入画笔、SAM
                    修正和多边形栅格化后的掩码；孔洞、多部件与重叠实例分别保留。该训练包只供已资格验证的原生掩码消费者使用。不同桥接不能直接继承划分。
                  </p>
                )}
                {trainingTask === segmentationTask && !bridge && (
                  <p className="text-xs leading-relaxed text-muted-foreground sm:col-span-2">
                    仅接受 region 的无洞单多边形。洞、多部件、栅格 mask
                    会在预检时报错；其他工具的标注会单独计数并排除。训练包保留实例来源；原生 mask
                    的像素覆盖取决于训练分辨率。
                  </p>
                )}
                <label className="grid gap-1.5 text-xs font-medium">
                  验证集比例（%）
                  <input
                    type="number"
                    min={5}
                    max={50}
                    className={inputClass}
                    value={fraction}
                    onChange={(event) => updateSelection(() => setFraction(event.target.value))}
                  />
                </label>
                <label className="grid gap-1.5 text-xs font-medium">
                  划分随机种子
                  <input
                    type="number"
                    min={0}
                    max={2147483647}
                    className={inputClass}
                    value={seed}
                    onChange={(event) => updateSelection(() => setSeed(event.target.value))}
                  />
                </label>
                {mode === "manager_confirmed" && (
                  <div className="sm:col-span-2">
                    <p className="mb-2 text-xs text-muted-foreground">
                      选择本轮确认用于训练的任务。空白图片只有勾选“确认为无目标”后才会作为负样本。
                    </p>
                    {taskList.error && (
                      <p role="alert" className="text-xs text-status-danger">
                        <CopyableError message={taskList.error.message} />
                      </p>
                    )}
                    {learningTaskItems.length > 0 ? (
                      <VirtualListViewport
                        items={learningTaskItems}
                        getItemKey={(task) => task.id}
                        estimateSize={38}
                        ariaLabel="确认训练任务列表"
                        className="max-h-64 rounded-md border border-border"
                        listClassName="divide-y divide-border"
                        scrollElementRef={learningTasksScrollRef}
                        sentinelRef={learningTasksInfinite.sentinelRef}
                        onVisibleRangeChange={learningTasksInfinite.handleVisibleRange}
                        footer={
                          <VirtualListFooter
                            loadedCount={learningTaskItems.length}
                            total={taskList.data?.pages[0]?.total ?? undefined}
                            hasNextPage={Boolean(taskList.hasNextPage)}
                            isFetchingNextPage={taskList.isFetchingNextPage}
                            isFetchNextPageError={taskList.isFetchNextPageError}
                            onRetryNextPage={() => void taskList.fetchNextPage()}
                            onLoadMore={learningTasksInfinite.triggerNextPage}
                          />
                        }
                      >
                        {(task) => (
                          <div className="flex flex-wrap items-center justify-between gap-3 px-3 py-2 text-xs">
                            <label className="flex min-w-0 items-center gap-2">
                              <input
                                type="checkbox"
                                checked={selected.includes(task.id)}
                                onChange={() => toggleTask(task.id)}
                              />
                              <span className="truncate">
                                {task.display_id} · {task.file_name}
                              </span>
                            </label>
                            <label className="flex items-center gap-2 text-muted-foreground">
                              <input
                                type="checkbox"
                                disabled={!selected.includes(task.id)}
                                checked={negatives.includes(task.id)}
                                onChange={() =>
                                  updateSelection(() =>
                                    setNegatives((current) =>
                                      current.includes(task.id)
                                        ? current.filter((key) => key !== task.id)
                                        : [...current, task.id],
                                    ),
                                  )
                                }
                              />
                              确认为无目标
                            </label>
                          </div>
                        )}
                      </VirtualListViewport>
                    ) : (
                      !taskList.isLoading && (
                        <div className="rounded-md border border-border px-3 py-4 text-center text-xs text-muted-foreground">
                          暂无可选任务
                        </div>
                      )
                    )}
                    <div className="mt-2 flex items-center gap-3 text-xs text-muted-foreground">
                      <span>已选择 {selected.length} 个任务</span>
                    </div>
                  </div>
                )}
              </fieldset>
              <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-border pt-4">
                <Button
                  disabled={
                    busy ||
                    draftBlocked ||
                    !!pendingCreate ||
                    !selectedTaskEnabled ||
                    !bridgeQualified ||
                    !!datasetFilterError ||
                    (!!sourceDatasetId &&
                      (!sourceDatasetConfirmed ||
                        !projectDatasets.data?.some(
                          (dataset) => dataset.id === sourceDatasetId,
                        ))) ||
                    !selectedClasses.length ||
                    !!parentReason ||
                    (!!parentId && !selectedParent.isSuccess) ||
                    (mode === "manager_confirmed" && !selected.length) ||
                    !seed ||
                    !fraction
                  }
                  onClick={() => preflight.mutate()}
                >
                  {preflight.isPending ? "正在检查素材…" : "检查训练数据"}
                </Button>
                <Button
                  variant="primary"
                  disabled={
                    busy ||
                    draftBlocked ||
                    (!pendingCreate &&
                      ((!!sourceDatasetId && !sourceDatasetConfirmed) ||
                        !bridgeQualified ||
                        !report?.ready ||
                        !name.trim() ||
                        !!parentReason ||
                        (!!parentId && !selectedParent.isSuccess)))
                  }
                  onClick={() =>
                    create.mutate(
                      pendingCreate ?? {
                        ...selection,
                        name: name.trim(),
                        request_id: requestId.current,
                        preflight_digest: report!.digest,
                      },
                    )
                  }
                >
                  {create.isPending
                    ? "正在创建…"
                    : pendingCreate
                      ? "确认原创建请求"
                      : "创建数据版本"}
                </Button>
              </div>
              {report && (
                <div className="mt-4 rounded-md bg-muted p-3 text-xs" aria-live="polite">
                  <p className="font-medium">
                    {report.ready ? "数据检查通过" : "需要处理数据问题"}
                  </p>
                  <p className="mt-2 text-muted-foreground">
                    正样本 {report.summary.positives} · 负样本 {report.summary.negatives} · 排除{" "}
                    {report.summary.excluded} · 类别 {report.classes.length}
                  </p>
                  <p className="mt-1 text-muted-foreground">
                    {trainingTaskLabel(report.task ?? trainingTask)} · 对象{" "}
                    {report.summary.objects ?? 0} · 排除其他工具标注{" "}
                    {report.summary.excluded_annotations ?? 0} 条
                  </p>
                  {!!report.summary.reference_samples && (
                    <p className="mt-2 text-muted-foreground">
                      引用图片 {report.summary.reference_samples} 张；预计新增原图副本{" "}
                      {(report.summary.original_copy_bytes ?? 0).toLocaleString()} 字节。
                      创建版本时保存独立训练副本，就绪版本不随源目录变化。
                    </p>
                  )}
                  {report.issues.map((issue, index) => {
                    const taskId = typeof issue.task_id === "string" ? issue.task_id : "";
                    const taskOrdinal = taskId ? issueTaskOrdinals.get(taskId) : undefined;
                    const samplePath = issueSamplePath(issue);
                    return (
                      <p className="mt-2 text-status-danger" key={index}>
                        {String(issue.message ?? issue.code)}
                        {taskId && taskOrdinal !== undefined && (
                          <span className="ml-1 inline-flex items-center gap-1">
                            任务 {taskOrdinal}
                            <CopyValueButton value={taskId} kind="id" label="复制问题任务 ID" />
                          </span>
                        )}
                        {samplePath && (
                          <Link
                            to={samplePath}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="ml-2 inline-flex text-sm text-foreground underline decoration-border-strong underline-offset-2 hover:decoration-foreground"
                          >
                            处理原图来源（新标签页）
                          </Link>
                        )}
                      </p>
                    );
                  })}
                  {report.issues.some((issue) => issueSamplePath(issue)) && (
                    <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                      入口会在新标签页打开样本检查器，可核验原图、关联备用来源；必要时联系来源管理员恢复连接。
                      当前准备表单和预检报告会保留，处理后返回此页点击“检查训练数据”重试。
                    </p>
                  )}
                  {report.excluded.length > 0 && (
                    <details className="mt-2">
                      <summary className="cursor-pointer">查看排除原因</summary>
                      <ul className="mt-2 space-y-1">
                        {report.excluded.map((item, index) => (
                          <li key={index}>
                            任务 {index + 1}
                            <CopyValueButton
                              value={String(item.task_id)}
                              kind="id"
                              label="复制排除样本任务 ID"
                            />
                            ：{exclusionReasons[String(item.code)] ?? "不符合当前数据条件"}
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                </div>
              )}
            </section>
          </Modal>
        </TabsContent>
        <TabsContent value="training">
          {unsupported ? (
            <p className="rounded-lg bg-muted p-5 text-sm text-muted-foreground">
              当前支持图片目标检测和单多边形实例分割训练，请切换到图片项目。
            </p>
          ) : (
            <ProjectTrainingPanel
              projectId={projectId}
              scope={scope}
              createButtonRef={createButtonRef}
              initialRunId={params.get("run") ?? params.get("return_run") ?? ""}
              initialAttemptId={params.get("attempt") ?? ""}
              onAttemptSelect={(attemptId, runId) =>
                setParams((previous) => {
                  const next = new URLSearchParams(previous);
                  next.set("attempt", attemptId);
                  next.set("run", runId);
                  return next;
                })
              }
            />
          )}
        </TabsContent>
        <TabsContent value="models">
          {(unsupported || (!detectionEnabled && !segmentationEnabled)) && (
            <p className="rounded-lg bg-muted p-5 text-sm text-muted-foreground">
              当前模型回流支持图片目标检测与实例分割项目。
            </p>
          )}
          {!unsupported && (detectionEnabled || segmentationEnabled) && (
            <ProjectModelsPanel
              projectId={projectId}
              classes={[]}
              taskClasses={{
                ...(detectionEnabled
                  ? {
                      detect: (project.data?.tool_bindings?.bbox?.classes ?? []).map(
                        (item) => item.name,
                      ),
                    }
                  : {}),
                ...(segmentationEnabled
                  ? {
                      segment: (project.data?.tool_bindings?.region?.classes ?? []).map(
                        (item) => item.name,
                      ),
                    }
                  : {}),
              }}
            />
          )}
        </TabsContent>
        <TabsContent value="automation">
          {(unsupported || (!detectionEnabled && !segmentationEnabled)) && (
            <p className="rounded-lg bg-muted p-5 text-sm text-muted-foreground">
              当前自动训练支持图片目标检测与实例分割项目。
            </p>
          )}
          {!unsupported && (detectionEnabled || segmentationEnabled) && (
            <ProjectLearningPolicyPanel
              projectId={projectId}
              taskAvailability={{ detect: detectionEnabled, segment: segmentationEnabled }}
            />
          )}
        </TabsContent>
      </Tabs>
    </Page>
  );
}
