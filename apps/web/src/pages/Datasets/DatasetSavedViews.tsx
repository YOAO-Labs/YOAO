import { useEffect, useId, useMemo, useRef, useState } from "react";
import { BookmarkPlus, ChevronDown, Pencil, RotateCcw, Save, Trash2 } from "lucide-react";
import type { DatasetItemFilters, DatasetSavedView } from "@/api/datasets";
import {
  useDatasetSavedViews,
  useDeleteDatasetView,
  useSaveDatasetView,
} from "@/hooks/useDatasets";
import { useSessionGuard } from "@/hooks/useSessionGuard";
import { FilterCombobox, type FilterComboboxOption } from "@/components/filters/FilterCombobox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/shadcn/ui/dropdown-menu";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyableError } from "@/components/ui/CopyableError";
import { InfoHint } from "@/components/ui/InfoHint";
import { Modal } from "@/components/ui/Modal";
import { datasetFilterSignature } from "./datasetsUrlState";

export function DatasetSavedViews({
  datasetId,
  filters,
  selectedId,
  restore,
  onApply,
  onSelect,
}: {
  datasetId: string;
  filters: DatasetItemFilters;
  selectedId?: string;
  restore: boolean;
  onApply: (filters: DatasetItemFilters, id?: string) => void;
  onSelect: (id?: string) => void;
}) {
  const formId = useId();
  const nameInputId = useId();
  const nameErrorId = useId();
  const nameInputRef = useRef<HTMLInputElement>(null);
  const views = useDatasetSavedViews(datasetId);
  const save = useSaveDatasetView(datasetId);
  const remove = useDeleteDatasetView(datasetId);
  const capture = useSessionGuard();
  const [dialog, setDialog] = useState<"save" | "rename" | "delete" | "update" | null>(null);
  const [name, setName] = useState("");
  const [nameError, setNameError] = useState("");
  const [error, setError] = useState("");
  const identity = `${datasetId}/${selectedId ?? ""}/${datasetFilterSignature(filters)}`;
  const identityRef = useRef(identity);
  identityRef.current = identity;
  const [target, setTarget] = useState<{
    identity: string;
    view?: DatasetSavedView;
    filters: DatasetItemFilters;
  } | null>(null);
  useEffect(() => {
    if (target && target.identity !== identity) {
      setDialog(null);
      setTarget(null);
      setNameError("");
      setError("");
    }
  }, [identity, target]);
  const trigger = useRef<HTMLElement | null>(null);
  const selected = views.data?.items.find((view) => view.id === selectedId);
  useEffect(() => {
    if (restore && selected) onApply(selected.query as DatasetItemFilters, selected.id);
  }, [restore, selected, onApply]);
  const modified =
    !restore &&
    !!selected &&
    datasetFilterSignature(filters) !==
      datasetFilterSignature(selected.query as DatasetItemFilters);
  const pending = save.isPending || remove.isPending;

  const open = (kind: NonNullable<typeof dialog>, triggerEl?: HTMLElement | null) => {
    if (pending) return;
    setTarget({ identity, view: selected, filters: { ...filters } });
    if (triggerEl) trigger.current = triggerEl;
    setName(kind === "save" ? "" : (selected?.name ?? ""));
    setNameError("");
    setError("");
    setDialog(kind);
  };

  const apply = (view: DatasetSavedView) => onApply(view.query as DatasetItemFilters, view.id);
  const hasFilters = Object.keys(filters).length > 0;
  const viewOptions = useMemo<FilterComboboxOption[]>(
    () => [
      { value: "", label: "全部样本" },
      ...(views.data?.items ?? []).map((view) => ({ value: view.id, label: view.name })),
    ],
    [views.data?.items],
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (pending || !dialog || !target || target.identity !== identityRef.current) return;
    if ((dialog === "save" || dialog === "rename") && !name.trim()) {
      setNameError("请输入视图名称");
      nameInputRef.current?.focus();
      return;
    }
    const session = capture();
    const current = () => session() && target.identity === identityRef.current;
    const targetView = target.view;
    setNameError("");
    setError("");
    try {
      if (dialog === "delete" && targetView) {
        await remove.mutateAsync(targetView.id);
        if (!current()) return;
        onSelect(undefined);
      } else {
        if (dialog !== "save" && !targetView) return;
        const view = await save.mutateAsync({
          viewId: dialog === "save" ? undefined : targetView?.id,
          payload: {
            name: dialog === "update" ? targetView!.name : name.trim(),
            query: dialog === "rename" ? targetView!.query : target.filters,
          },
        });
        if (!current()) return;
        onSelect(view.id);
      }
      setDialog(null);
    } catch (err) {
      if (current()) setError(err instanceof Error ? err.message : "视图保存失败");
    }
  };

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <div className="w-36 max-w-full min-w-0">
        <FilterCombobox
          id="dataset-saved-view"
          label="个人视图"
          placeholder={hasFilters && !selectedId ? "自定义筛选" : "全部样本"}
          options={viewOptions}
          value={selectedId ?? (hasFilters ? null : "")}
          emptyValue=""
          clearable={Boolean(selectedId)}
          selectedFallbackLabel={selectedId && !selected ? "视图不可用" : undefined}
          disabled={!views.data}
          onValueChange={(next) => {
            const view = views.data?.items.find((v) => v.id === next);
            if (view) apply(view);
            else onApply({});
          }}
          className="w-full"
        />
      </div>
      <InfoHint
        kind="help"
        label="查看个人视图说明"
        content="仅自己可见，保存筛选条件；每次打开按当前样本实时匹配。"
      />
      {modified && <Badge variant="warning">有未保存修改</Badge>}
      {selected ? (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                size="sm"
                variant="default"
                disabled={restore || pending}
                onClick={(e) => {
                  trigger.current = e.currentTarget;
                }}
              >
                视图操作
                <ChevronDown aria-hidden="true" className="size-3.5" />
              </Button>
            }
          />
          <DropdownMenuContent align="start">
            {modified && (
              <DropdownMenuItem onSelect={() => open("update")}>
                <Save aria-hidden="true" className="me-1.5 size-3.5" />
                更新当前视图
              </DropdownMenuItem>
            )}
            {modified && (
              <DropdownMenuItem onSelect={() => apply(selected)}>
                <RotateCcw aria-hidden="true" className="me-1.5 size-3.5" />
                恢复已存条件
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onSelect={() => open("save")}>
              <BookmarkPlus aria-hidden="true" className="me-1.5 size-3.5" />
              另存为新视图
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => open("rename")}>
              <Pencil aria-hidden="true" className="me-1.5 size-3.5" />
              重命名视图
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className="text-status-danger focus:text-status-danger"
              onSelect={() => open("delete")}
            >
              <Trash2 aria-hidden="true" className="me-1.5 size-3.5" />
              删除视图
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <Button
          size="sm"
          disabled={restore || pending}
          onClick={(e) => open("save", e.currentTarget)}
        >
          <BookmarkPlus aria-hidden="true" className="size-3.5" />
          保存为新视图
        </Button>
      )}

      {selectedId && views.data && !selected && (
        <span role="alert" className="text-xs text-status-danger">
          此个人视图已删除或不属于当前账号，当前筛选仍保留。
        </span>
      )}
      {views.error && (
        <div role="alert" className="flex items-center gap-2 text-xs text-status-danger">
          <CopyableError
            message={views.error instanceof Error ? views.error.message : "个人视图加载失败"}
          />
          <Button size="xs" onClick={() => void views.refetch()}>
            重试
          </Button>
        </div>
      )}

      <Modal
        open={dialog !== null}
        onClose={() => {
          if (!pending) setDialog(null);
        }}
        returnFocusRef={trigger}
        title={
          {
            save: "保存个人视图",
            rename: "重命名个人视图",
            delete: "删除个人视图",
            update: "更新视图条件",
          }[dialog ?? "save"]
        }
        footer={
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" disabled={pending} onClick={() => setDialog(null)}>
              取消
            </Button>
            <Button
              type="submit"
              form={formId}
              size="sm"
              variant={dialog === "delete" ? "danger" : "primary"}
              disabled={pending}
            >
              {pending ? "处理中…" : dialog === "delete" ? "删除视图" : "保存视图"}
            </Button>
          </div>
        }
      >
        <form id={formId} noValidate className="space-y-4" onSubmit={handleSubmit}>
          {dialog === "delete" ? (
            <p className="text-sm">删除「{target?.view?.name}」？样本与当前筛选条件会保留。</p>
          ) : dialog === "update" ? (
            <p className="text-sm">
              用当前筛选条件更新「{target?.view?.name}」？此视图仍随数据变化动态匹配。
            </p>
          ) : (
            <div className="space-y-1.5">
              <label
                htmlFor={nameInputId}
                className="block text-xs font-medium text-muted-foreground"
              >
                视图名称
              </label>
              <input
                ref={nameInputRef}
                id={nameInputId}
                autoFocus
                className="h-(--sc-ctrl-h-md) w-full rounded-md border border-input bg-card px-(--sc-ctrl-px-md) py-0 text-sm leading-none text-foreground placeholder:text-muted-foreground aria-invalid:border-status-danger"
                maxLength={120}
                placeholder="例如 待核验高清图"
                value={name}
                aria-invalid={Boolean(nameError) || undefined}
                aria-describedby={nameError ? nameErrorId : undefined}
                onChange={(e) => {
                  setName(e.target.value);
                  if (nameError) setNameError("");
                }}
              />
              {nameError && (
                <p id={nameErrorId} role="alert" className="text-xs text-status-danger">
                  {nameError}
                </p>
              )}
            </div>
          )}
          {error && (
            <div role="alert" className="text-xs text-status-danger">
              <CopyableError message={error} />
            </div>
          )}
        </form>
      </Modal>
    </div>
  );
}
