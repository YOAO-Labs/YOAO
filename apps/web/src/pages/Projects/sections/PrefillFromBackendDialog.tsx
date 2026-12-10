import { useMemo, useState } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { AlertCircle, RefreshCw } from "lucide-react";
import { mlBackendsApi, type MLModelCapability } from "@/api/ml-backends";
import type { OutputAttributeSchemaItem } from "@/api/mlCapabilities";
import type { AttributeField, AttributeFieldType } from "@/api/projects";
import { Button } from "@/components/shadcn/ui/button";
import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { Badge } from "@/components/ui/Badge";
import { Modal } from "@/components/ui/Modal";
import { PanelQueryState, SelectableOptionList } from "./settingsPrimitives";

const FIELD_TYPE_LABEL: Record<string, string> = {
  text: "文本",
  number: "数字",
  boolean: "开关",
  select: "下拉单选",
  multiselect: "下拉多选",
  range: "区间滑杆",
};

const ALLOWED_TYPES: AttributeFieldType[] = [
  "text",
  "number",
  "boolean",
  "select",
  "multiselect",
  "range",
];

export function itemToField(item: OutputAttributeSchemaItem): AttributeField {
  const type = (ALLOWED_TYPES as string[]).includes(item.type)
    ? (item.type as AttributeFieldType)
    : "text";
  const field: AttributeField = {
    key: item.key,
    label: item.label || item.key,
    type,
    required: false,
  };
  if (item.options?.length) {
    field.options = item.options.map((o) => ({ value: o.value, label: o.label }));
  }
  return field;
}

interface ModelEntry {
  entryId: string;
  backendId: string;
  backendName: string;
  model: MLModelCapability;
  classes: string[];
  schema: OutputAttributeSchemaItem[];
}

export interface PrefillPicked {
  classes: string[];
  attributes: AttributeField[];
}

interface Props {
  open: boolean;
  onClose: () => void;
  projectId: string;
  onPrefill: (picked: PrefillPicked) => void;
  targetUnitLabel: string;
  existingClassNames?: string[];
  existingAttrKeys?: string[];
}

export function PrefillFromBackendDialog({
  open,
  onClose,
  projectId,
  onPrefill,
  targetUnitLabel,
  existingClassNames = [],
  existingAttrKeys = [],
}: Props) {
  const backendsQ = useQuery({
    queryKey: ["prefill-project-backends", projectId],
    queryFn: () => mlBackendsApi.list(projectId),
    enabled: open,
    staleTime: 30_000,
  });

  const onlineBackends = useMemo(
    () => (backendsQ.data ?? []).filter((b) => b.state === "connected" || b.state === "predicting"),
    [backendsQ.data],
  );

  const capResults = useQueries({
    queries: onlineBackends.map((b) => ({
      queryKey: ["prefill-project-backend-caps", projectId, b.id],
      queryFn: () => mlBackendsApi.capabilities(projectId, b.id),
      enabled: open,
      staleTime: 60_000,
      retry: false,
    })),
  });

  const capsLoading = backendsQ.isLoading || capResults.some((r) => r.isLoading);
  const failedBackends = onlineBackends.filter((_, i) => capResults[i]?.isError);
  const allCapsFailed =
    backendsQ.isError ||
    (onlineBackends.length > 0 && failedBackends.length === onlineBackends.length);

  const capSig = capResults.map((r) => r.dataUpdatedAt).join(",");
  const entries = useMemo<ModelEntry[]>(() => {
    const out: ModelEntry[] = [];
    onlineBackends.forEach((b, i) => {
      const caps = capResults[i]?.data;
      for (const model of caps?.models ?? []) {
        if (model.composition === "composite") continue;
        const classes = (model.classes ?? []).map((c) => c.name);
        const schema = model.output_attribute_schema ?? [];
        if (classes.length > 0 || schema.length > 0) {
          out.push({
            entryId: `${b.id}::${model.id}`,
            backendId: b.id,
            backendName: b.name,
            model,
            classes,
            schema,
          });
        }
      }
    });
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onlineBackends, capSig]);

  const existingClasses = useMemo(() => new Set(existingClassNames), [existingClassNames]);
  const existingKeys = useMemo(() => new Set(existingAttrKeys), [existingAttrKeys]);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [checkedClasses, setCheckedClasses] = useState<Set<string>>(new Set());
  const [checkedKeys, setCheckedKeys] = useState<Set<string>>(new Set());
  const [submitError, setSubmitError] = useState("");

  const selected = useMemo(
    () => entries.find((e) => e.entryId === selectedId) ?? null,
    [entries, selectedId],
  );

  const selectEntry = (nextId: string) => {
    const entry = entries.find((e) => e.entryId === nextId);
    if (!entry) return;
    setSelectedId(nextId);
    setSubmitError("");
    setCheckedClasses(new Set(entry.classes.filter((c) => !existingClasses.has(c))));
    setCheckedKeys(new Set(entry.schema.map((s) => s.key).filter((k) => !existingKeys.has(k))));
  };

  const toggle = (set: Set<string>, key: string): Set<string> => {
    const next = new Set(set);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  };

  const retryAll = () => {
    void backendsQ.refetch();
    for (const r of capResults) {
      if (r.isError) void r.refetch();
    }
  };

  const handlePrefill = () => {
    if (!selected) {
      setSubmitError("请先选择一个模型。");
      return;
    }
    const classes = selected.classes.filter((c) => checkedClasses.has(c));
    const attributes = selected.schema.filter((s) => checkedKeys.has(s.key)).map(itemToField);
    if (classes.length === 0 && attributes.length === 0) {
      setSubmitError("请至少勾选一项要预填的类别或属性。");
      return;
    }
    onPrefill({ classes, attributes });
    onClose();
  };

  const pickedCount = checkedClasses.size + checkedKeys.size;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="从模型服务预填配置"
      width={640}
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button type="button" size="sm" variant="outline" onClick={onClose}>
            取消
          </Button>
          <Button type="button" size="sm" onClick={handlePrefill}>
            预填选中项{pickedCount > 0 ? `（${pickedCount}）` : ""}
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        <p className="text-xs leading-normal text-muted-foreground">
          选择一个已连接的模型，勾选要合并到「{targetUnitLabel}
          」的类别或属性（同名类别自动跳过，同标识属性将覆盖）。
        </p>

        {capsLoading && (
          <PanelQueryState state="loading" loadingText="正在加载本项目模型服务能力…" />
        )}

        {!capsLoading && allCapsFailed && (
          <PanelQueryState
            state="error"
            errorTitle="模型服务能力加载失败"
            errorDetail="未能获取已连接模型服务声明的类别与属性，请检查服务状态后重试。"
            onRetry={retryAll}
          />
        )}

        {!capsLoading && !allCapsFailed && failedBackends.length > 0 && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <AlertCircle aria-hidden="true" className="size-3.5 shrink-0" />
              <span className="wrap-anywhere">
                部分模型服务拉取能力失败（{failedBackends.map((b) => b.name).join("、")}）
              </span>
            </span>
            <Button type="button" size="xs" variant="outline" onClick={retryAll}>
              <RefreshCw aria-hidden="true" />
              重试
            </Button>
          </div>
        )}

        {!capsLoading && !allCapsFailed && entries.length === 0 && (
          <PanelQueryState
            state="empty"
            emptyTitle="暂无可预填的模型能力"
            emptyDescription="当前已连接的模型服务未声明类别或输出属性，接入支持类别或属性的模型后即可预填。"
          />
        )}

        {entries.length > 0 && (
          <div className="space-y-2">
            <span className="block text-xs font-medium text-muted-foreground">选择模型</span>
            <SelectableOptionList
              ariaLabel="可选模型服务列表"
              value={selectedId}
              onChange={selectEntry}
              options={entries.map((entry) => {
                const parts: string[] = [];
                if (entry.classes.length) parts.push(`${entry.classes.length} 个类别`);
                if (entry.schema.length) parts.push(`${entry.schema.length} 个属性`);
                return {
                  id: entry.entryId,
                  title: entry.model.display_name || entry.model.id,
                  description: entry.backendName,
                  meta: parts.join(" · "),
                };
              })}
            />
          </div>
        )}

        {selected && selected.classes.length > 0 && (
          <fieldset className="space-y-2 border-t border-border pt-4">
            <div className="flex items-center justify-between gap-2">
              <legend className="text-xs font-medium text-muted-foreground">
                类别（{selected.classes.length}）
              </legend>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    setCheckedClasses(new Set(selected.classes));
                    setSubmitError("");
                  }}
                >
                  全选
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => setCheckedClasses(new Set())}
                >
                  清空
                </Button>
              </div>
            </div>
            <ScrollArea className="flex max-h-44 flex-wrap content-start gap-1.5 overflow-y-auto overscroll-contain rounded-md border border-border bg-card p-2">
              {selected.classes.map((name) => {
                const checked = checkedClasses.has(name);
                const exists = existingClasses.has(name);
                return (
                  <label
                    key={name}
                    className={`inline-flex h-(--sc-ctrl-h-xs) cursor-pointer items-center gap-1.5 rounded-md border px-2 text-xs transition-colors ${
                      checked
                        ? "border-foreground bg-selected text-foreground"
                        : "border-border bg-card text-foreground hover:bg-muted/50"
                    }`}
                    title={exists ? "该工具单位已有同名类别，预填时会跳过" : undefined}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      className="accent-primary"
                      onChange={() => {
                        setCheckedClasses((p) => toggle(p, name));
                        setSubmitError("");
                      }}
                    />
                    <span>{name}</span>
                    {exists && <span className="text-muted-foreground">已存在</span>}
                  </label>
                );
              })}
            </ScrollArea>
          </fieldset>
        )}

        {selected && selected.schema.length > 0 && (
          <fieldset className="space-y-2 border-t border-border pt-4">
            <legend className="text-xs font-medium text-muted-foreground">
              对象属性（{selected.schema.length}）
            </legend>
            <div className="divide-y divide-border overflow-hidden rounded-md border border-border bg-card">
              {selected.schema.map((item) => {
                const checked = checkedKeys.has(item.key);
                const exists = existingKeys.has(item.key);
                return (
                  <label
                    key={item.key}
                    className="flex cursor-pointer items-start gap-2.5 px-(--sc-pad-box-x) py-(--sc-pad-box-y) transition-colors hover:bg-muted/40"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => {
                        setCheckedKeys((p) => toggle(p, item.key));
                        setSubmitError("");
                      }}
                      className="mt-0.5 size-4 accent-primary"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-1.5">
                        <span className="text-sm font-medium text-foreground">
                          {item.label || item.key}
                        </span>
                        <code className="font-mono text-xs text-muted-foreground">{item.key}</code>
                        <Badge variant="outline">{FIELD_TYPE_LABEL[item.type] ?? item.type}</Badge>
                        {exists && <Badge variant="warning">同标识覆盖</Badge>}
                      </span>
                      {item.options?.length ? (
                        <span className="mt-1 block text-xs text-muted-foreground">
                          {item.options.length} 个选项：
                          {item.options
                            .slice(0, 8)
                            .map((o) => o.label)
                            .join("、")}
                          {item.options.length > 8 ? "…" : ""}
                        </span>
                      ) : null}
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>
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
