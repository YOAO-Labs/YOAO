import { ArrowUpCircle, ExternalLink } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";

import type { PluginRemovalJobOut } from "@/api/adminInferencePlugins";
import {
  resolveDeployerNodes,
  type PluginDeployerNodeOut,
  type PluginDeployerStatusOut,
  type PluginInstallationUpdateStatusOut,
  type PluginSshTargetOut,
  type SshManageOperation,
} from "@/api/adminPluginDeployments";
import { ActiveFilterChip } from "@/components/filters/ActiveFilterChip";
import { FilterCombobox, type FilterComboboxOption } from "@/components/filters/FilterCombobox";
import { FilterPanel } from "@/components/filters/FilterPanel";
import { FilterTrigger } from "@/components/filters/FilterTrigger";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/shadcn/ui/dropdown-menu";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Switch } from "@/components/shadcn/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/shadcn/ui/table";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { Icon } from "@/components/ui/Icon";
import { listStyles } from "@/components/ui/listStyles";
import { SearchInput } from "@/components/ui/SearchInput";

import { PluginBrandMark } from "./PluginBrandMark";
import {
  EXTENSION_POINT_LABELS,
  PartialSourceAlert,
  RUNTIME_KIND_LABELS,
  STATUS_BADGE_META,
  type GovernanceConfirmKind,
} from "./PluginMarketModals";
import {
  formatSourceTierBadgeLabel,
  formatSourceTierFilterLabel,
  resolveInferenceRecoveryPresentation,
  type GovernanceExtensionFilter,
  type InstalledPluginEntry,
  type LifecycleGroupFilter,
  type RuntimeModeFilter,
  type SourceTierFilter,
} from "./pluginMarketTypes";
import {
  canOneClickUpdateDirectly,
  formatUpdateTargetVersion,
  isInferenceGpuEntry,
  isPluginUpdateJobActive,
  isPluginUpdateJobPendingInspection,
} from "./pluginUpdateHelpers";

const TIER_FILTER_OPTIONS: FilterComboboxOption[] = [
  { value: "all", label: "全部来源层级" },
  { value: "official", label: "官方认证" },
  { value: "third_party", label: "第三方 / 自建" },
];

const MODE_FILTER_OPTIONS: FilterComboboxOption[] = [
  { value: "all", label: "全部运行方式" },
  { value: "stdio", label: "受限子进程 (stdio)" },
  { value: "builtin_org", label: "组织内置" },
  { value: "builtin_personal", label: "个人免部署" },
  { value: "direct", label: "HTTP 直连" },
  { value: "container", label: "受管容器" },
  { value: "local_process", label: "本地隔离进程" },
];

const STATUS_FILTER_OPTIONS: FilterComboboxOption[] = [
  { value: "all", label: "全部生命周期状态" },
  { value: "active", label: "已启用" },
  { value: "pending_gate", label: "待门禁核验 / 已预留" },
  { value: "disabled", label: "已停用" },
];

export type ManagedContainerActionKind =
  | "start_inference_container"
  | "stop_inference_container"
  | "retire_inference_container"
  | "logs_inference_container";

export interface PluginGovernanceTableProps {
  installedEntries: readonly InstalledPluginEntry[];
  filteredGovernance: readonly InstalledPluginEntry[];
  failedAdminSources: readonly { label: string; message: string }[];
  governanceAllLoading: boolean;
  isRefreshing: boolean;
  ext: GovernanceExtensionFilter;
  tier: SourceTierFilter;
  mode: RuntimeModeFilter;
  status: LifecycleGroupFilter;
  retired: boolean;
  q: string;
  filterOpen: boolean;
  deployerStatus: PluginDeployerStatusOut | null;
  ownedContainerIds: ReadonlySet<string>;
  sshTargetMap: ReadonlyMap<string, { target: PluginSshTargetOut; node: PluginDeployerNodeOut }>;
  removalJobsByInstallation?: ReadonlyMap<string, PluginRemovalJobOut>;
  recheckingRemovalId?: string | null;
  onRecheckRemoval?: (jobId: string) => void;
  updateStatusByInstallationId?: ReadonlyMap<string, PluginInstallationUpdateStatusOut>;
  checkingUpdates?: boolean;
  updatingInstallationId?: string | null;
  onCheckAllUpdates?: () => void;
  onQuickUpdateEntry?: (entry: InstalledPluginEntry) => void;
  onOpenUpdateDetail?: (uid: string) => void;
  onFilterOpenChange: (open: boolean) => void;
  onExtChange: (ext: GovernanceExtensionFilter) => void;
  onTierChange: (tier: SourceTierFilter) => void;
  onModeChange: (mode: RuntimeModeFilter) => void;
  onStatusChange: (status: LifecycleGroupFilter) => void;
  onRetiredChange: (retired: boolean) => void;
  onQueryChange: (q: string) => void;
  onClearFilters: () => void;
  onRefresh: () => void;
  onOpenCatalog: () => void;
  onOpenInstallUrl: () => void;
  onOpenDetail: (uid: string) => void;
  onToggleEntry: (entry: InstalledPluginEntry, checked: boolean) => void;
  onContainerAction: (entry: InstalledPluginEntry, action: ManagedContainerActionKind) => void;
  onSshManageAction: (entry: InstalledPluginEntry, op: SshManageOperation) => void;
  onRequestConfirm: (entry: InstalledPluginEntry, kind: GovernanceConfirmKind) => void;
  onQuiesce: (entry: InstalledPluginEntry) => void;
}

export function PluginGovernanceTable({
  installedEntries,
  filteredGovernance,
  failedAdminSources,
  governanceAllLoading,
  isRefreshing,
  ext,
  tier,
  mode,
  status,
  retired,
  q,
  filterOpen,
  deployerStatus,
  ownedContainerIds,
  sshTargetMap,
  removalJobsByInstallation,
  recheckingRemovalId = null,
  onRecheckRemoval,
  updateStatusByInstallationId,
  checkingUpdates = false,
  updatingInstallationId = null,
  onCheckAllUpdates,
  onQuickUpdateEntry,
  onOpenUpdateDetail,
  onFilterOpenChange,
  onExtChange,
  onTierChange,
  onModeChange,
  onStatusChange,
  onRetiredChange,
  onQueryChange,
  onClearFilters,
  onRefresh,
  onOpenCatalog,
  onOpenInstallUrl,
  onOpenDetail,
  onToggleEntry,
  onContainerAction,
  onSshManageAction,
  onRequestConfirm,
  onQuiesce,
}: PluginGovernanceTableProps): ReactNode {
  const hasGovernanceFilters =
    ext !== "all" ||
    tier !== "all" ||
    mode !== "all" ||
    status !== "all" ||
    retired ||
    q.trim().length > 0;

  const nodes = resolveDeployerNodes(deployerStatus);
  const affectedNode = nodes.find(
    (node) =>
      (!node.online || node.requires_inspection) &&
      filteredGovernance.some(
        (entry) =>
          entry.extensionPoint === "inference" &&
          entry.rawStatus !== "retired" &&
          (entry.runtimeKind === "container" || entry.runtimeKind === "uv_venv") &&
          (entry.raw.installation.owner_node_id
            ? entry.raw.installation.owner_node_id === node.node_id
            : node.owned_installations.includes(entry.primaryId) ||
              node.ssh_targets?.some((target) => target.installation_id === entry.primaryId)),
      ),
  );
  const missingDeployer =
    nodes.length === 0 &&
    deployerStatus !== null &&
    !deployerStatus.available &&
    filteredGovernance.some(
      (entry) =>
        entry.extensionPoint === "inference" &&
        entry.rawStatus !== "retired" &&
        (entry.runtimeKind === "container" || entry.runtimeKind === "uv_venv"),
    );

  return (
    <div className="flex flex-col gap-3">
      {(affectedNode || missingDeployer) && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-foreground"
        >
          <span>
            {affectedNode
              ? `部署器 ${affectedNode.deployment} ${affectedNode.requires_inspection ? "有任务待核查" : "已离线"}，相关实例运维受限。`
              : deployerStatus?.reason || "当前没有可用的在线部署器，受管实例运维受限。"}
          </span>
          <Link
            to={
              affectedNode?.requires_inspection
                ? `/plugins/deployers?tab=jobs&requires_inspection=true&deployment=${encodeURIComponent(affectedNode.deployment)}`
                : affectedNode
                  ? `/plugins/deployers?node=${encodeURIComponent(affectedNode.deployment)}`
                  : "/plugins/deployers"
            }
            className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
          >
            <span>查看部署器</span>
            <ExternalLink size={12} aria-hidden="true" />
          </Link>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="max-w-full overflow-x-auto">
          <SegmentedControl
            aria-label="按扩展点筛选平台实例"
            value={ext}
            onValueChange={(next) => onExtChange((next ?? "all") as GovernanceExtensionFilter)}
          >
            <SegmentedControlItem value="all">全部扩展点</SegmentedControlItem>
            <SegmentedControlItem value="inference">推理服务</SegmentedControlItem>
            <SegmentedControlItem value="trainer">训练器</SegmentedControlItem>
            <SegmentedControlItem value="format_adapter">格式适配器</SegmentedControlItem>
            <SegmentedControlItem value="notification_channel">通知渠道</SegmentedControlItem>
          </SegmentedControl>
        </div>

        <div className="flex flex-1 flex-wrap items-center justify-end gap-2 sm:flex-initial">
          <SearchInput
            ariaLabel="搜索已安装插件实例"
            placeholder="搜索名称、插件 ID 或协议"
            value={q}
            onChange={onQueryChange}
            width={240}
          />
          <FilterPanel
            open={filterOpen}
            onOpenChange={onFilterOpenChange}
            trigger={
              <FilterTrigger
                count={
                  Number(tier !== "all") +
                  Number(mode !== "all") +
                  Number(status !== "all") +
                  Number(retired)
                }
              />
            }
            title="筛选平台插件实例"
            className="w-72"
            footer={
              hasGovernanceFilters ? (
                <div className="flex justify-end">
                  <Button type="button" size="sm" variant="ghost" onClick={onClearFilters}>
                    清除筛选条件
                  </Button>
                </div>
              ) : undefined
            }
          >
            <div className="flex flex-col gap-3">
              <FilterCombobox
                label="来源层级"
                placeholder="全部来源层级"
                options={TIER_FILTER_OPTIONS}
                value={tier}
                emptyValue="all"
                onValueChange={(next) => onTierChange((next ?? "all") as SourceTierFilter)}
                className="w-full"
              />
              <FilterCombobox
                label="运行方式"
                placeholder="全部运行方式"
                options={MODE_FILTER_OPTIONS}
                value={mode}
                emptyValue="all"
                onValueChange={(next) => onModeChange((next ?? "all") as RuntimeModeFilter)}
                className="w-full"
              />
              <FilterCombobox
                label="生命周期状态"
                placeholder="全部生命周期状态"
                options={STATUS_FILTER_OPTIONS}
                value={status}
                emptyValue="all"
                onValueChange={(next) => onStatusChange((next ?? "all") as LifecycleGroupFilter)}
                className="w-full"
              />
              <div className="flex items-center justify-between gap-2 pt-1">
                <label
                  htmlFor="gov-show-retired"
                  className="cursor-pointer text-xs font-medium text-foreground"
                >
                  显示已退役历史实例
                </label>
                <Switch
                  id="gov-show-retired"
                  size="sm"
                  checked={retired}
                  onCheckedChange={onRetiredChange}
                />
              </div>
            </div>
          </FilterPanel>

          {onCheckAllUpdates && (
            <Button
              type="button"
              size="sm"
              variant="default"
              disabled={checkingUpdates}
              onClick={onCheckAllUpdates}
            >
              {checkingUpdates ? (
                <Spinner className="size-3.5" />
              ) : (
                <ArrowUpCircle size={13} aria-hidden="true" />
              )}
              {checkingUpdates ? "检查更新中…" : "检查上游更新"}
            </Button>
          )}

          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={isRefreshing}
            onClick={onRefresh}
          >
            {isRefreshing ? <Spinner className="size-3.5" /> : <Icon name="refresh" size={12} />}
            刷新
          </Button>
        </div>
      </div>

      {hasGovernanceFilters && (
        <div className="flex flex-wrap items-center gap-1.5">
          {ext !== "all" && (
            <ActiveFilterChip
              label="扩展点"
              value={EXTENSION_POINT_LABELS[ext]}
              onRemove={() => onExtChange("all")}
            />
          )}
          {tier !== "all" && (
            <ActiveFilterChip
              label="来源"
              value={formatSourceTierFilterLabel(tier)}
              onClick={() => onFilterOpenChange(true)}
              onRemove={() => onTierChange("all")}
            />
          )}
          {mode !== "all" && (
            <ActiveFilterChip
              label="运行方式"
              value={RUNTIME_KIND_LABELS[mode]}
              onClick={() => onFilterOpenChange(true)}
              onRemove={() => onModeChange("all")}
            />
          )}
          {status !== "all" && (
            <ActiveFilterChip
              label="状态"
              value={STATUS_FILTER_OPTIONS.find((o) => o.value === status)?.label ?? status}
              onClick={() => onFilterOpenChange(true)}
              onRemove={() => onStatusChange("all")}
            />
          )}
          {retired && (
            <ActiveFilterChip
              label="历史"
              value="包含已退役"
              onRemove={() => onRetiredChange(false)}
            />
          )}
          {q.trim() && (
            <ActiveFilterChip label="关键词" value={q.trim()} onRemove={() => onQueryChange("")} />
          )}
          <Button type="button" size="xs" variant="ghost" onClick={onClearFilters}>
            清除筛选条件
          </Button>
        </div>
      )}

      <PartialSourceAlert failedSources={failedAdminSources} onRetry={onRefresh} />

      {governanceAllLoading ? (
        <div
          role="status"
          className="flex items-center justify-center gap-2 rounded-xl border border-border bg-card px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-sm text-muted-foreground"
        >
          <Spinner className="size-4" />
          正在聚合推理、训练器、格式适配器与通知渠道注册表…
        </div>
      ) : installedEntries.length === 0 && failedAdminSources.length === 0 ? (
        <div className="sc-empty-enter flex flex-col items-center gap-2.5 rounded-xl border border-border bg-card px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
          <Icon name="puzzle" size={24} className="text-muted-foreground" />
          <div className="text-sm font-medium text-foreground">尚无已登记的平台级插件实例</div>
          <p className="m-0 max-w-md text-xs text-muted-foreground">
            可在「插件目录」一键启用官方格式插件、安装第三方格式插件包或部署其他平台扩展，也可点击顶部「添加插件到目录」导入第三方清单。
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button type="button" size="sm" variant="primary" onClick={onOpenCatalog}>
              <Icon name="puzzle" size={12} />
              前往插件目录
            </Button>
            <Button type="button" size="sm" variant="default" onClick={onOpenInstallUrl}>
              <Icon name="plus" size={12} />
              添加插件到目录
            </Button>
          </div>
        </div>
      ) : filteredGovernance.length === 0 ? (
        <div className="sc-empty-enter flex flex-col items-center gap-2 rounded-xl border border-border bg-card px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
          <Icon name="search" size={22} className="text-muted-foreground" />
          <div className="text-sm font-medium text-foreground">
            {q.trim() ? `没有匹配「${q.trim()}」的插件实例` : "当前筛选条件下没有匹配的插件实例"}
          </div>
          <Button type="button" size="sm" variant="default" onClick={onClearFilters}>
            清除筛选条件
          </Button>
        </div>
      ) : (
        <Table containerClassName={listStyles.surface}>
          <TableHeader>
            <TableRow>
              <TableHead>插件与身份</TableHead>
              <TableHead>扩展点 / 协议</TableHead>
              <TableHead>来源 / 运行方式</TableHead>
              <TableHead>状态与门禁</TableHead>
              <TableHead>能力与资源摘要</TableHead>
              <TableHead>开关</TableHead>
              <TableHead className="text-right">操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {filteredGovernance.map((entry) => (
              <GovernanceTableRow
                key={entry.uid}
                entry={entry}
                deployerStatus={deployerStatus}
                sshTarget={sshTargetMap.get(entry.primaryId)?.target ?? null}
                removalJob={
                  entry.extensionPoint === "inference"
                    ? (removalJobsByInstallation?.get(entry.primaryId) ?? null)
                    : null
                }
                recheckingRemoval={Boolean(
                  recheckingRemovalId &&
                  removalJobsByInstallation?.get(entry.primaryId)?.id === recheckingRemovalId,
                )}
                updateStatus={
                  entry.extensionPoint === "inference"
                    ? (updateStatusByInstallationId?.get(entry.primaryId) ?? null)
                    : null
                }
                updatingInstance={updatingInstallationId === entry.primaryId}
                runnerOwnsContainer={
                  (entry.extensionPoint === "inference" &&
                    (entry.runtimeKind === "container" || entry.runtimeKind === "uv_venv") &&
                    sshTargetMap.has(entry.primaryId)) ||
                  (Boolean(deployerStatus?.available) &&
                    entry.extensionPoint === "inference" &&
                    (entry.runtimeKind === "container" || entry.runtimeKind === "uv_venv") &&
                    ownedContainerIds.has(entry.primaryId))
                }
                onOpenDetail={() => onOpenDetail(entry.uid)}
                onOpenUpdateDetail={
                  onOpenUpdateDetail ? () => onOpenUpdateDetail(entry.uid) : undefined
                }
                onQuickUpdate={onQuickUpdateEntry ? () => onQuickUpdateEntry(entry) : undefined}
                onToggle={(checked) => onToggleEntry(entry, checked)}
                onContainerAction={(action) => onContainerAction(entry, action)}
                onSshManageAction={(op) => onSshManageAction(entry, op)}
                onRequestConfirm={(kind) => onRequestConfirm(entry, kind)}
                onRecheckRemoval={onRecheckRemoval}
                onQuiesce={() => onQuiesce(entry)}
              />
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}

function GovernanceTableRow({
  entry,
  deployerStatus,
  sshTarget,
  removalJob,
  recheckingRemoval,
  updateStatus,
  updatingInstance,
  runnerOwnsContainer,
  onOpenDetail,
  onOpenUpdateDetail,
  onQuickUpdate,
  onToggle,
  onContainerAction,
  onSshManageAction,
  onRequestConfirm,
  onRecheckRemoval,
  onQuiesce,
}: {
  entry: InstalledPluginEntry;
  deployerStatus: PluginDeployerStatusOut | null;
  sshTarget: PluginSshTargetOut | null;
  removalJob: PluginRemovalJobOut | null;
  recheckingRemoval: boolean;
  updateStatus: PluginInstallationUpdateStatusOut | null;
  updatingInstance: boolean;
  runnerOwnsContainer: boolean;
  onOpenDetail: () => void;
  onOpenUpdateDetail?: () => void;
  onQuickUpdate?: () => void;
  onToggle: (checked: boolean) => void;
  onContainerAction: (action: ManagedContainerActionKind) => void;
  onSshManageAction: (operation: SshManageOperation) => void;
  onRequestConfirm: (kind: GovernanceConfirmKind) => void;
  onRecheckRemoval?: (jobId: string) => void;
  onQuiesce: () => void;
}): ReactNode {
  const statusMeta = STATUS_BADGE_META[entry.rawStatus];
  const isRetired = entry.rawStatus === "retired";
  const isActive = entry.rawStatus === "active" || entry.rawStatus === "enabled";
  const isRemoving =
    removalJob !== null &&
    (removalJob.status === "queued" ||
      removalJob.status === "draining" ||
      removalJob.status === "removing");
  const isRemovalUncertain = removalJob?.status === "uncertain";
  const recovery =
    isRemoving || isRemovalUncertain
      ? null
      : resolveInferenceRecoveryPresentation(entry, deployerStatus);
  const isInferenceContainer =
    entry.extensionPoint === "inference" &&
    (entry.runtimeKind === "container" || entry.runtimeKind === "uv_venv");
  const isUvManaged = entry.runtimeKind === "uv_venv";
  const blockedByRequiredDep =
    isActive && entry.extensionPoint === "format_adapter" && !entry.canDisable;

  const orgNotifNeedsConfig =
    entry.extensionPoint === "notification_channel" &&
    entry.raw.mode === "builtin_org" &&
    (!entry.raw.has_config || Boolean(entry.raw.needs_reauth));

  const canEnableInWeb =
    !isRetired &&
    !isActive &&
    !isInferenceContainer &&
    !orgNotifNeedsConfig &&
    (entry.extensionPoint !== "trainer" ||
      entry.rawStatus === "qualified" ||
      entry.rawStatus === "disabled");

  const assetGateReady =
    isUvManaged || (entry.extensionPoint === "inference" && Boolean(entry.assetApproved));

  const canEnableContainer =
    isInferenceContainer &&
    runnerOwnsContainer &&
    entry.rawStatus === "disabled" &&
    assetGateReady &&
    !sshTarget?.pending_start_job_id;

  const canRestartManaged =
    isInferenceContainer &&
    runnerOwnsContainer &&
    (isActive || (entry.rawStatus === "disabled" && assetGateReady));

  const canTurnOff =
    isActive && !blockedByRequiredDep && (!isInferenceContainer || runnerOwnsContainer);
  const canTurnOn = canEnableInWeb || canEnableContainer;
  const switchDisabled = isRetired || isRemoving || (isActive ? !canTurnOff : !canTurnOn);

  const switchTitle = isRetired
    ? "已退役实例不可开关"
    : isActive
      ? blockedByRequiredDep
        ? (entry.disableBlockerReason ?? "平台能力依赖此格式，不可停用")
        : canTurnOff
          ? `关闭：${entry.displayName}`
          : isUvManaged
            ? "请连接宿主机部署器停止该受管推理进程"
            : "请连接宿主机部署器或使用 CLI 停止该推理容器"
      : canTurnOn
        ? `开启：${entry.displayName}`
        : entry.extensionPoint === "trainer" && entry.rawStatus === "registered"
          ? "需先完成执行器自动试训核验"
          : orgNotifNeedsConfig
            ? entry.extensionPoint === "notification_channel" && entry.raw.needs_reauth
              ? "组织应用凭据需要重新授权，请进入详情更新并验证"
              : "请先进入详情填写并保存组织应用凭据"
            : isInferenceContainer && !assetGateReady
              ? "需先审批模型权重资产清单"
              : isUvManaged
                ? "宿主机部署器未在线或未纳管该受管推理进程"
                : "宿主机部署器未在线或未纳管该推理容器";

  const needsTrainerQualify =
    entry.extensionPoint === "trainer" && entry.rawStatus === "registered";

  const isUpdatingJob = isPluginUpdateJobActive(updateStatus);
  const isPendingInspectionUpdate = isPluginUpdateJobPendingInspection(updateStatus);
  const updateTargetVersion = formatUpdateTargetVersion(updateStatus);
  const canDirectUpdate = canOneClickUpdateDirectly(updateStatus, isInferenceGpuEntry(entry));

  const cliCommand = isInferenceContainer ? `yoao plugins status ${entry.primaryId}` : null;

  return (
    <TableRow>
      <TableCell>
        <div className="flex min-w-0 max-w-[280px] items-center gap-2">
          <PluginBrandMark category={entry.extensionPoint} iconSrc={entry.iconUrl} size="sm" />
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <button
                type="button"
                onClick={onOpenDetail}
                className="min-w-0 truncate border-0 bg-transparent p-0 text-left text-sm font-medium text-foreground hover:underline"
              >
                {entry.displayName}
              </button>
              <CopyValueButton
                value={entry.primaryId}
                kind="id"
                label={`复制实例主键：${entry.displayName}`}
              />
            </div>
            <div className="min-w-0 break-all font-mono text-xs text-muted-foreground">
              {entry.pluginId} · v{entry.version} · r{entry.revision}
            </div>
          </div>
        </div>
      </TableCell>

      <TableCell>
        <div className="flex flex-col gap-0.5">
          <span className="text-sm text-foreground">
            {EXTENSION_POINT_LABELS[entry.extensionPoint]}
          </span>
          <span className="font-mono text-xs text-muted-foreground">{entry.protocolVersion}</span>
        </div>
      </TableCell>

      <TableCell>
        <div className="flex flex-col gap-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant={entry.sourceTier === "official" ? "accent" : "outline"}>
              {formatSourceTierBadgeLabel(entry.sourceTier)}
            </Badge>
            <Badge variant="default">{RUNTIME_KIND_LABELS[entry.runtimeKind]}</Badge>
            {sshTarget && <Badge variant="outline">SSH 远程受管</Badge>}
          </div>
          {sshTarget && (
            <span className="font-mono text-xs text-muted-foreground">
              {sshTarget.ssh_host}:{sshTarget.host_port}
            </span>
          )}
        </div>
      </TableCell>

      <TableCell>
        <div className="flex flex-wrap items-center gap-1">
          {isRemoving ? (
            <Badge variant="warning" dot>
              正在移除
            </Badge>
          ) : isRemovalUncertain ? (
            <Badge variant="warning" dot>
              移除待核对
            </Badge>
          ) : (
            <Badge variant={statusMeta.variant} dot={statusMeta.dot}>
              {statusMeta.label}
            </Badge>
          )}
          {recovery && (
            <Badge variant={recovery.desiredState === "running" ? "accent" : "outline"}>
              {recovery.desiredLabel}
            </Badge>
          )}
          {recovery?.recoveryLabel && (
            <Badge variant={recovery.recoveryVariant}>{recovery.recoveryLabel}</Badge>
          )}
          {entry.attentionBadge && !isRemoving && (
            <Badge variant={entry.attentionBadge.variant}>{entry.attentionBadge.label}</Badge>
          )}
          {!isRetired && !isRemoving && isUpdatingJob ? (
            <Badge variant="accent">
              <Spinner className="size-2.5" />
              更新中
            </Badge>
          ) : !isRetired && !isRemoving && isPendingInspectionUpdate ? (
            <Badge variant="warning">
              <ArrowUpCircle size={11} aria-hidden="true" />
              更新待核查
            </Badge>
          ) : !isRetired && !isRemoving && updateStatus?.update_available ? (
            <Badge variant={updateStatus.compatible ? "accent" : "warning"}>
              <ArrowUpCircle size={11} aria-hidden="true" />
              可更新
              {updateTargetVersion && <span className="font-mono">{updateTargetVersion}</span>}
            </Badge>
          ) : null}
        </div>
        {recovery?.recoveryDetail && (
          <span className="text-xs text-muted-foreground">{recovery.recoveryDetail}</span>
        )}
      </TableCell>

      <TableCell>
        <div className="flex flex-col gap-1">
          <span className="text-xs tabular-nums text-foreground">{entry.gateSummary}</span>
          {entry.extensionPoint === "format_adapter" &&
            !entry.canDisable &&
            entry.disableBlockerReason && (
              <span className="text-xs text-muted-foreground">{entry.disableBlockerReason}</span>
            )}
          {cliCommand && !isActive && !isRetired && !runnerOwnsContainer && (
            <div className="inline-flex items-center gap-1 text-xs text-muted-foreground">
              <span>容器激活请执行 CLI</span>
              <CopyValueButton
                value={cliCommand}
                kind="id"
                label={`复制容器运维命令：${entry.displayName}`}
              />
            </div>
          )}
        </div>
      </TableCell>

      <TableCell>
        <div className="inline-flex items-center gap-2">
          <Switch
            size="sm"
            checked={isActive}
            disabled={switchDisabled}
            aria-label={`开关：${entry.displayName}`}
            title={switchTitle}
            onCheckedChange={onToggle}
          />
          <span className="text-xs text-muted-foreground">
            {blockedByRequiredDep ? "不可停用" : isActive ? "已开启" : "已关闭"}
          </span>
        </div>
      </TableCell>

      <TableCell className="text-right">
        <div className="flex items-center justify-end gap-1.5">
          {!isRetired &&
            !isRemoving &&
            (isUpdatingJob || isPendingInspectionUpdate || updateStatus?.update_available) && (
              <Button
                type="button"
                size="xs"
                variant={canDirectUpdate && !isUpdatingJob ? "primary" : "default"}
                disabled={updatingInstance || isUpdatingJob}
                aria-label={`${
                  updatingInstance || isUpdatingJob
                    ? "更新中"
                    : isPendingInspectionUpdate
                      ? "核查更新"
                      : canDirectUpdate
                        ? "一键更新"
                        : updateStatus?.can_platform_update
                          ? "更新"
                          : "查看更新"
                }：${entry.displayName}`}
                onClick={() => {
                  if (canDirectUpdate && onQuickUpdate) {
                    onQuickUpdate();
                  } else if (onOpenUpdateDetail) {
                    onOpenUpdateDetail();
                  } else {
                    onOpenDetail();
                  }
                }}
              >
                {updatingInstance || isUpdatingJob ? (
                  <Spinner className="size-3" />
                ) : (
                  <ArrowUpCircle size={12} aria-hidden="true" />
                )}
                {updatingInstance || isUpdatingJob
                  ? "更新中…"
                  : isPendingInspectionUpdate
                    ? "核查更新"
                    : canDirectUpdate
                      ? "一键更新"
                      : updateStatus?.can_platform_update
                        ? "更新"
                        : "查看更新"}
              </Button>
            )}

          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-label={`详情：${entry.displayName}`}
            onClick={onOpenDetail}
          >
            详情
          </Button>

          {needsTrainerQualify && (
            <Button
              type="button"
              size="xs"
              variant="default"
              aria-label={`核验资格：${entry.displayName}`}
              onClick={onOpenDetail}
            >
              核验资格
            </Button>
          )}

          {isRemovalUncertain && removalJob && onRecheckRemoval && (
            <Button
              type="button"
              size="xs"
              variant="primary"
              disabled={recheckingRemoval}
              onClick={() => onRecheckRemoval(removalJob.id)}
            >
              {recheckingRemoval ? "核对中…" : "继续核对"}
            </Button>
          )}

          {!isRetired && !isRemoving && (
            <DropdownMenu>
              <DropdownMenuTrigger
                aria-label={`更多操作：${entry.displayName}`}
                className="inline-flex size-6 items-center justify-center rounded-md border border-transparent bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <Icon name="more" size={14} />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onClick={onOpenDetail}>
                  {entry.extensionPoint === "format_adapter"
                    ? "查看详情与契约"
                    : "查看清单与只读探活"}
                </DropdownMenuItem>
                {isInferenceContainer && runnerOwnsContainer && sshTarget ? (
                  <>
                    <DropdownMenuItem onClick={() => onSshManageAction("logs")}>
                      查看运行日志
                    </DropdownMenuItem>
                    {sshTarget.pending_start_job_id && (
                      <>
                        <DropdownMenuItem onClick={() => onSshManageAction("recover")}>
                          恢复并启用远程实例
                        </DropdownMenuItem>
                        {entry.rawStatus === "disabled" && (
                          <DropdownMenuItem onClick={() => onSshManageAction("stop")}>
                            停止未决远程实例
                          </DropdownMenuItem>
                        )}
                      </>
                    )}
                    {canRestartManaged && !sshTarget.pending_start_job_id && (
                      <DropdownMenuItem onClick={() => onSshManageAction("restart")}>
                        {isActive ? "重启远程实例" : "启动远程实例"}
                      </DropdownMenuItem>
                    )}
                  </>
                ) : (
                  <>
                    {isInferenceContainer && runnerOwnsContainer && (
                      <DropdownMenuItem
                        onClick={() => onContainerAction("logs_inference_container")}
                      >
                        {isUvManaged ? "查看运行日志" : "查看容器日志"}
                      </DropdownMenuItem>
                    )}
                    {canRestartManaged && (
                      <DropdownMenuItem
                        onClick={() => onContainerAction("start_inference_container")}
                      >
                        {isActive
                          ? isUvManaged
                            ? "重启受管进程"
                            : "重启受管容器"
                          : isUvManaged
                            ? "启动受管进程"
                            : "启动受管容器"}
                      </DropdownMenuItem>
                    )}
                  </>
                )}
                {entry.extensionPoint === "inference" &&
                  entry.runtimeKind === "direct" &&
                  entry.rawStatus === "disabled" && (
                    <DropdownMenuItem onClick={onQuiesce}>执行在途请求排空</DropdownMenuItem>
                  )}
                <DropdownMenuSeparator />
                {isInferenceContainer && runnerOwnsContainer && sshTarget ? (
                  <DropdownMenuItem
                    className="text-status-danger"
                    onClick={() => onSshManageAction("uninstall")}
                  >
                    卸载远程实例
                  </DropdownMenuItem>
                ) : entry.extensionPoint === "inference" && isInferenceContainer ? (
                  <DropdownMenuItem
                    className="text-status-danger"
                    onClick={() => onRequestConfirm("uninstall")}
                  >
                    卸载
                  </DropdownMenuItem>
                ) : entry.extensionPoint === "inference" && entry.runtimeKind === "direct" ? (
                  <DropdownMenuItem
                    className="text-status-danger"
                    onClick={() => onRequestConfirm("disconnect")}
                  >
                    断开
                  </DropdownMenuItem>
                ) : entry.rawStatus === "prepared" ? (
                  <DropdownMenuItem
                    className="text-status-danger"
                    onClick={() => onRequestConfirm("cancel_prepared")}
                  >
                    取消预留占位
                  </DropdownMenuItem>
                ) : !isActive &&
                  !isInferenceContainer &&
                  entry.extensionPoint !== "notification_channel" ? (
                  <DropdownMenuItem
                    className="text-status-danger"
                    onClick={() => onRequestConfirm("retire")}
                  >
                    {entry.extensionPoint === "format_adapter" ? "永久退役" : "永久退役并清除凭据"}
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </TableCell>
    </TableRow>
  );
}
