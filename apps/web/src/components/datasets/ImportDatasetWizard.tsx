import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { FileInput, FileInputDropzone, FileInputTrigger } from "@ui-sdk/react/file-input";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Tabs, TabsTab } from "@ui-sdk/react/tabs";
import { TabsList } from "@/components/shadcn/ui/tabs";
import { CopyableError } from "@/components/ui/CopyableError";
import { useEffect, useReducer, useRef, useState, type CSSProperties } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useAuthStore } from "@/stores/authStore";
import { useSessionGuard, useSessionRevision } from "@/hooks/useSessionGuard";
import { safeDatasetsReturn } from "@/pages/Datasets/datasetsUrlState";
import {
  inspectImportTextDrafts,
  removeImportTextDraft,
  safeDatasetReturn,
  saveImportTextDraft,
  upgradeImportTextDraft,
  type ImportTextDraft,
  type StoredImportTextDraft,
} from "./storageNavigation";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { confirmDialog } from "@/components/ui/decisionDialog";
import { Icon } from "@/components/ui/Icon";
import { useAppMotion } from "@/components/motion/MotionRuntimeContext";
import { WizardActionTransition, WizardStepTransition } from "@/components/ui/WizardStepTransition";
import { useElementStyle } from "@/components/ui/useElementStyle";
import { useToastStore } from "@/components/ui/Toast";
import { useCreateDataset, useImportFromConnection } from "@/hooks/useDatasets";
import { useAsyncJob } from "@/hooks/useAsyncJob";
import { useStorageConnections } from "@/hooks/useStorageConnections";
import { usePermissions } from "@/hooks/usePermissions";
import { datasetsApi } from "@/api/datasets";
import { ApiError } from "@/api/client";
import { AxisConventionPicker } from "@/components/datasets/AxisConventionPicker";
import {
  putWithProgress,
  runUploadQueue,
  UPLOAD_ABORTED_MESSAGE,
  type QueueItem,
} from "@/utils/uploadQueue";
import type { AsyncJob } from "@/api/asyncJobs";
import type { LidarAxisConvention } from "@/pages/Workbench/stages/three-d/geometry/axisConvention";
import {
  createInitialWizardState,
  importDatasetWizardReducer,
  isSourceReady,
  snapshotQueueItems,
  type ConnectionSource,
  type Step,
  type UploadMode,
  type WizardSource,
  type ZipResult,
} from "./importDatasetWizardState";
import styles from "./ImportDatasetWizard.module.css";

const ZIP_MAX_BYTES = 200 * 1024 * 1024;

interface Props {
  open: boolean;
  onClose: () => void;
  datasetId?: string;
  datasetName?: string;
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
  1: "选择来源",
  2: "基本信息",
  3: "导入完成",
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

export function ImportDatasetWizard(props: Props) {
  const revision = useSessionRevision();
  const { role } = usePermissions();
  return (
    <ImportDatasetWizardOwner
      key={`${revision}/${role}/${props.datasetId ?? "new"}/${props.open}`}
      {...props}
    />
  );
}

function ImportDatasetWizardOwner({ open, onClose, datasetId, datasetName, onUploaded }: Props) {
  const location = useLocation();
  const session = useAuthStore((s) => s.sessionId);
  const capture = useSessionGuard();
  const currentOwner = capture();
  const navigate = useNavigate();
  const pushToast = useToastStore((s) => s.push);
  const actorId = useAuthStore((state) => state.user?.id ?? null);
  const createDataset = useCreateDataset();
  const importFromConnection = useImportFromConnection();

  const skipCreate = !!datasetId;
  const [state, dispatch] = useReducer(
    importDatasetWizardReducer,
    undefined,
    createInitialWizardState,
  );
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
  const [storedDrafts, setStoredDrafts] = useState<StoredImportTextDraft[]>([]);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [pendingDraft, setPendingDraft] = useState<StoredImportTextDraft | null>(null);

  const submitLockRef = useRef(false);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const createAttemptRef = useRef<{ request: string; key: string } | null>(null);
  const connectionImportAttemptRef = useRef<{ request: string; key: string } | null>(null);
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
      dispatch({ type: "RESET" });
      createAttemptRef.current = null;
      connectionImportAttemptRef.current = null;
      zipUploadAttemptRef.current = null;
      createDataset.reset();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const applyDraft = (draft: ImportTextDraft) => {
    dispatch({ type: "APPLY_DRAFT", draft });
  };

  useEffect(() => {
    if (!open) return;
    try {
      const records = inspectImportTextDrafts(session, datasetId);
      if (session && records.length === 1 && records[0].source === "current" && records[0].draft) {
        applyDraft(records[0].draft);
        setPendingDraft(records[0]);
      } else {
        setStoredDrafts(records);
      }
    } catch {
      setDraftError("无法读取或移除导入草稿。请保留此页面并检查浏览器存储设置。");
    }
  }, [open, session, datasetId]);

  useEffect(() => {
    if (!pendingDraft || !session) return;
    try {
      removeImportTextDraft(session, datasetId, pendingDraft);
      setStoredDrafts(inspectImportTextDrafts(session, datasetId));
      setDraftError(null);
      setPendingDraft(null);
    } catch {
      setDraftError("无法移除已恢复的草稿；原记录已保留，请重新检查。");
      setPendingDraft(null);
    }
  }, [pendingDraft, session, datasetId]);

  const resolveDraft = async (record: StoredImportTextDraft, recover: boolean) => {
    if (!session) return;
    if (!recover) {
      const confirmed = await confirmDialog({
        tone: "danger",
        title: "丢弃导入草稿",
        description: "确定丢弃这条导入草稿？此操作不可撤销。",
        confirmLabel: "丢弃",
      });
      if (!confirmed || !currentOwner() || !activeRef.current) return;
    }
    try {
      if (recover && record.draft) {
        const ready =
          record.source === "legacy" ? upgradeImportTextDraft(session, datasetId, record) : record;
        setStoredDrafts(inspectImportTextDrafts(session, datasetId));
        applyDraft(record.draft);
        setPendingDraft(ready);
        return;
      }
      removeImportTextDraft(session, datasetId, record);
      setStoredDrafts(inspectImportTextDrafts(session, datasetId));
      setDraftError(null);
    } catch {
      setDraftError("草稿已更改或浏览器存储不可用；原始内容未被有意覆盖，请重新检查。");
      try {
        setStoredDrafts(inspectImportTextDrafts(session, datasetId));
      } catch {
        // Keep the previously displayed records available for recovery.
      }
    }
  };

  const manageStorage = () => {
    const mode: UploadMode = state.step === 3 ? state.mode : state.source.mode;
    const conn: ConnectionSource =
      state.step !== 3 && state.source.mode === "connection"
        ? state.source
        : state.step === 3 && state.mode === "connection"
          ? state.source
          : {
              mode: "connection",
              connectionId: "",
              sourcePath: "",
              recursive: true,
              includeGlobs: "",
            };
    try {
      saveImportTextDraft(session, datasetId, {
        mode,
        name: state.metadata.name,
        nameTouched: state.metadata.nameTouched,
        description: state.metadata.description,
        dataType: state.metadata.dataType,
        axisConvention: state.metadata.axisConvention,
        isTemporal: state.metadata.isTemporal,
        connectionId: conn.connectionId,
        sourcePath: conn.sourcePath,
        recursive: conn.recursive,
        includeGlobs: conn.includeGlobs,
      });
    } catch {
      setDraftError("无法保存导入草稿，未跳转到存储配置。请检查浏览器存储或先处理已有草稿。");
      try {
        setStoredDrafts(inspectImportTextDrafts(session, datasetId));
      } catch {
        // Keep the form and its unsaved text in place.
      }
      return;
    }
    const fallback = datasetId ? `/datasets/${datasetId}` : "/datasets";
    const back = new URL(
      safeDatasetReturn(`${location.pathname}${location.search}`) ?? fallback,
      window.location.origin,
    );
    back.searchParams.set("import", "1");
    navigate(
      `/storage?${new URLSearchParams({ tab: "locations", returnTo: `${back.pathname}${back.search}` })}`,
    );
  };

  const trimmedName = state.metadata.name.trim();
  const nameValid = skipCreate || (trimmedName.length >= 2 && trimmedName.length <= 60);
  const targetDatasetId = datasetId || state.created?.id;
  const hasActiveUpload =
    state.step === 3 && (state.mode === "files" || state.mode === "zip") && state.running;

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

  const ensureDataset = async (current: () => boolean): Promise<string | null> => {
    if (targetDatasetId) return targetDatasetId;
    const payload = {
      name: trimmedName,
      description: state.metadata.description.trim() || undefined,
      data_type: state.metadata.dataType,
      axis_convention:
        state.metadata.dataType === "point_cloud" ? state.metadata.axisConvention : undefined,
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

      const tasks = filesToUpload.map((file, i) => {
        const initKey = crypto.randomUUID();
        const completeKey = crypto.randomUUID();
        return {
          id: `${i}`,
          worker: async (signal: AbortSignal, onProgress: (pct: number) => void) => {
            if (signal.aborted) throw new Error(UPLOAD_ABORTED_MESSAGE);
            if (!current()) throw new Error("导入会话已结束");
            const contentType = file.type || "application/octet-stream";
            const init = await datasetsApi.uploadInit(
              dsId,
              {
                file_name: file.name,
                content_type: contentType,
              },
              { idempotencyKey: initKey },
            );
            if (signal.aborted) throw new Error(UPLOAD_ABORTED_MESSAGE);
            await putWithProgress(
              init.upload_url,
              file,
              contentType,
              (pct) => {
                if (current() && !signal.aborted) onProgress(pct);
              },
              signal,
            );
            if (signal.aborted) throw new Error(UPLOAD_ABORTED_MESSAGE);
            if (!current()) throw new Error("导入会话已结束");
            await datasetsApi.uploadComplete(dsId, init.item_id, { idempotencyKey: completeKey });
            return init.item_id;
          },
        };
      });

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

  const startConnectionImport = async (connSource: ConnectionSource) => {
    if (submitLockRef.current || !connSource.connectionId) return;
    submitLockRef.current = true;
    const current = capture();
    if (state.step !== 3) dispatch({ type: "SET_SUBMITTING", submitting: true });

    try {
      const dsId = await ensureDataset(current);
      if (!dsId || !current()) {
        if (current()) dispatch({ type: "SET_SUBMITTING", submitting: false });
        return;
      }

      dispatch({ type: "BEGIN_CONNECTION_IMPORT" });

      const globs = connSource.includeGlobs
        .split(",")
        .map((pattern) => pattern.trim())
        .filter(Boolean);
      const importPayload = {
        connection_id: connSource.connectionId,
        source_path: connSource.sourcePath.trim(),
        recursive: connSource.recursive,
        include_globs: globs,
      };
      const fingerprint = JSON.stringify({ datasetId: dsId, payload: importPayload });
      let attempt = connectionImportAttemptRef.current;
      if (!attempt || attempt.request !== fingerprint) {
        attempt = {
          request: fingerprint,
          key: crypto.randomUUID(),
        };
        connectionImportAttemptRef.current = attempt;
      }

      try {
        const res = await importFromConnection.mutateAsync({
          datasetId: dsId,
          payload: importPayload,
          idempotencyKey: attempt.key,
        });
        if (!current()) return;
        dispatch({ type: "CONNECTION_JOB_CREATED", jobId: res.job_id });
        connectionImportAttemptRef.current = null;
      } catch (err) {
        if (!current()) return;
        const msg = err instanceof Error ? err.message : String(err);
        dispatch({
          type: "CONNECTION_SUBMIT_FAILED",
          error: msg,
          retryable: !(err instanceof ApiError) || err.status >= 500 || err.status === 409,
        });
        pushToast({ msg: "连接器导入提交失败", sub: msg, kind: "error" });
      }
    } finally {
      submitLockRef.current = false;
    }
  };

  const isSubmitStep = skipCreate ? state.step === 1 : state.step === 2;

  const startBySource = (source: WizardSource) => {
    if (source.mode === "files") {
      if (source.files.length > 0) void startFilesUpload(source.files);
      return;
    }
    if (source.mode === "zip") {
      if (source.zipFile) void startZipUpload(source.zipFile);
      return;
    }
    if (source.connectionId) {
      void startConnectionImport(source);
    }
  };

  const goNextOrSubmit = () => {
    if (state.step === 3) return;
    if (state.step === 1 && !skipCreate) {
      dispatch({ type: "GO_TO_STEP_2" });
    } else if (isSubmitStep) {
      startBySource(state.source);
    }
  };

  const titleSuffix = datasetName ? ` · ${datasetName}` : "";
  const stepNums: Step[] = skipCreate ? [1, 3] : [1, 2, 3];

  return (
    <Modal
      open={open}
      onClose={() => {
        void handleRequestClose();
      }}
      title={`导入数据集${titleSuffix}`}
      width={640}
    >
      <Stepper current={state.step} steps={stepNums} />
      {draftError && (
        <p role="alert" className="text-sm text-status-danger">
          {draftError}
        </p>
      )}
      {storedDrafts.length > 0 && (
        <section aria-label="导入草稿恢复" className="space-y-3">
          <p className="text-sm">
            发现此会话和数据集的导入草稿。恢复会替换当前表单；请逐条恢复或丢弃后再管理存储。
            关闭浏览器标签页后无法保证恢复。
          </p>
          {storedDrafts.length > 1 && (
            <p className="text-xs text-muted-foreground">
              为避免覆盖，需先处理当前草稿，再恢复旧版草稿。
            </p>
          )}
          {storedDrafts.map((record) => (
            <div key={record.source} className="space-y-2">
              <p className="text-sm">{record.source === "legacy" ? "旧版草稿" : "当前草稿"}</p>
              {!record.draft && (
                <>
                  <p className="text-xs text-muted-foreground">
                    草稿损坏或来自不支持的版本，可复制原文后手动恢复。
                  </p>
                  <textarea
                    aria-label={`${record.source === "legacy" ? "旧版" : "当前"}草稿原文`}
                    className="w-full"
                    readOnly
                    value={record.raw}
                  />
                </>
              )}
              {record.draft && (
                <Button
                  size="sm"
                  disabled={record.source === "legacy" && storedDrafts.length > 1}
                  onClick={() => resolveDraft(record, true)}
                >
                  恢复{record.source === "legacy" ? "旧版" : "当前"}草稿
                </Button>
              )}
              <Button size="sm" onClick={() => resolveDraft(record, false)}>
                丢弃{record.source === "legacy" ? "旧版" : "当前"}草稿
              </Button>
            </div>
          ))}
        </section>
      )}

      <WizardStepTransition
        stepKey={state.step}
        direction={stepMotion.direction}
        stepVersion={stepMotion.version}
        focusHeading={stepMotion.navigated}
        headingText={`第 ${Math.max(1, stepNums.indexOf(state.step) + 1)} 步：${STEP_LABELS[state.step]}`}
      >
        {state.step === 2 && !skipCreate && (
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

        {state.step === 1 && (
          <Step2
            source={state.source}
            setMode={(mode) => {
              if (mode !== "zip") zipUploadAttemptRef.current = null;
              dispatch({ type: "SET_MODE", mode });
            }}
            onManageStorage={manageStorage}
            onAddFiles={(incoming) =>
              dispatch({ type: "ADD_FILES", incoming: Array.from(incoming) })
            }
            onSetZip={(file) => {
              zipUploadAttemptRef.current = null;
              dispatch({ type: "SET_ZIP_FILE", file });
            }}
            onSetConnectionId={(connectionId) =>
              dispatch({ type: "SET_CONNECTION_ID", connectionId })
            }
            onSetSourcePath={(sourcePath) =>
              dispatch({ type: "SET_SOURCE_PATH", sourcePath, autoFillName: !skipCreate })
            }
            onSetRecursive={(recursive) => dispatch({ type: "SET_RECURSIVE", recursive })}
            onSetIncludeGlobs={(includeGlobs) =>
              dispatch({ type: "SET_INCLUDE_GLOBS", includeGlobs })
            }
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
            <Step3Connection
              jobId={state.jobId}
              submitError={state.submitError}
              retryable={state.retryable}
              running={state.running}
              onRetry={() => {
                void startConnectionImport(state.source);
              }}
              onSettled={(job) => {
                if (!currentOwner()) return;
                dispatch({ type: "CONNECTION_SETTLED" });
                const added = connectionImportAdded(job);
                if (targetDatasetId) onUploaded?.(targetDatasetId, added);
              }}
              onClose={() => {
                void handleRequestClose();
              }}
              onView={viewDataset}
            />
          ))}
      </WizardStepTransition>

      {state.step !== 3 && (
        <Footer
          isSubmitStep={isSubmitStep}
          showPrev={!skipCreate && state.step === 2}
          mode={state.source.mode}
          canNext={state.step === 1 ? isSourceReady(state.source) : nameValid}
          loading={state.submitting || createDataset.isPending || importFromConnection.isPending}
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
    <ol aria-label="导入数据集步骤" className={styles.stepper}>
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
      {dataType === "point_cloud" && (
        <div>
          <label className={styles.label}>LiDAR 坐标系约定</label>
          <AxisConventionPicker value={axisConvention} onChange={setAxisConvention} />
        </div>
      )}
      {(dataType === "image" || dataType === "video" || dataType === "point_cloud") && (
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
            模式项目。ZIP 上传会自动识别 scene——点云按 <code>lidar/ camera/ calib/</code> 布局，图片
            / 视频按帧序列或多场景子目录。
          </div>
        </div>
      )}
    </div>
  );
}

function Step2({
  source,
  setMode,
  onAddFiles,
  onSetZip,
  onSetConnectionId,
  onSetSourcePath,
  onSetRecursive,
  onSetIncludeGlobs,
  onRemove,
  onManageStorage,
}: {
  source: WizardSource;
  setMode: (m: UploadMode) => void;
  onAddFiles: (files: FileList | File[]) => void;
  onSetZip: (f: File | null) => void;
  onSetConnectionId: (id: string) => void;
  onSetSourcePath: (path: string) => void;
  onSetRecursive: (value: boolean) => void;
  onSetIncludeGlobs: (value: string) => void;
  onRemove: (idx: number) => void;
  onManageStorage: () => void;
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
          if (next === "files" || next === "zip" || next === "connection") setMode(next);
        }}
      >
        <TabsList className="flex-wrap" aria-label="上传方式">
          {(
            [
              { key: "files", label: "多文件" },
              { key: "zip", label: "ZIP 包 (≤200MB)" },
              { key: "connection", label: "连接器导入" },
            ] as const
          ).map((opt) => (
            <TabsTab key={opt.key} value={opt.key}>
              {opt.label}
            </TabsTab>
          ))}
        </TabsList>
      </Tabs>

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
              <div className={styles.dropHint}>支持图像 / 视频 / 任意二进制；单文件 ≤ 5GB</div>
            </FileInputDropzone>
          </FileInput>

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

      {source.mode === "connection" && (
        <ConnectionImportSource
          onManageStorage={onManageStorage}
          connectionId={source.connectionId}
          sourcePath={source.sourcePath}
          recursive={source.recursive}
          includeGlobs={source.includeGlobs}
          onSetConnectionId={onSetConnectionId}
          onSetSourcePath={onSetSourcePath}
          onSetRecursive={onSetRecursive}
          onSetIncludeGlobs={onSetIncludeGlobs}
        />
      )}
    </div>
  );
}

function ConnectionImportSource({
  onManageStorage,
  connectionId,
  sourcePath,
  recursive,
  includeGlobs,
  onSetConnectionId,
  onSetSourcePath,
  onSetRecursive,
  onSetIncludeGlobs,
}: {
  onManageStorage: () => void;
  connectionId: string;
  sourcePath: string;
  recursive: boolean;
  includeGlobs: string;
  onSetConnectionId: (id: string) => void;
  onSetSourcePath: (path: string) => void;
  onSetRecursive: (value: boolean) => void;
  onSetIncludeGlobs: (value: string) => void;
}) {
  const { role } = usePermissions();
  const isSuper = role === "super_admin";
  const canManage = isSuper || role === "project_admin";
  const { data: connections = [], isLoading } = useStorageConnections();
  return (
    <div className={styles.connectionSource}>
      <div className={styles.connectionGrid}>
        <label className={styles.field}>
          <span>连接器</span>
          <select
            value={connectionId}
            onChange={(event) => onSetConnectionId(event.target.value)}
            className={styles.input}
            disabled={isLoading || connections.length === 0}
          >
            <option value="" disabled hidden>
              {isLoading ? "加载中..." : connections.length ? "选择连接器" : "暂无连接器"}
            </option>
            {connectionId && !connections.some((connection) => connection.id === connectionId) && (
              <option value={connectionId} disabled hidden>
                已选连接器（正在核对可用状态）
              </option>
            )}
            {connections.map((conn) => (
              <option key={conn.id} value={conn.id}>
                {conn.name} · {conn.kind.toUpperCase()} ·{" "}
                {conn.scope === "global" ? "全局" : "个人"}
              </option>
            ))}
          </select>
        </label>
        <label className={styles.field}>
          <span>Source path</span>
          <input
            value={sourcePath}
            onChange={(event) => onSetSourcePath(event.target.value)}
            className={styles.input}
            placeholder="batch-a/"
          />
        </label>
        <label className={styles.fieldWide}>
          <span>Include globs</span>
          <input
            value={includeGlobs}
            onChange={(event) => onSetIncludeGlobs(event.target.value)}
            className={styles.input}
            placeholder="*.jpg, *.png"
          />
        </label>
        <label className={styles.checkField}>
          <input
            type="checkbox"
            checked={recursive}
            onChange={(event) => onSetRecursive(event.target.checked)}
          />
          <span>递归扫描</span>
        </label>
      </div>

      <div className={styles.inlineCreateHeader}>
        {canManage ? (
          <Button size="sm" onClick={onManageStorage}>
            管理存储位置
          </Button>
        ) : (
          <p className="text-xs text-muted-foreground">
            请选择已授权位置；如需新增，请联系存储管理员。
          </p>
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
          总进度 <strong>{overall}%</strong> · 成功 {done} / 失败 {failed} / 共 {arr.length}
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
  const submitLabel = mode === "zip" ? "上传 ZIP" : mode === "connection" ? "开始导入" : "开始上传";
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

function Step3Connection({
  jobId,
  submitError,
  retryable,
  running,
  onRetry,
  onSettled,
  onClose,
  onView,
}: {
  jobId: string | null;
  submitError: string | null;
  retryable: boolean;
  running: boolean;
  onRetry: () => void;
  onSettled: (job: AsyncJob) => void;
  onClose: () => void;
  onView: () => void;
}) {
  const pushToast = useToastStore((s) => s.push);
  const { data: job, isLoading, isError, error, refetch } = useAsyncJob(jobId, !!jobId);
  const settledRef = useRef<string | null>(null);
  const terminal =
    job?.status === "completed" || job?.status === "failed" || job?.status === "cancelled";

  useEffect(() => {
    if (!job || !terminal || settledRef.current === job.id) return;
    settledRef.current = job.id;
    onSettled(job);
    if (job.status === "completed") {
      const added = connectionImportAdded(job);
      pushToast({ msg: `连接器导入完成：新增 ${added} 个文件`, kind: "success" });
    } else {
      pushToast({
        msg: job.status === "cancelled" ? "连接器导入已取消" : "连接器导入失败",
        sub: job.error_message ?? undefined,
        kind: job.status === "cancelled" ? "warning" : "error",
      });
    }
  }, [job, onSettled, pushToast, terminal]);

  const pollError = isError
    ? error instanceof Error
      ? error.message
      : String(error ?? "任务状态查询失败")
    : null;
  const progress = job?.progress_pct ?? (jobId ? 0 : running ? 5 : 0);
  const result = job?.result ?? {};
  const added = readJobNumber(result.added ?? result.imported);
  const skipped = readJobNumber(result.skipped);
  const errors = readJobNumber(result.error_count);
  const total = readJobNumber(result.total);
  const busy = running && !terminal && !submitError && !pollError;

  return (
    <div className={styles.stackMedium}>
      <div className={styles.summaryPanel}>
        <span>
          任务进度 <strong>{Math.round(progress)}%</strong>
          {job && <> · {jobStatusLabel(job.status)}</>}
        </span>
        <span className={busy ? styles.runningText : styles.mutedMedium}>
          {submitError
            ? "提交失败"
            : pollError
              ? "状态查询失败"
              : busy
                ? "导入中…"
                : terminal
                  ? "已结束"
                  : "等待"}
        </span>
      </div>

      <div className={styles.zipProgressTrack}>
        <ProgressFill
          progress={progress}
          color={
            submitError || pollError || job?.status === "failed"
              ? "var(--sc-destructive)"
              : "var(--sc-positive)"
          }
        />
      </div>

      {!submitError && !pollError && !job && (
        <div className={styles.connectionJobHint}>
          {isLoading || jobId ? "正在读取导入任务..." : "正在提交导入任务..."}
        </div>
      )}

      {job && (
        <div className={styles.zipSummary}>
          <div>
            <strong>新增 {added}</strong> 个文件 ·{" "}
            <span className={styles.mutedMedium}>
              共 {total} · 跳过 {skipped} · 失败 {errors}
            </span>
          </div>
          {job.error_message && (
            <div className={styles.errorMessage}>
              <CopyableError message={job.error_message} />
            </div>
          )}
          {Array.isArray(result.errors) && result.errors.length > 0 && (
            <details className={styles.errorDetails}>
              <summary className={styles.errorSummary}>
                查看 {result.errors.length} 条失败明细
              </summary>
              <ScrollArea className={styles.errorList}>
                {result.errors.slice(0, 50).map((entry, index) => (
                  <div key={index} className={styles.errorRow}>
                    <CopyableError message={formatJobError(entry)} />
                  </div>
                ))}
              </ScrollArea>
            </details>
          )}
        </div>
      )}

      {submitError && (
        <div className={styles.zipError}>
          <CopyableError message={submitError} />
        </div>
      )}

      {pollError && (
        <div className={styles.zipError} role="alert">
          <CopyableError message={pollError} />
        </div>
      )}

      <div className={styles.actions}>
        {submitError && retryable && (
          <Button variant="primary" onClick={onRetry} disabled={running}>
            重试提交
          </Button>
        )}
        {pollError && (
          <Button
            variant="primary"
            onClick={() => {
              void refetch();
            }}
          >
            重试查询
          </Button>
        )}
        <Button onClick={onClose}>关闭</Button>
        <Button variant="primary" onClick={onView} disabled={busy}>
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

function readJobNumber(value: unknown): number {
  return typeof value === "number" ? value : 0;
}

function connectionImportAdded(job: AsyncJob): number {
  return readJobNumber(job.result?.added ?? job.result?.imported);
}

function jobStatusLabel(status: string): string {
  if (status === "pending") return "排队中";
  if (status === "running") return "运行中";
  if (status === "completed") return "完成";
  if (status === "failed") return "失败";
  if (status === "cancelled") return "已取消";
  return status;
}

function formatJobError(entry: unknown): string {
  if (!entry || typeof entry !== "object") return String(entry);
  const data = entry as Record<string, unknown>;
  const path = typeof data.path === "string" ? data.path : data.name;
  const error = typeof data.error === "string" ? data.error : data.message;
  return [path, error].filter(Boolean).join(" - ");
}
