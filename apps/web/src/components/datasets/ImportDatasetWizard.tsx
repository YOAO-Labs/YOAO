import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { FileInput, FileInputDropzone, FileInputTrigger } from "@ui-sdk/react/file-input";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Tabs, TabsTab } from "@ui-sdk/react/tabs";
import { TabsList } from "@/components/shadcn/ui/tabs";
import { CopyableError } from "@/components/ui/CopyableError";
import { useEffect, useMemo, useReducer, useRef, useState, type CSSProperties } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { useAuthStore } from "@/stores/authStore";
import { useSessionGuard, useSessionRevision } from "@/hooks/useSessionGuard";
import { safeDatasetsReturn } from "@/pages/Datasets/datasetsUrlState";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { confirmDialog } from "@/components/ui/decisionDialog";
import { Icon } from "@/components/ui/Icon";
import { useAppMotion } from "@/components/motion/MotionRuntimeContext";
import { WizardActionTransition, WizardStepTransition } from "@/components/ui/WizardStepTransition";
import { useElementStyle } from "@/components/ui/useElementStyle";
import { useToastStore } from "@/components/ui/Toast";
import { useCreateDataset } from "@/hooks/useDatasets";
import { usePermissions } from "@/hooks/usePermissions";
import { datasetsApi } from "@/api/datasets";
import { datasetSourcesApi } from "@/api/datasetSources";
import { AxisConventionPicker } from "@/components/datasets/AxisConventionPicker";
import {
  DatasetSourceConfigForm,
  type DatasetSourceFormDraft,
} from "@/components/datasets/DatasetSourceConfigForm";
import { DirectoryReferencePanel } from "@/components/datasets/DirectoryReferencePanel";
import { runUploadQueue, type QueueItem } from "@/utils/uploadQueue";
import { MULTIPART_THRESHOLD } from "./datasetMultipart";
import { datasetFileTasks } from "./datasetFileUpload";
import type { LidarAxisConvention } from "@/pages/Workbench/stages/three-d/geometry/axisConvention";
import {
  createInitialWizardState,
  importDatasetWizardReducer,
  isMetadataValid,
  isSourceMountSupported,
  isSourceReady,
  snapshotQueueItems,
  toSourceDatasetType,
  type InitialDatasetContext,
  type MountStage,
  type Step,
  type UploadMode,
  type WizardSource,
  type ZipResult,
} from "./importDatasetWizardState";
import styles from "./ImportDatasetWizard.module.css";

const ZIP_MAX_BYTES = 200 * 1024 * 1024;

export interface ImportDatasetWizardProps {
  open: boolean;
  onClose: () => void;
  datasetId?: string;
  datasetName?: string;
  datasetDataType?: string;
  datasetIsTemporal?: boolean;
  datasetAxisConvention?: LidarAxisConvention | null;
  onUploaded?: (datasetId: string, addedCount: number) => void;
}

const DATA_TYPES: Array<{ key: string; label: string }> = [
  { key: "image", label: "图像" },
  { key: "video", label: "视频" },
  { key: "point_cloud", label: "3D 点云" },
  { key: "multimodal", label: "多模态" },
  { key: "other", label: "其他" },
];

const STEP_LABELS: Record<Step, string> = {
  1: "基本信息",
  2: "接入方式",
  3: "传输或预检",
};

const MOUNT_STAGE_LABELS: Record<Exclude<MountStage, "ready" | "error">, string> = {
  probing: "正在探测扫描节点与存储位置连通性…",
  creating_dataset: "正在创建数据集…",
  creating_source: "正在保存数据源配置…",
  starting_scan: "正在启动首次只读预扫描…",
};

function cx(...classes: Array<string | false | null | undefined>) {
  return classes.filter(Boolean).join(" ");
}

function ProgressFill({ progress, color }: { progress: number; color: string }) {
  const clamped = Math.max(0, Math.min(100, progress));
  const ref = useElementStyle<HTMLDivElement>({
    "--progress-scale": String(clamped / 100),
    "--progress-color": color,
  } as CSSProperties);
  return <div ref={ref} className={styles.progressFill} />;
}

export function ImportDatasetWizard(props: ImportDatasetWizardProps) {
  const revision = useSessionRevision();
  const { role } = usePermissions();
  return (
    <ImportDatasetWizardOwner
      key={`${revision}/${role}/${props.datasetId ?? "new"}/${props.datasetDataType ?? ""}/${props.open}`}
      {...props}
    />
  );
}

function ImportDatasetWizardOwner({
  open,
  onClose,
  datasetId,
  datasetName,
  datasetDataType,
  datasetIsTemporal,
  datasetAxisConvention,
  onUploaded,
}: ImportDatasetWizardProps) {
  const location = useLocation();
  const capture = useSessionGuard();
  const currentOwner = capture();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const pushToast = useToastStore((s) => s.push);
  const actorId = useAuthStore((state) => state.user?.id ?? null);
  const { role } = usePermissions();
  const canManage = role === "super_admin" || role === "project_admin";
  const createDataset = useCreateDataset();

  const skipCreate = !!datasetId;
  const initialDataset = useMemo<InitialDatasetContext | undefined>(
    () =>
      datasetId
        ? {
            id: datasetId,
            name: datasetName,
            dataType: datasetDataType ?? "image",
            isTemporal: datasetIsTemporal,
            axisConvention: datasetAxisConvention,
          }
        : undefined,
    [datasetAxisConvention, datasetDataType, datasetId, datasetIsTemporal, datasetName],
  );

  const [state, dispatch] = useReducer(
    importDatasetWizardReducer,
    initialDataset,
    createInitialWizardState,
  );
  const [mountValidationError, setMountValidationError] = useState<string | null>(null);
  const [stepMotion, setStepMotion] = useState<{
    step: Step;
    direction: 1 | -1;
    version: number;
    navigated: boolean;
  }>({
    step: state.step,
    direction: 1,
    version: 0,
    navigated: false,
  });
  if (stepMotion.step !== state.step) {
    setStepMotion({
      step: state.step,
      direction: state.step >= stepMotion.step ? 1 : -1,
      version: stepMotion.version + 1,
      navigated: true,
    });
  }

  const submitLockRef = useRef(false);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const createAttemptRef = useRef<{ request: string; key: string } | null>(null);
  const mountedSourceIdRef = useRef<string | null>(null);
  const sourceCreateAttemptRef = useRef<{ request: string; key: string } | null>(null);
  const zipUploadAttemptRef = useRef<{
    datasetId: string;
    file: File;
    key: string;
  } | null>(null);
  const activeRef = useRef(false);

  useEffect(() => {
    activeRef.current = open;
    return () => {
      activeRef.current = false;
      uploadAbortRef.current?.abort();
      uploadAbortRef.current = null;
      submitLockRef.current = false;
    };
  }, [open]);

  useEffect(() => {
    if (!open) {
      uploadAbortRef.current?.abort();
      uploadAbortRef.current = null;
      submitLockRef.current = false;
      mountedSourceIdRef.current = null;
      sourceCreateAttemptRef.current = null;
      setMountValidationError(null);
      dispatch({ type: "RESET", initialDataset });
      createAttemptRef.current = null;
      zipUploadAttemptRef.current = null;
      createDataset.reset();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const trimmedName = state.metadata.name.trim();
  const nameValid = isMetadataValid(state.metadata, skipCreate);
  const targetDatasetId = datasetId || state.created?.id;
  const hasActiveUpload =
    state.step === 3 && (state.mode === "files" || state.mode === "zip") && state.running;
  const mountSupported = isSourceMountSupported(state.metadata.dataType, state.metadata.isTemporal);
  const isWideSourceView =
    (state.step === 2 && state.source.mode === "source") ||
    (state.step === 3 && state.mode === "source");

  const handleRequestClose = async () => {
    if (hasActiveUpload) {
      const confirmed = await confirmDialog({
        tone: "danger",
        title: "中止上传并关闭",
        description: "当前仍有文件正在上传，关闭将中止在途传输。确定要关闭吗？",
        confirmLabel: "中止并关闭",
      });
      if (!confirmed || !currentOwner() || !activeRef.current) return;
      uploadAbortRef.current?.abort();
      uploadAbortRef.current = null;
      submitLockRef.current = false;
    }
    if (state.step === 3 && state.mode === "source" && targetDatasetId) {
      void queryClient.invalidateQueries({ queryKey: ["datasets"] });
      void queryClient.invalidateQueries({ queryKey: ["dataset-items", targetDatasetId] });
      void queryClient.invalidateQueries({ queryKey: ["dataset-workbench", targetDatasetId] });
    }
    onClose();
  };

  const viewDataset = () => {
    const id = targetDatasetId;
    onClose();
    if (!id) return;
    const returnTo =
      location.pathname === "/datasets"
        ? `${location.pathname}${location.search}`
        : new URLSearchParams(location.search).get("return");
    const back = new URL(safeDatasetsReturn(returnTo), window.location.origin);
    back.searchParams.delete("import");
    navigate(`/datasets/${id}?${new URLSearchParams({ return: back.pathname + back.search })}`);
  };

  const openSourcesPage = (sourceId: string | null, scanId: string | null) => {
    const id = targetDatasetId;
    onClose();
    if (!id) return;
    const params = new URLSearchParams();
    if (sourceId) params.set("source", sourceId);
    if (scanId) params.set("scan", scanId);
    const returnTo =
      location.pathname === "/datasets"
        ? `${location.pathname}${location.search}`
        : new URLSearchParams(location.search).get("return");
    const back = new URL(safeDatasetsReturn(returnTo), window.location.origin);
    back.searchParams.delete("import");
    params.set("return", back.pathname + back.search);
    navigate(`/datasets/${id}/sources?${params}`);
  };

  const ensureDataset = async (current: () => boolean): Promise<string | null> => {
    if (targetDatasetId) return targetDatasetId;
    const payload = {
      name: trimmedName,
      description: state.metadata.description.trim() || undefined,
      data_type: state.metadata.dataType,
      axis_convention:
        state.metadata.dataType === "point_cloud" || state.metadata.dataType === "multimodal"
          ? state.metadata.axisConvention
          : undefined,
      is_temporal: state.metadata.isTemporal || undefined,
    };
    const request = JSON.stringify([actorId, payload]);
    let attempt = createAttemptRef.current;
    if (!attempt || attempt.request !== request) {
      attempt = { request, key: crypto.randomUUID() };
      createAttemptRef.current = attempt;
    }
    try {
      const dsResp = await createDataset.mutateAsync({
        payload,
        idempotencyKey: attempt.key,
      });
      if (!current()) return null;
      if (createAttemptRef.current?.key === attempt.key) createAttemptRef.current = null;
      dispatch({ type: "SET_CREATED", dataset: dsResp });
      return dsResp.id;
    } catch (err) {
      if (!current()) return null;
      pushToast({
        msg: "创建数据集失败",
        sub: err instanceof Error ? err.message : String(err),
        kind: "error",
      });
      return null;
    }
  };

  const startFilesUpload = async (filesToUpload: File[]) => {
    if (submitLockRef.current || !filesToUpload.length) return;
    submitLockRef.current = true;
    const current = capture();
    dispatch({ type: "SET_SUBMITTING", submitting: true });

    try {
      const dsId = await ensureDataset(current);
      if (!dsId || !current()) {
        if (current()) dispatch({ type: "SET_SUBMITTING", submitting: false });
        return;
      }

      const map = new Map<string, QueueItem>();
      filesToUpload.forEach((_, i) => {
        map.set(`${i}`, {
          id: `${i}`,
          status: "pending",
          progress: 0,
        });
      });

      const controller = new AbortController();
      uploadAbortRef.current = controller;
      dispatch({ type: "BEGIN_FILES_UPLOAD", items: snapshotQueueItems(map) });

      const tasks = datasetFileTasks(dsId, filesToUpload, current, actorId);
      await runUploadQueue(tasks, map, {
        concurrency: 3,
        signal: controller.signal,
        onUpdate: () => {
          if (!current()) return;
          dispatch({ type: "SYNC_FILES_PROGRESS", items: snapshotQueueItems(map) });
        },
      });

      if (uploadAbortRef.current === controller) {
        uploadAbortRef.current = null;
      }
      if (!current()) return;
      const aborted = controller.signal.aborted;
      dispatch({
        type: "FINISH_FILES_UPLOAD",
        items: snapshotQueueItems(map),
        aborted,
      });
      if (aborted) return;
      const succeeded = Array.from(map.values()).filter((it) => it.status === "done").length;
      onUploaded?.(dsId, succeeded);
      pushToast({
        msg: `上传完成：成功 ${succeeded} / ${filesToUpload.length}`,
        kind:
          succeeded === filesToUpload.length ? "success" : succeeded === 0 ? "error" : "warning",
      });
    } finally {
      submitLockRef.current = false;
    }
  };

  const startZipUpload = async (fileToUpload: File) => {
    if (submitLockRef.current) return;
    submitLockRef.current = true;
    const current = capture();
    if (state.step !== 3) dispatch({ type: "SET_SUBMITTING", submitting: true });

    try {
      const dsId = await ensureDataset(current);
      if (!dsId || !current()) {
        if (current()) dispatch({ type: "SET_SUBMITTING", submitting: false });
        return;
      }

      const controller = new AbortController();
      uploadAbortRef.current = controller;
      dispatch({ type: "BEGIN_ZIP_UPLOAD" });

      let attempt = zipUploadAttemptRef.current;
      if (!attempt || attempt.datasetId !== dsId || attempt.file !== fileToUpload) {
        attempt = { datasetId: dsId, file: fileToUpload, key: crypto.randomUUID() };
        zipUploadAttemptRef.current = attempt;
      }

      try {
        const res = await datasetsApi.uploadZip(
          dsId,
          fileToUpload,
          { idempotencyKey: attempt.key },
          (pct) => {
            if (current() && !controller.signal.aborted) {
              dispatch({ type: "ZIP_PROGRESS", progress: pct });
            }
          },
          controller.signal,
        );
        zipUploadAttemptRef.current = null;
        if (!current()) return;
        dispatch({ type: "ZIP_SUCCEEDED", result: res });
        onUploaded?.(dsId, res.added);
        pushToast({
          msg: `ZIP 解包完成：新增 ${res.added} 个文件`,
          sub: res.errors.length ? `${res.errors.length} 个失败` : undefined,
          kind:
            res.errors.length === 0 && res.added > 0
              ? "success"
              : res.added === 0
                ? "error"
                : "warning",
        });
      } catch (err) {
        if (!current()) return;
        const aborted = controller.signal.aborted;
        const msg = err instanceof Error ? err.message : String(err);
        dispatch({ type: "ZIP_FAILED", error: msg, aborted });
        if (!aborted) {
          pushToast({ msg: "ZIP 上传失败", sub: msg, kind: "error" });
        }
      } finally {
        if (uploadAbortRef.current === controller) {
          uploadAbortRef.current = null;
        }
      }
    } finally {
      submitLockRef.current = false;
    }
  };

  const startMountSource = async (draft: DatasetSourceFormDraft) => {
    if (submitLockRef.current || !draft.locationId || !draft.nodeId) return;
    submitLockRef.current = true;
    const current = capture();
    dispatch({ type: "BEGIN_MOUNT_SOURCE" });

    try {
      const trimmedNode = draft.nodeId.trim();
      let sourceId =
        mountedSourceIdRef.current ??
        (state.step === 3 && state.mode === "source" ? state.sourceId : null);

      if (!sourceId) {
        const probe = await datasetSourcesApi.probe(draft.locationId, trimmedNode);
        if (!current()) return;
        if (!probe.ok) {
          dispatch({
            type: "MOUNT_SOURCE_FAILED",
            error: `扫描节点不可用（${probe.code}），未创建数据集。请检查位置权限或切换节点后重试。`,
          });
          return;
        }

        dispatch({ type: "MOUNT_SOURCE_STAGE", stage: "creating_dataset" });
        const dsId = await ensureDataset(current);
        if (!dsId || !current()) {
          if (current()) {
            dispatch({ type: "MOUNT_SOURCE_FAILED", error: "创建数据集失败，请重试。" });
          }
          return;
        }

        dispatch({ type: "MOUNT_SOURCE_STAGE", stage: "creating_source" });
        const createPayload = {
          dataset_id: dsId,
          location_id: draft.locationId,
          name: draft.relativePath.split("/").filter(Boolean).pop()?.slice(0, 100) || "目录根",
          relative_path: draft.relativePath,
          node_id: trimmedNode,
          recursive: draft.recursive,
          ownership_mode: draft.ownershipMode,
          cache_policy: draft.cachePolicy,
          include_globs: draft.includeGlobs,
          exclude_globs: draft.excludeGlobs,
          ...(draft.binLayout ? { bin_layout: draft.binLayout } : {}),
        };
        const serializedCreate = JSON.stringify(createPayload);
        if (sourceCreateAttemptRef.current?.request !== serializedCreate) {
          sourceCreateAttemptRef.current = {
            request: serializedCreate,
            key:
              typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
                ? crypto.randomUUID()
                : `src-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`,
          };
        }
        const createdSource = await datasetSourcesApi.create(
          createPayload,
          sourceCreateAttemptRef.current.key,
        );
        if (!current()) return;
        sourceId = createdSource.id;
        mountedSourceIdRef.current = sourceId;
        sourceCreateAttemptRef.current = null;
        dispatch({ type: "MOUNT_SOURCE_CREATED", sourceId });
      }

      dispatch({ type: "MOUNT_SOURCE_STAGE", stage: "starting_scan" });
      const started = await datasetSourcesApi.start(sourceId);
      if (!current()) return;

      const autoPreflightScanId =
        started.created === true && started.initiator === "manual" ? started.id : null;
      dispatch({
        type: "MOUNT_SOURCE_READY",
        scanId: started.id,
        autoPreflightScanId,
      });
      void queryClient.invalidateQueries({ queryKey: ["datasets"] });
    } catch (err) {
      if (!current()) return;
      const msg = err instanceof Error ? err.message : String(err);
      dispatch({ type: "MOUNT_SOURCE_FAILED", error: msg });
      pushToast({ msg: "挂载存储源失败", sub: msg, kind: "error" });
    } finally {
      submitLockRef.current = false;
    }
  };

  const startBySource = (source: WizardSource) => {
    if (source.mode === "files") {
      if (source.files.length > 0) void startFilesUpload(source.files);
      return;
    }
    if (source.mode === "zip") {
      if (source.zipFile) void startZipUpload(source.zipFile);
      return;
    }
    if (isSourceReady(source, mountValidationError)) {
      void startMountSource(source.draft);
    }
  };

  const goNextOrSubmit = () => {
    if (state.step === 3) return;
    if (state.step === 1) {
      dispatch({ type: "GO_TO_STEP_2" });
    } else if (state.step === 2) {
      startBySource(state.source);
    }
  };

  const titleSuffix = datasetName ? ` · ${datasetName}` : "";
  const stepNums: Step[] = skipCreate ? [2, 3] : [1, 2, 3];

  return (
    <Modal
      open={open}
      onClose={() => {
        void handleRequestClose();
      }}
      title={skipCreate ? `追加数据${titleSuffix}` : "新建数据集"}
      width={isWideSourceView ? 860 : 640}
    >
      <Stepper current={state.step} steps={stepNums} />

      <WizardStepTransition
        stepKey={state.step}
        direction={stepMotion.direction}
        stepVersion={stepMotion.version}
        focusHeading={stepMotion.navigated}
        headingText={`第 ${Math.max(1, stepNums.indexOf(state.step) + 1)} 步：${STEP_LABELS[state.step]}`}
      >
        {state.step === 1 && !skipCreate && (
          <Step1
            name={state.metadata.name}
            description={state.metadata.description}
            dataType={state.metadata.dataType}
            setName={(name) => dispatch({ type: "SET_NAME", name })}
            setDescription={(description) => dispatch({ type: "SET_DESCRIPTION", description })}
            setDataType={(dataType) => dispatch({ type: "SET_DATA_TYPE", dataType })}
            axisConvention={state.metadata.axisConvention}
            setAxisConvention={(axisConvention) =>
              dispatch({ type: "SET_AXIS_CONVENTION", axisConvention })
            }
            isTemporal={state.metadata.isTemporal}
            setIsTemporal={(isTemporal) => dispatch({ type: "SET_IS_TEMPORAL", isTemporal })}
            nameValid={nameValid}
          />
        )}

        {state.step === 2 && (
          <Step2
            source={state.source}
            dataType={state.metadata.dataType}
            mountSupported={mountSupported}
            canCreateLocation={canManage}
            setMode={(mode) => {
              if (mode !== "zip") zipUploadAttemptRef.current = null;
              dispatch({ type: "SET_MODE", mode });
            }}
            onAddFiles={(incoming) =>
              dispatch({ type: "ADD_FILES", incoming: Array.from(incoming) })
            }
            onSetZip={(file) => {
              zipUploadAttemptRef.current = null;
              dispatch({ type: "SET_ZIP_FILE", file });
            }}
            onSetSourceDraft={(draft) => dispatch({ type: "SET_SOURCE_DRAFT", draft })}
            onMountValidationChange={setMountValidationError}
            onRemove={(index) => dispatch({ type: "REMOVE_FILE", index })}
          />
        )}

        {state.step === 3 &&
          (state.mode === "files" ? (
            <Step3
              files={state.files}
              items={state.items}
              running={state.running}
              aborted={state.aborted}
              onClose={() => {
                void handleRequestClose();
              }}
              onView={viewDataset}
            />
          ) : state.mode === "zip" ? (
            <Step3Zip
              zipFile={state.zipFile}
              progress={state.progress}
              running={state.running}
              result={state.result}
              error={state.error}
              onRetry={() => {
                void startZipUpload(state.zipFile);
              }}
              onClose={() => {
                void handleRequestClose();
              }}
              onView={viewDataset}
            />
          ) : (
            <Step3MountSource
              datasetId={targetDatasetId ?? null}
              dataType={state.metadata.dataType}
              sourceId={state.sourceId}
              scanId={state.scanId}
              autoPreflightScanId={state.autoPreflightScanId}
              enablePeriodicSync={state.draft.enablePeriodicSyncAfterConfirm}
              stage={state.stage}
              error={state.error}
              onRetry={() => {
                void startMountSource(state.draft);
              }}
              onBack={() => dispatch({ type: "MOUNT_BACK_TO_STEP_2" })}
              onOpenSources={() => openSourcesPage(state.sourceId, state.scanId)}
              onClose={() => {
                void handleRequestClose();
              }}
              onView={viewDataset}
            />
          ))}
      </WizardStepTransition>

      {state.step !== 3 && (
        <Footer
          isSubmitStep={state.step === 2}
          showPrev={!skipCreate && !state.created && state.step === 2}
          mode={state.source.mode}
          canNext={state.step === 1 ? nameValid : isSourceReady(state.source, mountValidationError)}
          loading={state.submitting || createDataset.isPending}
          onCancel={() => {
            void handleRequestClose();
          }}
          onPrev={() => dispatch({ type: "GO_TO_STEP_1" })}
          onNext={goNextOrSubmit}
        />
      )}
    </Modal>
  );
}

function Stepper({ current, steps }: { current: Step; steps: Step[] }) {
  const motion = useAppMotion();
  return (
    <ol aria-label="新建数据集步骤" className={styles.stepper}>
      {steps.map((n, i) => {
        const active = n === current;
        const done = n < current;
        const last = i === steps.length - 1;
        return (
          <li
            key={n}
            aria-current={active ? "step" : undefined}
            className={cx(styles.stepItem, last && styles.stepItemLast)}
          >
            <div
              aria-hidden="true"
              className={cx(
                styles.stepDot,
                active && styles.stepDotActive,
                done && styles.stepDotDone,
              )}
            >
              {done ? (
                motion ? (
                  <motion.CheckIcon size={12} animate aria-hidden />
                ) : (
                  <Icon name="check" size={12} />
                )
              ) : (
                i + 1
              )}
            </div>
            <span
              className={cx(
                styles.stepLabel,
                active && styles.stepLabelActive,
                done && styles.stepLabelDone,
              )}
            >
              {STEP_LABELS[n]}
            </span>
            {!last && (
              <span aria-hidden="true" className={styles.stepLine}>
                <span className={cx(styles.stepLineFill, done && styles.stepLineFillDone)} />
              </span>
            )}
          </li>
        );
      })}
    </ol>
  );
}

function Step1({
  name,
  description,
  dataType,
  setName,
  setDescription,
  setDataType,
  axisConvention,
  setAxisConvention,
  isTemporal,
  setIsTemporal,
  nameValid,
}: {
  name: string;
  description: string;
  dataType: string;
  setName: (v: string) => void;
  setDescription: (v: string) => void;
  setDataType: (v: string) => void;
  axisConvention: LidarAxisConvention;
  setAxisConvention: (v: LidarAxisConvention) => void;
  isTemporal: boolean;
  setIsTemporal: (v: boolean) => void;
  nameValid: boolean;
}) {
  return (
    <div className={styles.stackLarge}>
      <div>
        <label className={styles.label}>数据集名称</label>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="如：商品检测训练集 v1"
          maxLength={60}
          className={cx(styles.input, !nameValid && styles.inputInvalid)}
        />
      </div>
      <div>
        <label className={styles.label}>描述（可选）</label>
        <textarea
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          rows={2}
          placeholder="简要说明数据来源、采集场景等"
          className={styles.textarea}
        />
      </div>
      <div>
        <span className={styles.label}>数据类型</span>
        <SegmentedControl
          aria-label="数据类型"
          value={dataType}
          onValueChange={(next) => {
            if (next) setDataType(next);
          }}
          className="flex-wrap"
        >
          {DATA_TYPES.map((t) => (
            <SegmentedControlItem key={t.key} value={t.key}>
              {t.label}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
      </div>
      {(dataType === "point_cloud" || dataType === "multimodal") && (
        <div>
          <label className={styles.label}>LiDAR 坐标系约定</label>
          <AxisConventionPicker value={axisConvention} onChange={setAxisConvention} />
        </div>
      )}
      {(dataType === "image" ||
        dataType === "video" ||
        dataType === "point_cloud" ||
        dataType === "multimodal") && (
        <div>
          <label className={styles.checkField}>
            <input
              type="checkbox"
              checked={isTemporal}
              onChange={(e) => setIsTemporal(e.target.checked)}
            />
            <span>声明为时序数据集（scene）</span>
          </label>
          <div className={styles.mutedSmall}>
            勾选后，上传 / 入库完成时若未识别出任何 scene 会失败并提示检查目录结构；用于 scene
            模式项目。点云与多模态按 <code>lidar/ camera/ calib/</code>{" "}
            布局自动组帧，图像时序目前仅支持本地文件或 ZIP 上传。
          </div>
        </div>
      )}
    </div>
  );
}

function Step2({
  source,
  dataType,
  mountSupported,
  canCreateLocation,
  setMode,
  onAddFiles,
  onSetZip,
  onSetSourceDraft,
  onMountValidationChange,
  onRemove,
}: {
  source: WizardSource;
  dataType: string;
  mountSupported: boolean;
  canCreateLocation: boolean;
  setMode: (m: UploadMode) => void;
  onAddFiles: (files: FileList | File[]) => void;
  onSetZip: (f: File | null) => void;
  onSetSourceDraft: (draft: DatasetSourceFormDraft) => void;
  onMountValidationChange: (err: string | null) => void;
  onRemove: (idx: number) => void;
}) {
  const [zipError, setZipError] = useState<string | null>(null);
  const files = source.mode === "files" ? source.files : [];
  const totalSize = files.reduce((sum, f) => sum + f.size, 0);

  const handleZipPick = (f: File | null) => {
    if (!f) return;
    if (!/\.zip$/i.test(f.name)) {
      setZipError("请选择 .zip 文件");
      return;
    }
    if (f.size > ZIP_MAX_BYTES) {
      setZipError(`ZIP 包不能超过 ${ZIP_MAX_BYTES / 1024 / 1024}MB`);
      return;
    }
    setZipError(null);
    onSetZip(f);
  };

  return (
    <div className={styles.stackMedium}>
      <Tabs
        value={source.mode}
        onValueChange={(next) => {
          if (next === "files" || next === "zip" || next === "source") {
            setMode(next);
          }
        }}
      >
        <TabsList className="max-w-full overflow-x-auto" aria-label="接入方式">
          <TabsTab value="files">多文件上传</TabsTab>
          <TabsTab value="zip">ZIP 包 (≤200MB)</TabsTab>
          <TabsTab value="source" disabled={!mountSupported}>
            挂载存储源
          </TabsTab>
        </TabsList>
      </Tabs>

      {!mountSupported && (
        <p className="text-xs text-muted-foreground">
          当前数据类型暂不支持持续挂载存储源（目录 / S3 / SFTP / Agent），请使用本地上传或 ZIP 包。
        </p>
      )}

      {source.mode === "files" && (
        <>
          <FileInput
            multiple
            value={[]}
            onValueChange={(picked) => {
              if (picked.length > 0) onAddFiles(picked);
            }}
          >
            <FileInputDropzone className={styles.dropZone}>
              <Icon name="upload" size={22} className={styles.uploadIcon} />
              <div className={styles.dropTitle}>
                拖拽文件到此处，或
                <FileInputTrigger className="ml-1 cursor-pointer border-0 bg-transparent p-0 font-medium text-foreground underline decoration-border-strong underline-offset-2">
                  点击选择
                </FileInputTrigger>
              </div>
              <div className={styles.dropHint}>
                支持图像 / 视频 / 点云 / 任意二进制；单文件 ≤ 5 GiB
              </div>
            </FileInputDropzone>
          </FileInput>

          {source.files.some((file) => file.size >= MULTIPART_THRESHOLD) && (
            <p className="text-xs text-muted-foreground">
              大文件按 8 MiB 分片上传。中断后，用同一账号和浏览器在此数据集重新选择原文件即可续传。
            </p>
          )}
          {source.files.length > 0 && (
            <ScrollArea className={styles.filePanel}>
              <div className={styles.filePanelHeader}>
                <span>已选 {source.files.length} 个文件</span>
                <span>{formatBytes(totalSize)}</span>
              </div>
              {source.files.map((f, i) => (
                <div key={`${f.name}-${i}`} className={styles.fileRow}>
                  <Icon name={iconForFile(f)} size={12} className={styles.mutedIcon} />
                  <span className={styles.fileName}>{f.name}</span>
                  <span className={styles.mutedSmall}>{formatBytes(f.size)}</span>
                  <button
                    type="button"
                    onClick={() => onRemove(i)}
                    aria-label="移除"
                    className={styles.iconButton}
                  >
                    <Icon name="x" size={12} />
                  </button>
                </div>
              ))}
            </ScrollArea>
          )}
        </>
      )}

      {source.mode === "zip" && (
        <>
          <FileInput
            accept=".zip,application/zip"
            value={[]}
            onValueChange={(picked) => {
              handleZipPick(picked[0] ?? null);
            }}
            onReject={(rejected) => {
              if (rejected.length > 0) setZipError("请选择 .zip 格式的压缩包");
            }}
          >
            <FileInputDropzone className={styles.dropZone}>
              <Icon name="upload" size={22} className={styles.uploadIcon} />
              <div className={styles.dropTitle}>
                拖入或
                <FileInputTrigger className="mx-1 cursor-pointer border-0 bg-transparent p-0 font-medium text-foreground underline decoration-border-strong underline-offset-2">
                  点击选择
                </FileInputTrigger>
                ZIP 包
              </div>
              <div className={styles.dropHint}>
                整包 ≤ 200MB；包内文件数 ≤ 5000；自动跳过 __MACOSX/ 与隐藏文件
              </div>
            </FileInputDropzone>
          </FileInput>

          {zipError && (
            <p role="alert" className="mt-2 text-xs font-medium text-status-danger">
              {zipError}
            </p>
          )}

          {source.zipFile && (
            <div className={styles.zipFileRow}>
              <Icon name="folder" size={14} className={styles.mutedIcon} />
              <span className={styles.fileName}>{source.zipFile.name}</span>
              <span className={styles.mutedMedium}>{formatBytes(source.zipFile.size)}</span>
              <button
                type="button"
                onClick={() => onSetZip(null)}
                aria-label="移除"
                className={styles.iconButton}
              >
                <Icon name="x" size={12} />
              </button>
            </div>
          )}
        </>
      )}

      {source.mode === "source" && mountSupported && (
        <DatasetSourceConfigForm
          dataType={toSourceDatasetType(dataType)}
          value={source.draft}
          onChange={onSetSourceDraft}
          onValidationChange={onMountValidationChange}
          showPeriodicIntent
          canCreateLocation={canCreateLocation}
        />
      )}
    </div>
  );
}

function Step3MountSource({
  datasetId,
  dataType,
  sourceId,
  scanId,
  autoPreflightScanId,
  enablePeriodicSync,
  stage,
  error,
  onRetry,
  onBack,
  onOpenSources,
  onClose,
  onView,
}: {
  datasetId: string | null;
  dataType: string;
  sourceId: string | null;
  scanId: string | null;
  autoPreflightScanId: string | null;
  enablePeriodicSync: boolean;
  stage: MountStage;
  error: string | null;
  onRetry: () => void;
  onBack: () => void;
  onOpenSources: () => void;
  onClose: () => void;
  onView: () => void;
}) {
  const isPending =
    stage === "probing" ||
    stage === "creating_dataset" ||
    stage === "creating_source" ||
    stage === "starting_scan";

  return (
    <div className={styles.stackMedium}>
      {isPending && (
        <div role="status" className={styles.connectionJobHint}>
          {MOUNT_STAGE_LABELS[stage]}
        </div>
      )}

      {stage === "error" && error && (
        <div role="alert" className={styles.zipError}>
          <CopyableError message={error} />
          {sourceId && (
            <p className="mt-1.5 text-xs text-muted-foreground">
              数据源已创建，点击「重试」将直接复用已有数据源并重新启动扫描，不会重复创建。
            </p>
          )}
        </div>
      )}

      {stage === "ready" && datasetId && sourceId && (
        <DirectoryReferencePanel
          embedded
          datasetId={datasetId}
          dataType={toSourceDatasetType(dataType)}
          initialSourceId={sourceId}
          initialScanId={scanId ?? undefined}
          initialAutoPreflightScanId={autoPreflightScanId ?? undefined}
          initialEnablePeriodicSync={enablePeriodicSync}
        />
      )}

      <div className={styles.actions}>
        {stage === "error" && !sourceId && <Button onClick={onBack}>返回修改配置</Button>}
        {stage === "error" && (
          <Button variant="primary" onClick={onRetry}>
            重试
          </Button>
        )}
        {datasetId && sourceId && <Button onClick={onOpenSources}>打开来源与同步页</Button>}
        <Button onClick={onClose}>关闭</Button>
        {datasetId && (
          <Button variant="primary" onClick={onView} disabled={isPending}>
            查看数据集
          </Button>
        )}
      </div>
    </div>
  );
}

function Step3({
  files,
  items,
  running,
  aborted,
  onClose,
  onView,
}: {
  files: File[];
  items: Record<string, QueueItem>;
  running: boolean;
  aborted: boolean;
  onClose: () => void;
  onView: () => void;
}) {
  const arr = files.map((f, i) => ({ file: f, item: items[`${i}`] }));
  const done = arr.filter((x) => x.item?.status === "done").length;
  const failed = arr.filter(
    (x) => x.item?.status === "error" || x.item?.status === "cancelled",
  ).length;
  const overall =
    arr.length === 0
      ? 0
      : Math.round(arr.reduce((s, x) => s + (x.item?.progress ?? 0), 0) / arr.length);

  return (
    <div className={styles.stackMedium}>
      <div className={styles.summaryPanel}>
        <span>
          传输进度 <strong>{overall}%</strong> · 成功 {done} / 失败 {failed} / 共 {arr.length}
        </span>
        <span className={running ? styles.runningText : styles.mutedMedium}>
          {running ? "上传中…" : aborted ? "已中止" : "已完成"}
        </span>
      </div>

      <ScrollArea className={styles.progressPanel}>
        {arr.map(({ file, item }, i) => {
          const isFailed = item?.status === "error" || item?.status === "cancelled";
          return (
            <div key={i} className={styles.progressItem}>
              <div className={styles.progressFileHeader}>
                <Icon
                  name={
                    item?.status === "done" ? "check" : isFailed ? "warning" : iconForFile(file)
                  }
                  size={12}
                  className={
                    item?.status === "done"
                      ? styles.successIcon
                      : isFailed
                        ? styles.dangerIcon
                        : styles.mutedIcon
                  }
                />
                <span className={styles.fileName}>{file.name}</span>
                <span className={styles.mutedSmall}>
                  {item?.status === "cancelled"
                    ? "已取消"
                    : item?.status === "error"
                      ? "失败"
                      : item?.status === "running" && item.progress === 100
                        ? "等待入库"
                        : `${Math.round(item?.progress ?? 0)}%`}
                </span>
              </div>
              <div className={styles.progressTrack}>
                <ProgressFill
                  progress={item?.progress ?? 0}
                  color={isFailed ? "var(--sc-destructive)" : "var(--sc-positive)"}
                />
              </div>
              {item?.error && (
                <div className={styles.errorMessage}>
                  <CopyableError message={item.error} />
                </div>
              )}
            </div>
          );
        })}
      </ScrollArea>

      <div className={styles.actions}>
        <Button onClick={onClose}>关闭</Button>
        <Button variant="primary" onClick={onView} disabled={running}>
          查看数据集
        </Button>
      </div>
    </div>
  );
}

function Footer({
  isSubmitStep,
  showPrev,
  mode,
  canNext,
  loading,
  onCancel,
  onPrev,
  onNext,
}: {
  isSubmitStep: boolean;
  showPrev: boolean;
  mode: UploadMode;
  canNext: boolean;
  loading: boolean;
  onCancel: () => void;
  onPrev: () => void;
  onNext: () => void;
}) {
  const submitLabel =
    mode === "zip" ? "上传 ZIP" : mode === "source" ? "保存并开始扫描" : "开始上传";
  return (
    <div className={styles.footer}>
      <div>
        <WizardActionTransition present={showPrev} actionKey="import-dataset-prev">
          <Button onClick={onPrev} disabled={loading}>
            <Icon name="chevLeft" size={12} /> 上一步
          </Button>
        </WizardActionTransition>
      </div>
      <div className={styles.footerActions}>
        <Button onClick={onCancel}>取消</Button>
        <Button variant="primary" onClick={onNext} disabled={!canNext || loading}>
          {isSubmitStep ? (loading ? "处理中…" : submitLabel) : "下一步"}
          {!isSubmitStep && <Icon name="chevRight" size={12} />}
        </Button>
      </div>
    </div>
  );
}

function Step3Zip({
  zipFile,
  progress,
  running,
  result,
  error,
  onRetry,
  onClose,
  onView,
}: {
  zipFile: File;
  progress: number;
  running: boolean;
  result: ZipResult | null;
  error: string | null;
  onRetry: () => void;
  onClose: () => void;
  onView: () => void;
}) {
  return (
    <div className={styles.stackMedium}>
      <div className={styles.zipFileRow}>
        <Icon name="folder" size={14} className={styles.mutedIcon} />
        <span className={styles.fileName}>{zipFile.name}</span>
        <span className={styles.mutedMedium}>{formatBytes(zipFile.size)}</span>
      </div>

      <div>
        <div className={styles.zipProgressLabel}>
          <span>
            {running
              ? "上传中…（服务端解压通常在 0% 跳到 100% 后等待几秒）"
              : result
                ? "解包完成"
                : error
                  ? "失败"
                  : "等待"}
          </span>
          <span>{Math.round(progress)}%</span>
        </div>
        <div className={styles.zipProgressTrack}>
          <ProgressFill
            progress={progress}
            color={error ? "var(--sc-destructive)" : "var(--sc-positive)"}
          />
        </div>
      </div>

      {result && (
        <div className={styles.zipSummary}>
          <div>
            <strong>新增 {result.added}</strong> 个文件 ·{" "}
            <span className={styles.mutedMedium}>
              ZIP 内共 {result.total_in_zip} · 跳过 {result.skipped} · 失败 {result.errors.length}
            </span>
          </div>
          {result.errors.length > 0 && (
            <details className={styles.errorDetails}>
              <summary className={styles.errorSummary}>
                查看 {result.errors.length} 条失败明细
              </summary>
              <ScrollArea className={styles.errorList}>
                {result.errors.slice(0, 50).map((e, i) => (
                  <div key={i} className={styles.errorRow}>
                    <CopyableError message={`${e.name} — ${e.error}`} />
                  </div>
                ))}
                {result.errors.length > 50 && (
                  <div className={styles.omittedRow}>
                    …其余 {result.errors.length - 50} 条已省略
                  </div>
                )}
              </ScrollArea>
            </details>
          )}
        </div>
      )}

      {error && (
        <div className={styles.zipError}>
          <CopyableError message={error} />
        </div>
      )}

      <div className={styles.actions}>
        {error && (
          <Button onClick={onRetry} disabled={running}>
            重试上传
          </Button>
        )}
        <Button onClick={onClose}>关闭</Button>
        <Button variant="primary" onClick={onView} disabled={running}>
          查看数据集
        </Button>
      </div>
    </div>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function iconForFile(f: File) {
  if (f.type.startsWith("image/")) return "image" as const;
  if (f.type.startsWith("video/")) return "video" as const;
  return "layers" as const;
}
