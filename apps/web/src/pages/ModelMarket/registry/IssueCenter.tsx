import { ListPagination } from "@/components/ui/ListPagination";
import { listStyles } from "@/components/ui/listStyles";
import { useListPagination } from "@/hooks/useListPagination";
import { CopyableError } from "@/components/ui/CopyableError";
import { FilterCombobox, type FilterComboboxOption } from "@/components/filters/FilterCombobox";
import { FilterPanel } from "@/components/filters/FilterPanel";
import { FilterTrigger } from "@/components/filters/FilterTrigger";
import { ActiveFilterChip } from "@/components/filters/ActiveFilterChip";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { SearchInput } from "@/components/ui/SearchInput";
import { useMemo, useState, type ReactNode } from "react";

import { formatShortId } from "./registryShared";
import { EmptyState, UrlIssueChips } from "./registryUi";
import type { RegistrySectionProps } from "./registryTypes";
import type { Diagnostic, DiagnosticFilter } from "../runtimeTopology";
import { filterDiagnostics, sortDiagnostics } from "../runtimeTopology";
import { focusPatchFor, urlIssuesForView } from "../marketUrlState";
import { SEVERITY_TOKENS } from "../runtime/StateTokens";

export function IssueCenter({ scope, url, patchUrl, urlIssues }: RegistrySectionProps): ReactNode {
  const { diagnostics } = scope;
  const [filtersOpen, setFiltersOpen] = useState(false);

  const filter = useMemo<DiagnosticFilter>(
    () => ({
      pool_id: url.issuePool || undefined,
      instance_id: url.issueInstance || undefined,
      gpu_resource_id: url.issueGpu || undefined,
      code: url.issueCode || undefined,
    }),
    [url.issuePool, url.issueInstance, url.issueGpu, url.issueCode],
  );
  const activeFilterCount =
    [filter.pool_id, filter.instance_id, filter.gpu_resource_id, filter.code].filter(Boolean)
      .length + Number(url.issueSeverity !== "all");

  const sorted = useMemo(() => sortDiagnostics(diagnostics), [diagnostics]);
  const filtered = useMemo(() => {
    const withCode = url.issueQ.trim()
      ? sorted.filter((d) => d.code.toLowerCase().includes(url.issueQ.trim().toLowerCase()))
      : sorted;
    const withConditions = filterDiagnostics(withCode, filter);
    return url.issueSeverity === "all"
      ? withConditions
      : withConditions.filter((d) => d.severity === url.issueSeverity);
  }, [sorted, filter, url.issueQ, url.issueSeverity]);

  const pagination = useListPagination(
    filtered,
    `${url.issueQ}|${url.issueSeverity}|${JSON.stringify(filter)}`,
  );

  const codes = useMemo(() => Array.from(new Set(sorted.map((d) => d.code))).sort(), [sorted]);
  const poolIds = useMemo(
    () => Array.from(new Set(sorted.flatMap((d) => d.affected_service_pool_ids))).sort(),
    [sorted],
  );
  const instanceIds = useMemo(
    () => Array.from(new Set(sorted.flatMap((d) => d.affected_instance_ids))).sort(),
    [sorted],
  );
  const gpuIds = useMemo(
    () => Array.from(new Set(sorted.flatMap((d) => d.affected_gpu_resource_ids))).sort(),
    [sorted],
  );

  const counts = useMemo(() => {
    const by: Record<Diagnostic["severity"], number> = {
      blocker: 0,
      critical: 0,
      warning: 0,
      info: 0,
    };
    for (const d of sorted) by[d.severity] += 1;
    return by;
  }, [sorted]);

  const clearConditions = () =>
    patchUrl({
      issueSeverity: "all",
      issuePool: "",
      issueInstance: "",
      issueGpu: "",
      issueCode: "",
    });

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <SummaryBadge label="阻断" count={counts.blocker} variant="danger" />
        <SummaryBadge label="严重" count={counts.critical} variant="danger" />
        <SummaryBadge label="告警" count={counts.warning} variant="warning" />
        <SummaryBadge label="提示" count={counts.info} variant="accent" />
        <span className="text-xs text-muted-foreground">
          共 {sorted.length} 条（已按 code+subject 去重）
        </span>
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2">
        <SearchInput
          ariaLabel="按 code 搜索"
          placeholder="按 code 搜索（如 circuit_open）"
          value={url.issueQ}
          onChange={(value) => patchUrl({ issueQ: value })}
          width={240}
        />
        <FilterPanel
          open={filtersOpen}
          onOpenChange={setFiltersOpen}
          trigger={<FilterTrigger count={activeFilterCount} />}
          title="筛选诊断"
          description="按严重度、服务池、实例、GPU 和 code 过滤。"
          align="end"
          className="w-80"
          footer={
            <div className="flex items-center justify-between gap-2">
              {activeFilterCount > 0 ? (
                <Button size="sm" variant="ghost" onClick={clearConditions}>
                  清除条件（保留搜索）
                </Button>
              ) : (
                <span />
              )}
              <Button size="sm" onClick={() => setFiltersOpen(false)}>
                完成
              </Button>
            </div>
          }
        >
          <div className="grid gap-3">
            <FilterCombobox
              label="按严重度筛选"
              placeholder="全部严重度"
              options={ISSUE_SEVERITY_OPTIONS}
              value={url.issueSeverity}
              emptyValue="all"
              onValueChange={(next) =>
                patchUrl({
                  issueSeverity: (next ?? "all") as typeof url.issueSeverity,
                })
              }
              className="w-full"
            />
            <DiagnosticFilterCombobox
              label="服务池"
              value={url.issuePool}
              options={poolIds}
              resolveLabel={(id) => disambiguatedName("pool", id, poolIds, scope)}
              onChange={(v) => patchUrl({ issuePool: v })}
            />
            <DiagnosticFilterCombobox
              label="实例"
              value={url.issueInstance}
              options={instanceIds}
              resolveLabel={(id) => disambiguatedName("instance", id, instanceIds, scope)}
              onChange={(v) => patchUrl({ issueInstance: v })}
            />
            <DiagnosticFilterCombobox
              label="GPU"
              value={url.issueGpu}
              options={gpuIds}
              resolveLabel={(id) => displayNameFor("gpu", id, scope)}
              onChange={(v) => patchUrl({ issueGpu: v })}
            />
            <DiagnosticFilterCombobox
              label="code"
              value={url.issueCode}
              options={codes}
              resolveLabel={(code) => code}
              onChange={(v) => patchUrl({ issueCode: v })}
            />
          </div>
        </FilterPanel>
      </div>

      {activeFilterCount > 0 && (
        <div
          className="flex flex-wrap items-center gap-1.5"
          role="group"
          aria-label="已应用的诊断筛选"
        >
          {url.issueSeverity !== "all" && (
            <ActiveFilterChip
              label="严重度"
              value={
                ISSUE_SEVERITY_OPTIONS.find((opt) => opt.value === url.issueSeverity)?.label ??
                url.issueSeverity
              }
              onClick={() => setFiltersOpen(true)}
              onRemove={() => patchUrl({ issueSeverity: "all" })}
            />
          )}
          {(
            [
              ["issuePool", "服务池", "pool"],
              ["issueInstance", "实例", "instance"],
              ["issueGpu", "GPU", "gpu"],
              ["issueCode", "code", null],
            ] as const
          ).map(([key, label, kind]) => {
            const value = url[key];
            if (!value) return null;
            return (
              <ActiveFilterChip
                key={key}
                label={`${label}：${displayNameForKind(kind, value, scope)}`}
                onClick={() => setFiltersOpen(true)}
                onRemove={() => patchUrl({ [key]: "" })}
              />
            );
          })}
          <Button size="xs" variant="ghost" onClick={clearConditions}>
            清除条件（保留搜索）
          </Button>
        </div>
      )}
      <UrlIssueChips
        issues={urlIssuesForView(urlIssues, "issues")}
        onDismiss={(key) => {
          if (key === "issue_severity") patchUrl({ issueSeverity: "all" });
        }}
      />

      {filtered.length === 0 ? (
        <EmptyState
          icon="checkCircle"
          message={sorted.length === 0 ? "当前没有诊断告警" : "没有匹配的诊断"}
          hint={
            sorted.length === 0
              ? "服务池、实例、GPU 资源的状态均无 critical / blocker 级问题。"
              : undefined
          }
        />
      ) : (
        <ul className={`${listStyles.surface} m-0 list-none p-0`}>
          {pagination.items.map((d) => (
            <DiagnosticRow key={d.id} diagnostic={d} scope={scope} patchUrl={patchUrl} />
          ))}
        </ul>
      )}
      <ListPagination
        label="诊断问题"
        {...pagination}
        onPageChange={pagination.setPage}
        onPageSizeChange={pagination.setPageSize}
      />
    </div>
  );
}

type FocusKind = "pool" | "instance" | "gpu";

function objectExists(kind: FocusKind, id: string, scope: RegistrySectionProps["scope"]): boolean {
  switch (kind) {
    case "pool":
      return scope.vm.pools.some((p) => p.id === id);
    case "instance":
      return scope.vm.pools.some((p) => p.members.some((m) => m.registry_id === id));
    case "gpu":
      return (scope.gpuResources ?? []).some((r) => r.gpu_resource_id === id);
  }
}

function displayNameForKind(
  kind: FocusKind | null,
  id: string,
  scope: RegistrySectionProps["scope"],
): string {
  if (kind === null) return id;
  return displayNameFor(kind, id, scope);
}

function displayNameFor(kind: FocusKind, id: string, scope: RegistrySectionProps["scope"]): string {
  if (kind === "pool") {
    const pool = scope.vm.pools.find((p) => p.id === id);
    return pool ? pool.name : `服务池 ${formatShortId(id)}`;
  }
  if (kind === "instance") {
    for (const pool of scope.vm.pools) {
      const m = pool.members.find((x) => x.registry_id === id);
      if (m) return m.name;
    }
    return `实例 ${formatShortId(id)}`;
  }
  const gpu = (scope.gpuResources ?? []).find((r) => r.gpu_resource_id === id);
  if (gpu?.physical_device_token) return gpu.physical_device_token;
  return formatShortId(id);
}

function disambiguatedName(
  kind: FocusKind,
  id: string,
  allIds: string[],
  scope: RegistrySectionProps["scope"],
): string {
  const base = displayNameFor(kind, id, scope);
  if (kind === "gpu") return base;
  const sameNamed = allIds.filter((other) => displayNameFor(kind, other, scope) === base);
  return sameNamed.length > 1 ? `${base}（${formatShortId(id)}）` : base;
}

function DiagnosticRow({
  diagnostic,
  scope,
  patchUrl,
}: {
  diagnostic: Diagnostic;
  scope: RegistrySectionProps["scope"];
  patchUrl: RegistrySectionProps["patchUrl"];
}): ReactNode {
  const subjectKind: FocusKind | null =
    diagnostic.subject_type === "service_pool"
      ? "pool"
      : diagnostic.subject_type === "instance"
        ? "instance"
        : diagnostic.subject_type === "gpu_resource"
          ? "gpu"
          : null;
  const subjectLabel =
    diagnostic.subject_type === "service_pool"
      ? `服务池「${displayNameFor("pool", diagnostic.subject_id, scope)}」`
      : diagnostic.subject_type === "instance"
        ? `实例「${displayNameFor("instance", diagnostic.subject_id, scope)}」`
        : diagnostic.subject_type === "gpu_resource"
          ? `GPU ${displayNameFor("gpu", diagnostic.subject_id, scope)}`
          : `模型池 ${diagnostic.subject_id}`;
  const subjectResolvable =
    subjectKind !== null && objectExists(subjectKind, diagnostic.subject_id, scope);
  const sevToken = SEVERITY_TOKENS[diagnostic.severity];

  const navigateTo = (kind: FocusKind, id: string) =>
    patchUrl(focusPatchFor(kind, id), { replace: false });

  return (
    <li className={`${listStyles.row} flex flex-col gap-1.5`}>
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={sevToken.variant}>
          <Icon name={sevToken.icon} size={11} />
          <span>{sevToken.label}</span>
        </Badge>
        <Badge variant="outline">{diagnostic.code}</Badge>
        <span className="text-xs text-muted-foreground">{diagnostic.source}</span>
      </div>
      <div className="text-sm">
        <CopyableError message={diagnostic.message} />
      </div>
      {diagnostic.remediation && (
        <div className="flex items-start gap-1.5 text-xs text-muted-foreground">
          <Icon name="info" size={11} className="mt-0.5 flex-shrink-0" />
          <span>建议 · {diagnostic.remediation}</span>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          对象 · {subjectLabel}
          {subjectResolvable && subjectKind && (
            <button
              type="button"
              onClick={() => navigateTo(subjectKind, diagnostic.subject_id)}
              className="cursor-pointer text-foreground underline decoration-border-strong underline-offset-2 hover:decoration-foreground"
            >
              定位
            </button>
          )}
        </span>
        {diagnostic.affected_service_pool_ids.length > 0 && (
          <AffectedGroup
            kind="pool"
            label="服务池"
            ids={diagnostic.affected_service_pool_ids}
            scope={scope}
            onNavigate={navigateTo}
          />
        )}
        {diagnostic.affected_instance_ids.length > 0 && (
          <AffectedGroup
            kind="instance"
            label="实例"
            ids={diagnostic.affected_instance_ids}
            scope={scope}
            onNavigate={navigateTo}
          />
        )}
        {diagnostic.affected_gpu_resource_ids.length > 0 && (
          <AffectedGroup
            kind="gpu"
            label="GPU"
            ids={diagnostic.affected_gpu_resource_ids}
            scope={scope}
            onNavigate={navigateTo}
          />
        )}
      </div>
    </li>
  );
}

function AffectedGroup({
  kind,
  label,
  ids,
  scope,
  onNavigate,
}: {
  kind: FocusKind;
  label: string;
  ids: string[];
  scope: RegistrySectionProps["scope"];
  onNavigate: (kind: FocusKind, id: string) => void;
}): ReactNode {
  const resolvable = ids.filter((id) => objectExists(kind, id, scope));
  const unresolvable = ids.length - resolvable.length;
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <span>
        {label} {ids.length}
      </span>
      {resolvable.slice(0, 4).map((id) => (
        <button
          key={id}
          type="button"
          title={`定位到 ${label} ${id}`}
          onClick={() => onNavigate(kind, id)}
          className="cursor-pointer rounded border border-border bg-background px-1.5 py-0.5 text-xs text-foreground no-underline hover:bg-accent"
        >
          {displayNameFor(kind, id, scope)}
        </button>
      ))}
      {resolvable.length > 4 && (
        <AffectedGroupOverflow
          kind={kind}
          ids={resolvable.slice(4)}
          scope={scope}
          onNavigate={onNavigate}
        />
      )}
      {unresolvable > 0 && <span>另 {unresolvable} 个对象不可达</span>}
    </span>
  );
}

function AffectedGroupOverflow({
  kind,
  ids,
  scope,
  onNavigate,
}: {
  kind: FocusKind;
  ids: string[];
  scope: RegistrySectionProps["scope"];
  onNavigate: (kind: FocusKind, id: string) => void;
}): ReactNode {
  const [open, setOpen] = useState(false);
  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="cursor-pointer text-foreground underline decoration-border-strong underline-offset-2 hover:decoration-foreground"
      >
        展开 {ids.length} 个
      </button>
    );
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {ids.map((id) => (
        <button
          key={id}
          type="button"
          title={`定位到 ${id}`}
          onClick={() => onNavigate(kind, id)}
          className="cursor-pointer rounded border border-border bg-background px-1.5 py-0.5 text-xs text-foreground no-underline hover:bg-accent"
        >
          {displayNameFor(kind, id, scope)}
        </button>
      ))}
      <button
        type="button"
        onClick={() => setOpen(false)}
        className="cursor-pointer text-muted-foreground no-underline hover:text-foreground"
      >
        收起
      </button>
    </span>
  );
}

function SummaryBadge({
  label,
  count,
  variant,
}: {
  label: string;
  count: number;
  variant: "danger" | "warning" | "accent" | "outline";
}): ReactNode {
  return (
    <Badge variant={variant}>
      <span>{label}</span>
      <span className="font-semibold">{count}</span>
    </Badge>
  );
}

const ISSUE_SEVERITY_OPTIONS: FilterComboboxOption[] = [
  { value: "all", label: "全部严重度" },
  { value: "blocker", label: "阻断" },
  { value: "critical", label: "严重" },
  { value: "warning", label: "告警" },
  { value: "info", label: "提示" },
];

function DiagnosticFilterCombobox({
  label,
  value,
  options,
  resolveLabel,
  onChange,
}: {
  label: string;
  value: string;
  options: string[];
  resolveLabel: (id: string) => string;
  onChange: (v: string) => void;
}): ReactNode {
  return (
    <FilterCombobox
      label={`按 ${label} 筛选`}
      placeholder={`筛选${label}`}
      options={options.map((o) => ({ value: o, label: resolveLabel(o), keywords: [o] }))}
      value={value || null}
      emptyValue=""
      onValueChange={(next) => onChange(next ?? "")}
      className="w-full"
    />
  );
}
