import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Link, Navigate, useLocation, useParams, useSearchParams } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Pencil, Upload } from "lucide-react";
import type { DatasetResponse } from "@/api/datasets";
import { DatasetLifecycleAction } from "@/components/datasets/DatasetLifecycleAction";
import { DirectoryReferencePanel } from "@/components/datasets/DirectoryReferencePanel";
import type { SourceDatasetType } from "@/components/datasets/datasetSourcePresets";
import { ImportDatasetWizard } from "@/components/datasets/ImportDatasetWizard";
import { Page, PageHeader } from "@/components/layout/Page";
import { buttonVariants } from "@/components/shadcn/ui/button";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyableError } from "@/components/ui/CopyableError";
import { InfoHint } from "@/components/ui/InfoHint";
import { Modal } from "@/components/ui/Modal";
import { useToastStore } from "@/components/ui/Toast";
import { listStyles } from "@/components/ui/listStyles";
import { useDataset, useDatasetWorkbench, useUpdateDataset } from "@/hooks/useDatasets";
import { usePermissions } from "@/hooks/usePermissions";
import { useSessionGuard, useSessionRevision } from "@/hooks/useSessionGuard";
import { useAuthStore } from "@/stores/authStore";
import { cn } from "@/lib/utils";
import { DatasetItemInspectorModal } from "./DatasetItemInspectorModal";
import { DatasetProjectStatistics } from "./DatasetProjectStatistics";
import { DatasetProjectsSection } from "./DatasetProjectsSection";
import { DatasetQualityPanel } from "./DatasetQualityPanel";
import { DatasetSamplesSection } from "./DatasetSamplesSection";
import { DatasetVersionsSection } from "./DatasetVersionsSection";
import { datasetTypeLabel, formatDateTimeZh } from "./datasetPresentation";
import {
  DATASET_SECTION_LABELS,
  datasetSectionPath,
  parseDatasetDetailUrl,
  resolveDatasetSection,
  safeDatasetsReturn,
  type DatasetTab,
} from "./datasetsUrlState";

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "操作失败，请重试";
}

function ErrorBanner({ error, retry }: { error: unknown; retry: () => void }) {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-2 border-s-2 border-status-danger bg-status-danger-soft px-3 py-2 text-xs text-status-danger"
    >
      <CopyableError message={errorMessage(error)} />
      <Button size="xs" onClick={retry}>
        重试
      </Button>
    </div>
  );
}

export function DatasetDetailPage() {
  const { datasetId = "", section: routeSection } = useParams<{
    datasetId: string;
    section?: string;
  }>();
  const [params] = useSearchParams();
  const revision = useSessionRevision();

  const resolved = resolveDatasetSection(routeSection, params);
  if (resolved.canonicalRedirect !== null) {
    const query = resolved.datasetQuery.toString();
    const target = resolved.canonicalRedirect
      ? `/datasets/${encodeURIComponent(datasetId)}/${resolved.canonicalRedirect}`
      : `/datasets/${encodeURIComponent(datasetId)}`;
    return <Navigate replace to={query ? `${target}?${query}` : target} />;
  }

  return (
    <DatasetDetailOwner
      key={`${revision}/${datasetId}`}
      datasetId={datasetId}
      section={resolved.section}
    />
  );
}

function DatasetDetailOwner({ datasetId, section }: { datasetId: string; section: DatasetTab }) {
  const result = useDataset(datasetId);
  const [params] = useSearchParams();
  const returnTo = safeDatasetsReturn(params.get("return"));
  const originLink = returnTo !== "/datasets" && (
    <Link to={returnTo} className={buttonVariants({ variant: "ghost", size: "sm" })}>
      <ArrowLeft aria-hidden="true" className="size-3.5 rtl:rotate-180" />
      {returnTo.startsWith("/storage") ? "查看来源存储位置" : "查看来源列表"}
    </Link>
  );

  if (result.data && !result.error)
    return <DatasetDetailContent ds={result.data} section={section} originLink={originLink} />;

  return (
    <Page>
      {result.isLoading && (
        <p role="status" className={listStyles.empty}>
          正在加载数据集详情…
        </p>
      )}
      {result.error && <ErrorBanner error={result.error} retry={() => void result.refetch()} />}
      {originLink && <div className="mt-3">{originLink}</div>}
    </Page>
  );
}

function DatasetDetailContent({
  ds,
  section,
  originLink,
}: {
  ds: DatasetResponse;
  section: DatasetTab;
  originLink: ReactNode;
}) {
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const state = parseDatasetDetailUrl(params, section);
  const capture = useSessionGuard();
  const currentOwner = capture();
  const { role } = usePermissions();
  const userId = useAuthStore((s) => s.user?.id);
  const revision = useSessionRevision();
  const canManageLifecycle =
    role === "super_admin" || (role === "project_admin" && ds.created_by === userId);
  const archived = !!ds.archived_at;
  const canManage = canManageLifecycle && !archived;
  const client = useQueryClient();
  const toast = useToastStore((s) => s.push);
  const workbench = useDatasetWorkbench(ds.id);
  const update = useUpdateDataset();

  const editFormId = useId();
  const editNameId = useId();
  const editNameErrId = useId();
  const editDescId = useId();
  const editNameRef = useRef<HTMLInputElement>(null);
  const [editOpen, setEditOpen] = useState(false);
  const [name, setName] = useState(ds.name);
  const [description, setDescription] = useState(ds.description);
  const [nameError, setNameError] = useState("");
  const [actionError, setActionError] = useState("");
  const selectedTrigger = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const previous = document.title;
    document.title = `${ds.name} · ${DATASET_SECTION_LABELS[section]} - YOAO`;
    return () => {
      document.title = previous;
    };
  }, [ds.name, section]);

  const patch = (changes: Record<string, string | undefined>, replace = false) => {
    if (!currentOwner()) return;
    setParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        Object.entries(changes).forEach(([key, value]) =>
          value ? next.set(key, value) : next.delete(key),
        );
        return next;
      },
      { replace },
    );
  };

  const refresh = () => {
    if (!currentOwner()) return;
    [
      "dataset",
      "datasets",
      "dataset-items",
      "dataset-item",
      "dataset-workbench",
      "dataset-project-statistics",
      "dataset-training-versions",
      "tasks",
      "projects",
      "project-stats",
    ].forEach((key) => void client.invalidateQueries({ queryKey: [key] }));
  };

  const success = (msg: string) => {
    if (currentOwner()) {
      setActionError("");
      refresh();
      toast({ msg, kind: "success" });
    }
  };

  const failure = (error: unknown) => {
    if (currentOwner()) setActionError(errorMessage(error));
  };

  const projects = workbench.error ? [] : (workbench.data?.projects ?? []);
  const importOpen = ["1", ds.id].includes(params.get("import") ?? "");
  const fillLayout = section === "data" || section === "versions" || section === "quality";

  const content = (
    <>
      <PageHeader
        title={ds.name}
        description={ds.description || undefined}
        meta={
          <>
            <Badge variant="outline">{DATASET_SECTION_LABELS[section]}</Badge>
            <Badge variant="default">{datasetTypeLabel(ds.data_type)}</Badge>
            {ds.has_scenes && <Badge variant="outline">含 Scene</Badge>}
            {ds.is_temporal && <Badge variant="outline">时序</Badge>}
            {archived && (
              <Badge variant="warning" dot>
                已归档
              </Badge>
            )}
            <span className="font-mono text-xs text-muted-foreground">{ds.display_id}</span>
            <span aria-hidden="true" className="text-xs text-muted-foreground">
              ·
            </span>
            <span className="text-xs tabular-nums text-muted-foreground">
              {ds.file_count.toLocaleString()} 个样本
            </span>
            <span aria-hidden="true" className="text-xs text-muted-foreground">
              ·
            </span>
            <time dateTime={ds.updated_at} className="text-xs tabular-nums text-muted-foreground">
              更新于 {formatDateTimeZh(ds.updated_at)}
            </time>
          </>
        }
        actions={
          <>
            {originLink}
            {canManage && (
              <>
                <Button
                  size="sm"
                  onClick={() => {
                    setName(ds.name);
                    setDescription(ds.description);
                    setNameError("");
                    setEditOpen(true);
                  }}
                >
                  <Pencil aria-hidden="true" className="size-3.5" />
                  编辑信息
                </Button>
                <Button
                  size="sm"
                  variant={section === "data" ? "primary" : "default"}
                  onClick={() => patch({ import: "1" })}
                >
                  <Upload aria-hidden="true" className="size-3.5" />
                  上传文件
                </Button>
              </>
            )}
            {canManageLifecycle && <DatasetLifecycleAction dataset={ds} onApplied={refresh} />}
          </>
        }
      />

      {archived && (
        <section
          aria-label="数据集归档状态"
          className="mb-3 shrink-0 border-s-2 border-status-caution bg-status-caution-soft px-3 py-2 text-xs"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-semibold text-status-caution">数据集已归档</span>
            <InfoHint
              kind="caution"
              label="查看归档保留与恢复说明"
              title="归档与恢复规则"
              items={[
                "样本、来源历史、已有项目任务、标注与冻结版本均保留，已有任务可继续按当前权限使用。",
                "恢复仅解除归档，不会恢复已撤销的人员权限、来源或同步委托，也不会自动重启旧后台任务。",
              ]}
            />
            <span className="text-muted-foreground">
              新接入、修改、项目关联与新训练冻结已停止，已有样本和任务保持只读保留。
            </span>
          </div>
        </section>
      )}

      {actionError && (
        <div
          role="alert"
          className="mb-3 flex shrink-0 flex-wrap items-center justify-between gap-2 border-s-2 border-status-danger bg-status-danger-soft px-3 py-2 text-xs text-status-danger"
        >
          <CopyableError message={actionError} />
          <Button size="xs" variant="ghost" onClick={() => setActionError("")}>
            关闭
          </Button>
        </div>
      )}

      {workbench.error && (
        <div className="mb-3 shrink-0">
          <ErrorBanner error={workbench.error} retry={() => void workbench.refetch()} />
        </div>
      )}

      <div className={cn(fillLayout ? listStyles.pane : "min-w-0", "border-t border-border pt-3")}>
        {section === "data" && (
          <DatasetSamplesSection
            ds={ds}
            workbench={workbench.data}
            workbenchError={Boolean(workbench.error)}
            filters={state.filters}
            savedViewId={state.savedViewId}
            restoreSavedView={state.restoreSavedView}
            view={state.view}
            canManage={canManage}
            archived={archived}
            onPatch={patch}
            onInspectItem={(itemId, trigger) => {
              selectedTrigger.current = trigger;
              patch({ item: itemId });
            }}
            onOpenImport={() => patch({ import: "1" })}
            onSuccess={success}
            onFailure={failure}
          />
        )}

        {section === "sources" && (
          <section aria-label="来源与同步" className="min-w-0">
            {canManageLifecycle &&
            ((ds.data_type === "image" && !ds.is_temporal) ||
              ds.data_type === "video" ||
              ds.data_type === "point_cloud" ||
              ds.data_type === "multimodal") ? (
              <DirectoryReferencePanel
                key={`${ds.id}/${revision}`}
                persistUrl
                datasetId={ds.id}
                dataType={ds.data_type as SourceDatasetType}
                archived={archived}
                initialSourceId={params.get("source") ?? undefined}
                initialScanId={params.get("scan") ?? undefined}
              />
            ) : (
              <div className="sc-empty-enter flex flex-col items-center px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
                <h2 className="text-sm font-medium text-foreground">
                  {!canManageLifecycle ? "无来源管理权限" : "当前数据类型不支持持续挂载"}
                </h2>
                <p className="mt-1 max-w-md text-xs leading-relaxed text-muted-foreground">
                  {!canManageLifecycle
                    ? "当前账号没有此数据集的来源管理权限；样本读取状态可在「数据样本」中查看，来源问题请联系管理员。"
                    : ds.data_type === "other"
                      ? "「其他」类型数据集仅支持本地上传，不提供持续存储源挂载。"
                      : "当前数据集配置（如时序图像）暂不支持持续数据源挂载；请通过本地上传接入。"}
                </p>
                <Link
                  to={datasetSectionPath(ds.id, "data")}
                  className={cn(buttonVariants({ variant: "outline", size: "sm" }), "mt-3")}
                >
                  查看数据样本
                </Link>
              </div>
            )}
          </section>
        )}

        {section === "quality" && <DatasetQualityPanel datasetId={ds.id} canManage={canManage} />}

        {section === "projects" && (
          <DatasetProjectsSection
            ds={ds}
            projects={projects}
            workbenchLoading={workbench.isLoading}
            workbenchError={Boolean(workbench.error)}
            canManage={canManage}
            archived={archived}
            onSuccess={success}
            onFailure={failure}
            onRefresh={refresh}
          />
        )}

        {section === "analytics" && (
          <DatasetProjectStatistics
            datasetId={ds.id}
            projects={projects}
            selectedProjectId={state.statsProjectId}
            onProjectChange={(id) => patch({ stats_project: id })}
          />
        )}

        {section === "versions" && (
          <DatasetVersionsSection ds={ds} projects={projects} archived={archived} />
        )}
      </div>

      {state.itemId && (
        <DatasetItemInspectorModal
          key={`${ds.id}/${state.itemId}`}
          datasetId={ds.id}
          itemId={state.itemId}
          onClose={() => patch({ item: undefined }, true)}
          returnFocusRef={selectedTrigger}
          detailReturn={`${location.pathname}${location.search}`}
          archived={archived}
        />
      )}

      <ImportDatasetWizard
        open={importOpen && canManage}
        onClose={() => patch({ import: undefined }, true)}
        datasetId={ds.id}
        datasetName={ds.name}
        datasetDataType={ds.data_type}
        datasetIsTemporal={Boolean(ds.is_temporal)}
        datasetAxisConvention={ds.axis_convention ?? undefined}
        onUploaded={refresh}
      />

      <Modal
        open={editOpen && canManage}
        onClose={() => {
          if (!update.isPending) setEditOpen(false);
        }}
        title="编辑数据集信息"
        footer={
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              size="sm"
              disabled={update.isPending}
              onClick={() => setEditOpen(false)}
            >
              取消
            </Button>
            <Button
              type="submit"
              form={editFormId}
              size="sm"
              variant="primary"
              disabled={update.isPending}
            >
              {update.isPending ? "正在保存…" : "保存修改"}
            </Button>
          </div>
        }
      >
        <form
          id={editFormId}
          noValidate
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            const trimmed = name.trim();
            if (trimmed.length < 2) {
              setNameError("请输入至少 2 个字符的数据集名称");
              editNameRef.current?.focus();
              return;
            }
            if (!currentOwner()) return;
            setNameError("");
            update.mutate(
              {
                id: ds.id,
                payload: { name: trimmed, description },
                idempotencyKey: crypto.randomUUID(),
              },
              {
                onSuccess: () => {
                  if (!currentOwner()) return;
                  setEditOpen(false);
                  success("数据集信息已更新");
                },
                onError: failure,
              },
            );
          }}
        >
          <div className="space-y-1.5">
            <label htmlFor={editNameId} className="block text-xs font-medium text-muted-foreground">
              数据集名称
            </label>
            <input
              ref={editNameRef}
              id={editNameId}
              className="h-(--sc-ctrl-h-md) w-full rounded-md border border-input bg-card px-(--sc-ctrl-px-md) py-0 text-sm leading-none text-foreground aria-invalid:border-status-danger"
              minLength={2}
              maxLength={60}
              value={name}
              aria-invalid={Boolean(nameError) || undefined}
              aria-describedby={nameError ? editNameErrId : undefined}
              onChange={(e) => {
                setName(e.target.value);
                if (nameError) setNameError("");
              }}
            />
            {nameError && (
              <p id={editNameErrId} role="alert" className="text-xs text-status-danger">
                {nameError}
              </p>
            )}
          </div>
          <div className="space-y-1.5">
            <label htmlFor={editDescId} className="block text-xs font-medium text-muted-foreground">
              说明
            </label>
            <textarea
              id={editDescId}
              rows={3}
              className="w-full rounded-md border border-input bg-card px-(--sc-ctrl-px-md) py-2 text-sm text-foreground"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>
          <p className="text-xs text-muted-foreground">修改名称或说明不会移动原图或修改源目录。</p>
        </form>
      </Modal>
    </>
  );

  return fillLayout ? <Page layout="fill">{content}</Page> : <Page>{content}</Page>;
}
