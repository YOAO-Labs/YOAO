import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { ListPagination } from "@/components/ui/ListPagination";
import { Page, PageHeader } from "@/components/layout/Page";
import { NAV } from "@/components/shell/navigation";
import { listStyles } from "@/components/ui/listStyles";
import { SearchInput } from "@/components/ui/SearchInput";
import { confirmDialog } from "@/components/ui/decisionDialog";
import { useToastStore } from "@/components/ui/Toast";
import { useAuthStore } from "@/stores/authStore";
import {
  useDeleteProjectTemplate,
  useDuplicateProjectTemplate,
  useProjectTemplates,
} from "@/hooks/useProjectTemplates";
import type { ProjectTemplateOut } from "@/api/projectTemplates";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { useListPagination } from "@/hooks/useListPagination";
import { useUrlFilterState } from "@/hooks/useUrlFilterState";

import { CreateFromProjectDialog } from "./CreateFromProjectDialog";
import { TemplateCard } from "./TemplateCard";
import { TemplateEditModal } from "./TemplateEditModal";
import styles from "./ProjectTemplatesPage.module.css";
import {
  EMPTY_PROJECT_TEMPLATES_URL_STATE,
  PROJECT_TEMPLATE_FILTER_KEYS,
  type ProjectTemplateScope,
  TEMPLATE_SCOPE_VALUES,
  projectTemplatesUrlCodec,
  templateScopeForApi,
} from "./projectTemplatesUrlState";

const CreateProjectWizard = lazy(() =>
  import("@/components/projects/CreateProjectWizard").then((m) => ({
    default: m.CreateProjectWizard,
  })),
);

const SCOPE_LABELS: Record<ProjectTemplateScope, string> = {
  private: "我的模板",
  organization: "组织模板",
  public: "公共模板",
  all: "全部",
};

export function ProjectTemplatesPage() {
  const pushToast = useToastStore((s) => s.push);
  const me = useAuthStore((s) => s.user);
  const [editTarget, setEditTarget] = useState<ProjectTemplateOut | undefined>();
  const [editOpen, setEditOpen] = useState(false);
  const [fromProjectOpen, setFromProjectOpen] = useState(false);
  const [applyTemplateId, setApplyTemplateId] = useState<string | null>(null);
  const urlState = useUrlFilterState({
    codec: projectTemplatesUrlCodec,
    defaults: EMPTY_PROJECT_TEMPLATES_URL_STATE,
    ownedKeys: PROJECT_TEMPLATE_FILTER_KEYS,
  });
  const currentUrl = urlState.state;
  const [search, setSearch] = useState(currentUrl.query);
  const [searchFlushKey, setSearchFlushKey] = useState(0);
  const localSearchWriteRef = useRef<string | null>(null);
  useEffect(() => {
    if (localSearchWriteRef.current === currentUrl.query) {
      localSearchWriteRef.current = null;
      return;
    }
    setSearch(currentUrl.query);
    setSearchFlushKey((value) => value + 1);
  }, [currentUrl.query]);
  const debouncedSearch = useDebouncedValue(search, 250, searchFlushKey);
  const searchForRequest =
    localSearchWriteRef.current === null && search.trim() !== currentUrl.query
      ? currentUrl.query
      : debouncedSearch;

  const scopeFilter = templateScopeForApi(currentUrl.scope);
  const list = useProjectTemplates(
    scopeFilter
      ? { scope: scopeFilter, search: searchForRequest.trim() || undefined }
      : { search: searchForRequest.trim() || undefined },
  );
  const remove = useDeleteProjectTemplate();
  const duplicate = useDuplicateProjectTemplate();

  const templates = useMemo(() => list.data ?? [], [list.data]);
  const pagination = useListPagination(templates, `${currentUrl.scope}\0${searchForRequest}`);

  const handleApply = (t: ProjectTemplateOut) => {
    setApplyTemplateId(t.id);
  };

  const handleDuplicate = (t: ProjectTemplateOut) => {
    duplicate.mutate(t.id, {
      onSuccess: () => pushToast({ msg: "已克隆模板", kind: "success" }),
      onError: (err) =>
        pushToast({
          msg: err instanceof Error ? err.message : "克隆失败",
          kind: "warning",
        }),
    });
  };

  const handleEdit = (t: ProjectTemplateOut) => {
    setEditTarget(t);
    setEditOpen(true);
  };

  const handleDelete = async (t: ProjectTemplateOut) => {
    if (
      !(await confirmDialog({
        tone: "danger",
        title: "删除模板",
        description: `将删除模板「${t.name}」, 删除不会影响历史已创建的项目.`,
        details: `已使用 ${t.usage_count} 次`,
        confirmLabel: "删除",
      }))
    ) {
      return;
    }
    remove.mutate(t.id, {
      onSuccess: () => pushToast({ msg: "已删除", kind: "success" }),
      onError: (err) =>
        pushToast({
          msg: err instanceof Error ? err.message : "删除失败",
          kind: "warning",
        }),
    });
  };

  const openNew = () => {
    setEditTarget(undefined);
    setEditOpen(true);
  };

  const updateSearch = (next: string) => {
    setSearch(next);
    localSearchWriteRef.current = next.trim();
    urlState.patch({ query: next });
  };

  const isSuperAdmin = me?.role === "super_admin";

  return (
    <Page layout="fill">
      <PageHeader
        title={NAV.projectTemplates.label}
        description="模板是独立配置，应用时复制到新项目；后续修改模板不影响已有项目。也可直接从已有项目复制配置。"
        actions={
          <>
            <Button onClick={openNew} data-testid="template-new-btn">
              <Icon name="plus" size={12} /> 新建模板
            </Button>
            <Button variant="ghost" onClick={() => setFromProjectOpen(true)}>
              <Icon name="copy" size={12} /> 从已有项目导出
            </Button>
          </>
        }
      />
      <div className={listStyles.pane}>
        <div className={styles.toolbar}>
          <SegmentedControl
            aria-label="模板范围"
            className="inline-flex max-w-full flex-wrap gap-1 rounded-lg border border-border bg-muted p-1"
            value={currentUrl.scope}
            onValueChange={(scope) => {
              if (scope !== null) urlState.patch({ scope }, { replace: false });
            }}
          >
            {TEMPLATE_SCOPE_VALUES.map((scope) => (
              <SegmentedControlItem
                key={scope}
                value={scope}
                className="cursor-pointer rounded-md px-3 py-1 text-sm font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring data-checked:bg-selected data-checked:font-semibold data-checked:shadow-[inset_0_-2px_var(--sc-foreground)] data-checked:text-foreground"
              >
                {SCOPE_LABELS[scope]}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
          <div className={styles.grow} />
          <SearchInput
            value={search}
            onChange={updateSearch}
            placeholder="搜索模板名称…"
            width={220}
          />
        </div>

        <div className={listStyles.viewport}>
          {list.isLoading ? (
            <div className={styles.empty}>加载中…</div>
          ) : templates.length === 0 ? (
            <div className={styles.empty}>
              暂无模板
              {currentUrl.scope === "private" ? "，点击「新建模板」开始" : ""}
            </div>
          ) : (
            <div className={styles.grid}>
              {pagination.items.map((t) => (
                <TemplateCard
                  key={t.id}
                  template={t}
                  canEdit={isSuperAdmin || t.created_by === me?.id}
                  onApply={() => handleApply(t)}
                  onDuplicate={() => handleDuplicate(t)}
                  onEdit={() => handleEdit(t)}
                  onDelete={() => handleDelete(t)}
                />
              ))}
            </div>
          )}
        </div>

        <ListPagination
          label="项目模板"
          page={pagination.page}
          pageSize={pagination.pageSize}
          total={pagination.total}
          onPageChange={pagination.setPage}
          onPageSizeChange={pagination.setPageSize}
        />

        <TemplateEditModal
          open={editOpen}
          onClose={() => setEditOpen(false)}
          initial={editTarget}
        />

        <CreateFromProjectDialog open={fromProjectOpen} onClose={() => setFromProjectOpen(false)} />

        <Suspense fallback={null}>
          {applyTemplateId ? (
            <CreateProjectWizard
              open
              onClose={() => setApplyTemplateId(null)}
              templateId={applyTemplateId}
            />
          ) : null}
        </Suspense>
      </div>
    </Page>
  );
}
