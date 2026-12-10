import { useEffect, useId, useMemo, useState } from "react";
import { Plus, Unlink } from "lucide-react";
import { datasetsApi } from "@/api/datasets";
import type { ProjectResponse } from "@/api/projects";
import { LinkJobProgress } from "@/components/datasets/LinkJobProgress";
import { Button } from "@/components/shadcn/ui/button";
import { Input } from "@/components/shadcn/ui/input";
import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { Modal } from "@/components/ui/Modal";
import { SearchInput } from "@/components/ui/SearchInput";
import { useToastStore } from "@/components/ui/Toast";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import { listStyles } from "@/components/ui/listStyles";
import {
  useInfiniteDatasets,
  useLinkProject,
  useProjectDatasets,
  useUnlinkProject,
} from "@/hooks/useDatasets";
import { cn } from "@/lib/utils";
import {
  FORM_HINT_CLASS,
  FORM_LABEL_CLASS,
  PanelQueryState,
  SelectableOptionList,
  formatDateTimeZh,
} from "./settingsPrimitives";

export function DatasetsSection({ project }: { project: ProjectResponse }) {
  const pushToast = useToastStore((s) => s.push);
  const { data: linked = [], isLoading, isError, error, refetch } = useProjectDatasets(project.id);

  const [linkOpen, setLinkOpen] = useState(false);
  const [unlinkTarget, setUnlinkTarget] = useState<{
    dataset_id: string;
    name: string;
  } | null>(null);

  const linkedIds = useMemo(() => new Set(linked.map((d) => d.id)), [linked]);

  return (
    <>
      <div className={listStyles.pane}>
        <div className="mb-3 flex shrink-0 flex-wrap items-center justify-between gap-3">
          <p className="text-xs text-muted-foreground tabular-nums">
            已关联 {linked.length} 个数据集
          </p>
          <Button type="button" size="sm" onClick={() => setLinkOpen(true)}>
            <Plus aria-hidden="true" />
            关联数据集
          </Button>
        </div>

        {isLoading && <PanelQueryState state="loading" loadingText="正在加载关联数据集…" />}

        {!isLoading && isError && (
          <PanelQueryState
            state="error"
            errorTitle="关联数据集加载失败"
            errorDetail={(error as Error)?.message ?? "请求关联数据集列表失败，请重试。"}
            onRetry={() => void refetch()}
          />
        )}

        {!isLoading && !isError && linked.length === 0 && (
          <PanelQueryState
            state="empty"
            emptyTitle="尚未关联数据集"
            emptyDescription="关联数据集后，条目将作为未归类任务进入项目，可在批次管理中分包。"
            emptyAction={
              <Button type="button" size="sm" onClick={() => setLinkOpen(true)}>
                <Plus aria-hidden="true" />
                关联数据集
              </Button>
            }
          />
        )}

        {!isLoading && !isError && linked.length > 0 && (
          <div className={cn(listStyles.surface, "flex min-h-0 flex-1 flex-col")}>
            <VirtualTableViewport
              items={linked}
              getItemKey={(d) => d.id}
              columnCount={6}
              estimateSize={56}
              tableAriaLabel="关联数据集"
              className={listStyles.viewport}
              tableClassName={cn(listStyles.table, "min-w-[780px]")}
              header={
                <tr>
                  <th className="ps-4">数据集</th>
                  <th>类型</th>
                  <th className="text-end">原数据集条目</th>
                  <th className="text-end">本项目任务</th>
                  <th>关联时间</th>
                  <th className="pe-4 text-end">操作</th>
                </tr>
              }
              renderRow={(d) => (
                <tr key={d.id}>
                  <td className="ps-4">
                    <div className="max-w-[260px] font-medium text-foreground wrap-anywhere">
                      {d.name}
                    </div>
                    <div className="font-mono text-xs text-muted-foreground">{d.display_id}</div>
                  </td>
                  <td className="whitespace-nowrap text-muted-foreground">{d.data_type}</td>
                  <td className={listStyles.numericCell}>{d.items_count}</td>
                  <td className={listStyles.numericCell}>{d.tasks_in_project}</td>
                  <td className="whitespace-nowrap text-xs text-muted-foreground tabular-nums">
                    {formatDateTimeZh(d.linked_at)}
                  </td>
                  <td className="pe-4 text-end whitespace-nowrap">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setUnlinkTarget({ dataset_id: d.id, name: d.name })}
                      className="text-muted-foreground hover:bg-status-danger-soft hover:text-status-danger"
                    >
                      <Unlink aria-hidden="true" />
                      取消关联
                    </Button>
                  </td>
                </tr>
              )}
            />
          </div>
        )}
      </div>

      {linkOpen && (
        <LinkDatasetModal
          projectId={project.id}
          linkedIds={linkedIds}
          onClose={() => setLinkOpen(false)}
          onLinked={(name) => pushToast({ msg: `已关联数据集：${name}`, kind: "success" })}
        />
      )}

      {unlinkTarget && (
        <UnlinkConfirmModal
          key={`${project.id}:${unlinkTarget.dataset_id}`}
          projectId={project.id}
          datasetId={unlinkTarget.dataset_id}
          datasetName={unlinkTarget.name}
          onClose={() => setUnlinkTarget(null)}
          onDone={() => setUnlinkTarget(null)}
        />
      )}
    </>
  );
}

function LinkDatasetModal({
  projectId,
  linkedIds,
  onClose,
  onLinked,
}: {
  projectId: string;
  linkedIds: ReadonlySet<string>;
  onClose: () => void;
  onLinked: (name: string) => void;
}) {
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [linkJobId, setLinkJobId] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState("");

  const query = useInfiniteDatasets({
    search: search.trim() || undefined,
    limit: 30,
  });

  const allLoaded = useMemo(() => {
    const seen = new Set<string>();
    const out: {
      id: string;
      name: string;
      display_id: string;
      data_type: string;
      items_count?: number;
    }[] = [];
    for (const page of query.data?.pages ?? []) {
      for (const item of page.items) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        out.push(item);
      }
    }
    return out;
  }, [query.data?.pages]);

  const candidates = useMemo(
    () => allLoaded.filter((d) => !linkedIds.has(d.id)),
    [allLoaded, linkedIds],
  );
  const totalCount = query.data?.pages[0]?.total ?? null;

  const link = useLinkProject(selected ?? "");
  const busy = link.isPending || Boolean(linkJobId);

  const onSubmit = () => {
    if (!selected) {
      setSubmitError("请先选择一个要关联的数据集。");
      return;
    }
    const ds = candidates.find((c) => c.id === selected);
    setSubmitError("");
    link.mutate(projectId, {
      onSuccess: (res) => {
        onLinked(ds?.name ?? "数据集");
        if (res.async_job_id) {
          setLinkJobId(res.async_job_id);
        } else {
          onClose();
        }
      },
      onError: (e) => setSubmitError((e as Error).message),
    });
  };

  return (
    <Modal
      open
      onClose={busy ? () => {} : onClose}
      title="关联数据集"
      width={560}
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button type="button" size="sm" variant="outline" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button type="button" size="sm" onClick={onSubmit} disabled={busy}>
            {link.isPending ? "关联中…" : "确认关联"}
          </Button>
        </div>
      }
    >
      <div className="space-y-3">
        <p className="text-xs text-muted-foreground">
          选择一个尚未关联到本项目的数据集。关联后条目将作为「未归类任务」加入项目，可在批次管理中分包。
        </p>

        <SearchInput
          value={search}
          onChange={(next) => {
            setSearch(next);
            setSubmitError("");
          }}
          placeholder="搜索数据集名称或编号…"
          aria-label="搜索数据集"
        />

        {query.isLoading && <PanelQueryState state="loading" loadingText="正在加载数据集列表…" />}

        {!query.isLoading && query.isError && (
          <PanelQueryState
            state="error"
            errorTitle="数据集列表加载失败"
            errorDetail={(query.error as Error)?.message ?? "请检查网络后重试。"}
            onRetry={() => void query.refetch()}
          />
        )}

        {!query.isLoading && !query.isError && candidates.length === 0 && (
          <PanelQueryState
            state="empty"
            emptyTitle={search.trim() ? "没有匹配的可关联数据集" : "暂无可关联的数据集"}
            emptyDescription={
              search.trim()
                ? "请尝试更换关键词，或清空搜索条件。"
                : "所有可用数据集均已关联，或请先在「数据集」页面创建。"
            }
          />
        )}

        {!query.isLoading && !query.isError && candidates.length > 0 && (
          <>
            <ScrollArea className="max-h-72 overflow-y-auto overscroll-contain">
              <SelectableOptionList
                ariaLabel="可关联数据集列表"
                value={selected}
                disabled={busy}
                onChange={(next) => {
                  setSelected(next);
                  setSubmitError("");
                }}
                options={candidates.map((d) => ({
                  id: d.id,
                  title: d.name,
                  description: `${d.display_id} · ${d.data_type}`,
                  meta: d.items_count != null ? `${d.items_count} 条` : undefined,
                }))}
              />
            </ScrollArea>

            {query.hasNextPage && (
              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span className="tabular-nums">
                  已加载 {allLoaded.length}
                  {totalCount != null ? ` / ${totalCount}` : ""} 个数据集
                </span>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={query.isFetchingNextPage}
                  onClick={() => void query.fetchNextPage()}
                >
                  {query.isFetchingNextPage ? "加载中…" : "加载更多"}
                </Button>
              </div>
            )}
          </>
        )}

        {linkJobId && (
          <LinkJobProgress
            jobId={linkJobId}
            projectId={projectId}
            onDone={() => {
              setLinkJobId(null);
              onClose();
            }}
          />
        )}

        {submitError && (
          <p role="alert" className="text-xs text-status-danger">
            {submitError}
          </p>
        )}
      </div>
    </Modal>
  );
}

function UnlinkConfirmModal({
  projectId,
  datasetId,
  datasetName,
  onClose,
  onDone,
}: {
  projectId: string;
  datasetId: string;
  datasetName: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const [preview, setPreview] = useState<
    | { status: "pending" }
    | { status: "error" }
    | { status: "success"; tasks: number; annotations: number; batches: number }
  >({ status: "pending" });
  const confirmId = useId();
  const hintId = useId();
  const [confirmText, setConfirmText] = useState("");
  const [submitError, setSubmitError] = useState("");
  const dangerous = preview.status === "success" && preview.tasks > 0;
  const canSubmit =
    preview.status === "success" && (!dangerous || confirmText.trim() === datasetName);
  const unlink = useUnlinkProject();
  const [unlinkRequest] = useState(() => ({
    datasetId,
    projectId,
    idempotencyKey: crypto.randomUUID(),
  }));
  const pushToast = useToastStore((s) => s.push);

  useEffect(() => {
    let cancelled = false;
    datasetsApi
      .previewUnlink(datasetId, projectId)
      .then((r) => {
        if (!cancelled) {
          setPreview({
            status: "success",
            tasks: r.will_delete_tasks,
            annotations: r.will_delete_annotations,
            batches: r.will_delete_batches,
          });
        }
      })
      .catch(() => {
        if (!cancelled) setPreview({ status: "error" });
      });
    return () => {
      cancelled = true;
    };
  }, [datasetId, projectId]);

  const onConfirm = () => {
    if (!canSubmit) return;
    setSubmitError("");
    unlink.mutate(unlinkRequest, {
      onSuccess: (res) => {
        const parts: string[] = [];
        if (res?.deleted_tasks) parts.push(`${res.deleted_tasks} 个任务`);
        if (res?.deleted_annotations) parts.push(`${res.deleted_annotations} 个标注`);
        if (res?.deleted_batches) parts.push(`${res.deleted_batches} 个空批次`);
        pushToast({
          msg: "已取消关联",
          sub: parts.length ? `已清理 ${parts.join(" · ")}` : undefined,
          kind: "success",
        });
        onDone();
      },
      onError: (e) => setSubmitError((e as Error).message),
    });
  };

  return (
    <Modal
      open
      onClose={unlink.isPending ? () => {} : onClose}
      title="确认取消关联"
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={unlink.isPending}
            onClick={onClose}
          >
            取消
          </Button>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            onClick={onConfirm}
            disabled={!canSubmit || unlink.isPending}
          >
            {unlink.isPending ? "取消关联中…" : "确认取消关联"}
          </Button>
        </div>
      }
    >
      <div className="space-y-3 text-sm leading-relaxed">
        <p className="text-foreground wrap-anywhere">
          确认取消数据集 <strong>{datasetName}</strong> 与本项目的关联？
        </p>
        <div className="text-muted-foreground">
          {preview.status === "pending" ? (
            <span role="status">正在统计影响范围…</span>
          ) : preview.status === "error" ? (
            <span role="alert" className="text-status-danger">
              无法统计影响范围，暂不能取消关联。请关闭后重试。
            </span>
          ) : (
            <span className="tabular-nums">
              将删除本项目中由该数据集创建的 <strong>{preview.tasks}</strong> 个任务、
              <strong>{preview.annotations}</strong> 个标注，并清理{" "}
              <strong>{preview.batches}</strong> 个失去全部任务的空批次。此操作不可恢复。
              数据集本身和原始上传文件不会被删除。
            </span>
          )}
        </div>
        {dangerous && (
          <div>
            <label htmlFor={confirmId} className={FORM_LABEL_CLASS}>
              输入数据集名称以确认
            </label>
            <Input
              id={confirmId}
              type="text"
              value={confirmText}
              disabled={unlink.isPending}
              onChange={(e) => setConfirmText(e.target.value)}
              placeholder={datasetName}
              aria-describedby={hintId}
              autoFocus
            />
            <p id={hintId} className={cn(FORM_HINT_CLASS, "wrap-anywhere")}>
              请输入 <strong>{datasetName}</strong> 以确认取消关联。
            </p>
          </div>
        )}
        {submitError && (
          <p role="alert" className="text-xs text-status-danger">
            取消关联失败：{submitError}
          </p>
        )}
      </div>
    </Modal>
  );
}
