import { listStyles } from "@/components/ui/listStyles";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import { useMemo, type ReactNode } from "react";
import { Link } from "react-router-dom";

import { Badge } from "@/components/ui/Badge";
import { Icon } from "@/components/ui/Icon";
import { TableCell, TableHead, TableRow } from "@/components/shadcn/ui/table";
import { ActiveFilterChip } from "@/components/filters/ActiveFilterChip";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { SearchInput } from "@/components/ui/SearchInput";

import { duplicateNameOrdinals, type DuplicateNameOrdinal } from "./registryShared";
import { EmptyState, LoadingState, NullCell, UrlIssueChips } from "./registryUi";
import type { RegistrySectionProps } from "./registryTypes";
import type { PoolViewModel } from "../runtimeTopology";
import { focusPatchFor, urlIssuesForView } from "../marketUrlState";

interface ProjectBinding {
  project_id: string;
  project_name: string;
  pools: PoolViewModel[];
  routableCount: number;
  hasEnabledBackend: boolean;
}

export function ProjectBindingsSection({
  scope,
  url,
  patchUrl,
  urlIssues,
}: RegistrySectionProps): ReactNode {
  const { overview, vm, loading } = scope;

  const projectBindings = useMemo<ProjectBinding[]>(() => {
    if (!overview) return [];
    return overview.projects.map((p) => {
      const backendIds = new Set(p.backends.map((b) => b.id));
      const pools = vm.pools.filter((pool) =>
        pool.members.some((m) => backendIds.has(m.registry_id)),
      );
      const routableCount = pools.reduce((sum, pool) => sum + pool.availability.routable, 0);
      return {
        project_id: p.project_id,
        project_name: p.project_name,
        pools,
        routableCount,
        hasEnabledBackend: p.backends.length > 0,
      };
    });
  }, [overview, vm.pools]);

  const projectOrdinals = useMemo(
    () =>
      duplicateNameOrdinals(
        projectBindings,
        (binding) => binding.project_id,
        (b) => b.project_name,
      ),
    [projectBindings],
  );

  const focusPool = url.bindingPool
    ? (vm.pools.find((p) => p.id === url.bindingPool) ?? null)
    : null;

  const filteredProjectBindings = useMemo(() => {
    let rows = projectBindings;
    if (url.bindingPool) {
      rows = rows.filter((b) => b.pools.some((p) => p.id === url.bindingPool));
    }
    if (url.projectQ) {
      const q = url.projectQ.trim().toLowerCase();
      rows = rows.filter((b) => {
        const poolHay = b.pools.map((p) => `${p.name} ${p.id}`).join(" ");
        return `${b.project_name} ${b.project_id} ${poolHay}`.toLowerCase().includes(q);
      });
    }
    return rows;
  }, [projectBindings, url.bindingPool, url.projectQ]);

  if (loading.overview) {
    return <LoadingState label="加载项目绑定…" />;
  }

  if (!overview) {
    return <EmptyState icon="folder" message="项目绑定概览不可用" hint="仅超级管理员可见。" />;
  }

  if (overview.projects.length === 0) {
    return (
      <div className="flex flex-col gap-3">
        <BindingToolbar
          url={url}
          patchUrl={patchUrl}
          urlIssues={urlIssues}
          focusPoolName={focusPool?.name ?? null}
        />
        <EmptyState
          icon="folder"
          message="尚无项目启用 AI 服务"
          hint="在项目设置中启用 AI 和模型服务后会出现在这里。"
        />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <BindingToolbar
        url={url}
        patchUrl={patchUrl}
        urlIssues={urlIssues}
        focusPoolName={focusPool?.name ?? null}
      />

      <VirtualTableViewport
        items={filteredProjectBindings}
        getItemKey={(b) => b.project_id}
        columnCount={5}
        estimateSize={56}
        tableAriaLabel="按项目查看绑定"
        className={`${listStyles.surface} max-h-[min(60dvh,36rem)]`}
        tableClassName={listStyles.table}
        header={
          <TableRow>
            <TableHead>项目</TableHead>
            <TableHead>关联服务池</TableHead>
            <TableHead>可路由实例</TableHead>
            <TableHead>风险</TableHead>
            <TableHead className="text-right">操作</TableHead>
          </TableRow>
        }
        empty={
          <TableRow>
            <TableCell colSpan={5}>
              <div className="px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center text-sm text-muted-foreground">
                没有匹配的项目
              </div>
            </TableCell>
          </TableRow>
        }
        renderRow={(b) => (
          <ProjectBindingRow
            key={b.project_id}
            binding={b}
            ordinal={projectOrdinals.get(b.project_id)}
            onSelectPool={(poolId) => patchUrl(focusPatchFor("pool", poolId), { replace: false })}
          />
        )}
      />
    </div>
  );
}

function BindingToolbar({
  url,
  patchUrl,
  urlIssues,
  focusPoolName,
}: {
  url: RegistrySectionProps["url"];
  patchUrl: RegistrySectionProps["patchUrl"];
  urlIssues: RegistrySectionProps["urlIssues"];
  focusPoolName: string | null;
}): ReactNode {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span
          className="inline-flex items-center gap-1 text-xs text-muted-foreground"
          title="项目与服务池的关联按当前拓扑和已启用的模型服务推导，不代表已配置事实；实际配置在项目设置里。"
        >
          <Icon name="info" size={11} />
          依据已启用实例关联
        </span>
        <SearchInput
          ariaLabel="搜索项目"
          placeholder="搜索项目名称 / ID / 服务池"
          value={url.projectQ}
          onChange={(value) => patchUrl({ projectQ: value })}
          width={240}
        />
      </div>
      {url.bindingPool && (
        <div className="flex flex-wrap items-center gap-2">
          <ActiveFilterChip
            label={focusPoolName ? `仅显示服务池「${focusPoolName}」的关联` : "按服务池 ID 限定"}
            value={focusPoolName ? undefined : url.bindingPool}
            onRemove={() => patchUrl({ bindingPool: "" })}
          />
        </div>
      )}
      <UrlIssueChips
        issues={urlIssuesForView(urlIssues, "projects")}
        onDismiss={(key) => {
          if (key === "binding_view") patchUrl({ bindingView: "by-project" });
        }}
      />
    </div>
  );
}

function ProjectBindingRow({
  binding,
  ordinal,
  onSelectPool,
}: {
  binding: ProjectBinding;
  ordinal?: DuplicateNameOrdinal;
  onSelectPool: (poolId: string) => void;
}): ReactNode {
  const projectIdentity = ordinal
    ? `${binding.project_name}（同名项目 ${ordinal.index}/${ordinal.total}）`
    : binding.project_name;
  const hasRisk =
    binding.hasEnabledBackend && binding.routableCount === 0 && binding.pools.length > 0;
  const noPoolButEnabled = binding.hasEnabledBackend && binding.pools.length === 0;
  return (
    <TableRow>
      <TableCell>
        <div className="flex min-w-0 items-center gap-1">
          <span className="font-medium text-foreground">{binding.project_name}</span>
          {ordinal && (
            <Badge variant="outline">
              同名项目 {ordinal.index}/{ordinal.total}
            </Badge>
          )}
          <CopyValueButton
            value={binding.project_id}
            kind="id"
            label={ordinal ? `复制项目「${projectIdentity}」ID` : "复制项目 ID"}
          />
        </div>
      </TableCell>
      <TableCell>
        {binding.pools.length > 0 ? (
          <div className="flex flex-wrap gap-1">
            {binding.pools.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => onSelectPool(p.id)}
                title={`定位到服务池「${p.name}」`}
                className="cursor-pointer rounded focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                <Badge variant="outline" className="hover:bg-accent">
                  {p.name}
                </Badge>
              </button>
            ))}
          </div>
        ) : (
          <NullCell>未绑定服务池</NullCell>
        )}
      </TableCell>
      <TableCell>
        <span className="font-sans text-sm tabular-nums">{binding.routableCount}</span>
      </TableCell>
      <TableCell>
        {hasRisk ? (
          <Badge variant="danger">
            <Icon name="alert-triangle" size={11} />
            <span>池内无可路由实例</span>
          </Badge>
        ) : noPoolButEnabled ? (
          <Badge variant="warning">
            <Icon name="alert-triangle" size={11} />
            <span>已启用的模型服务均未加入服务池</span>
          </Badge>
        ) : (
          <NullCell>—</NullCell>
        )}
      </TableCell>
      <TableCell className="text-right">
        <Link
          to={`/projects/${binding.project_id}/settings?section=ml-backends`}
          aria-label={ordinal ? `打开「${projectIdentity}」设置` : undefined}
          className="whitespace-nowrap text-xs text-foreground underline decoration-border-strong underline-offset-2 hover:decoration-foreground"
        >
          打开项目设置 →
        </Link>
      </TableCell>
    </TableRow>
  );
}
