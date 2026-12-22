import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { AlertCircle, RefreshCw } from "lucide-react";

import { adminFormatAdaptersApi, type FormatAdapterPluginRecord } from "@/api/adminFormatAdapters";
import { ApiError } from "@/api/client";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/shadcn/ui/alert-dialog";
import { Button } from "@/components/shadcn/ui/button";
import { Switch } from "@/components/shadcn/ui/switch";
import { Badge } from "@/components/ui/Badge";
import { CopyableError } from "@/components/ui/CopyableError";
import { InfoHint } from "@/components/ui/InfoHint";
import { useToastStore } from "@/components/ui/Toast";
import {
  BuiltinFormatVariants,
  FormatMediaBadges,
} from "@/pages/PluginMarket/BuiltinFormatVariants";
import {
  ADMIN_FORMAT_ADAPTERS_QUERY_KEY,
  BUILTIN_CAPABILITY_LABELS,
  MANAGEABLE_PLUGIN_INSTANCES_QUERY_KEY,
  PLUGIN_CATALOG_STATUS_QUERY_KEY,
} from "@/pages/PluginMarket/pluginMarketTypes";

export function isBuiltinFormatRecord(record: FormatAdapterPluginRecord): boolean {
  return record.source_tier === "builtin" || record.mode === "builtin";
}

export function matchesBuiltinFormatRecord(
  record: FormatAdapterPluginRecord,
  rawQuery: string,
): boolean {
  const needle = rawQuery.trim().toLocaleLowerCase();
  if (!needle) return true;
  const hay = [
    record.display_name,
    record.format_id,
    record.description ?? "",
    ...(record.media_types ?? []),
    ...(record.capabilities ?? []),
    ...(record.required_by ?? []),
    record.disable_blocker_reason ?? "",
    ...(record.variants ?? []).flatMap((v) => [v.format_id, v.label, ...v.media_types]),
  ]
    .join(" ")
    .toLocaleLowerCase();
  return hay.includes(needle);
}

export interface BuiltinFormatGovernanceSectionProps {
  records: readonly FormatAdapterPluginRecord[];
  isLoading: boolean;
  isError: boolean;
  errorMessage?: string | null;
  onRefetch: () => void;
  headingId?: string;
}

export function BuiltinFormatGovernanceSection({
  records,
  isLoading,
  isError,
  errorMessage,
  onRefetch,
  headingId = "builtin-format-governance-heading",
}: BuiltinFormatGovernanceSectionProps): ReactNode {
  const queryClient = useQueryClient();
  const pushToast = useToastStore((s) => s.push);
  const [pendingFormatId, setPendingFormatId] = useState<string | null>(null);
  const [confirmDisableTarget, setConfirmDisableTarget] =
    useState<FormatAdapterPluginRecord | null>(null);

  const invalidateAfterMutation = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ADMIN_FORMAT_ADAPTERS_QUERY_KEY }),
      queryClient.invalidateQueries({ queryKey: PLUGIN_CATALOG_STATUS_QUERY_KEY }),
      queryClient.invalidateQueries({ queryKey: MANAGEABLE_PLUGIN_INSTANCES_QUERY_KEY }),
      queryClient.invalidateQueries({
        predicate: (query) => query.queryKey.includes("formats"),
      }),
    ]);
  };

  const runTransition = async (
    target: FormatAdapterPluginRecord,
    action: "activate" | "disable",
  ) => {
    setPendingFormatId(target.format_id);
    try {
      if (action === "activate") {
        await adminFormatAdaptersApi.activate(target.format_id, target.revision);
      } else {
        await adminFormatAdaptersApi.disable(target.format_id, target.revision);
      }
      await invalidateAfterMutation();
      pushToast({
        msg:
          action === "activate"
            ? `已启用内置格式「${target.display_name}」`
            : `已停用内置格式「${target.display_name}」`,
        kind: "success",
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        const detailObj =
          err.detailRaw && typeof err.detailRaw === "object"
            ? (err.detailRaw as { error_code?: unknown; message?: unknown })
            : null;
        if (detailObj?.error_code === "builtin_format_required") {
          pushToast({
            msg:
              typeof detailObj.message === "string" && detailObj.message
                ? detailObj.message
                : "平台能力依赖此内置格式，不可停用。",
            kind: "warning",
          });
          return;
        }
        onRefetch();
        pushToast({
          msg: "内置格式状态或修订版本已被更新，已刷新最新状态，请确认后重试。",
          kind: "warning",
        });
        return;
      }
      pushToast({
        msg: err instanceof Error ? err.message : "内置格式状态更新失败，请稍后重试",
        kind: "error",
      });
    } finally {
      setPendingFormatId(null);
    }
  };

  const handleToggle = (record: FormatAdapterPluginRecord, nextChecked: boolean) => {
    if (pendingFormatId !== null) return;
    if (!nextChecked) {
      if (record.can_disable === false) return;
      setConfirmDisableTarget(record);
      return;
    }
    void runTransition(record, "activate");
  };

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border pb-3">
        <div className="flex flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id={headingId} className="m-0 text-sm font-semibold text-foreground">
              内置数据格式
            </h2>
            <span className="font-sans text-xs tabular-nums text-muted-foreground">
              {records.length}
            </span>
            <InfoHint
              kind="help"
              label="查看内置数据格式治理说明"
              content="内置格式由平台进程内直接提供，无需部署。切换开关会即时生效，与上方批量保存表单互不干扰；受在线学习等能力依赖的格式不可停用。"
            />
          </div>
          <p className="m-0 text-xs text-muted-foreground">
            控制各项目导入向导、预测导入与导出选择器中显示的内置格式；外部格式插件请前往插件市场管理。
          </p>
        </div>

        <Link
          to="/plugins?cat=format_adapter"
          className="text-xs font-medium text-foreground underline underline-offset-2 hover:text-primary"
        >
          前往插件市场管理外部格式插件
        </Link>
      </div>

      {isLoading ? (
        <div
          role="status"
          className="py-(--sc-pad-empty-y) text-center text-sm text-muted-foreground"
        >
          正在加载内置数据格式…
        </div>
      ) : isError ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-status-danger/40 bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-sm text-foreground"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <AlertCircle aria-hidden="true" className="size-4 shrink-0 text-status-danger" />
            <CopyableError message={errorMessage ?? "无法读取内置数据格式列表"} />
          </div>
          <Button type="button" size="sm" variant="outline" onClick={onRefetch}>
            <RefreshCw aria-hidden="true" className="size-3.5" />
            重试
          </Button>
        </div>
      ) : records.length === 0 ? (
        <div className="py-(--sc-pad-empty-y) text-center text-xs text-muted-foreground">
          暂无匹配的内置数据格式。
        </div>
      ) : (
        <div className="divide-y divide-border">
          {records.map((record) => {
            const isActive = record.status === "active";
            const canDisable = record.can_disable !== false;
            const requiredBy = record.required_by ?? [];
            const blockerReason =
              record.disable_blocker_reason ??
              (canDisable ? null : "平台能力依赖此内置格式，不可停用");
            const isLocked = isActive && !canDisable;
            const isBusy = pendingFormatId === record.format_id;
            const capabilityLabels = record.capabilities.map(
              (cap) => BUILTIN_CAPABILITY_LABELS[cap] ?? cap,
            );
            const switchTitle = isLocked
              ? (blockerReason ?? "平台能力依赖此内置格式，不可停用")
              : isActive
                ? `停用：${record.display_name}`
                : `启用：${record.display_name}`;

            return (
              <div
                key={record.format_id}
                className="grid grid-cols-1 items-start gap-x-8 gap-y-3 py-4 md:grid-cols-[minmax(0,1fr)_auto]"
              >
                <div className="flex min-w-0 flex-col gap-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium text-foreground">
                      {record.display_name}
                    </span>
                    <code className="font-mono text-xs text-muted-foreground">
                      {record.format_id}
                    </code>
                    {isActive ? (
                      <Badge variant="success" dot>
                        {canDisable ? "已启用" : "平台必需"}
                      </Badge>
                    ) : (
                      <Badge variant="warning" dot>
                        已停用
                      </Badge>
                    )}
                    {record.media_types.length > 0 && (
                      <FormatMediaBadges mediaTypes={record.media_types} />
                    )}
                    {capabilityLabels.length > 0 && (
                      <Badge variant="outline">{capabilityLabels.join(" / ")}</Badge>
                    )}
                  </div>

                  {record.description && (
                    <p className="m-0 max-w-prose text-xs text-muted-foreground">
                      {record.description}
                    </p>
                  )}

                  {(requiredBy.length > 0 || blockerReason) && (
                    <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                      {blockerReason && <span>{blockerReason}</span>}
                      {requiredBy.map((dep) => (
                        <Badge key={dep} variant="outline" className="font-mono">
                          {dep}
                        </Badge>
                      ))}
                    </div>
                  )}

                  {record.variants && record.variants.length > 0 && (
                    <div className="pt-1">
                      <BuiltinFormatVariants variants={record.variants} />
                    </div>
                  )}
                </div>

                <div className="flex items-center justify-between gap-3 pt-0.5 md:justify-end">
                  <span className="text-xs text-muted-foreground">
                    {isBusy ? "更新中…" : isLocked ? "不可停用" : isActive ? "已启用" : "已停用"}
                  </span>
                  <Switch
                    checked={isActive}
                    disabled={isLocked || pendingFormatId !== null}
                    aria-label={`开关：${record.display_name}`}
                    title={switchTitle}
                    onCheckedChange={(checked) => handleToggle(record, checked)}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}

      <AlertDialog
        open={confirmDisableTarget !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmDisableTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              确认停用内置格式「{confirmDisableTarget?.display_name ?? ""}」？
            </AlertDialogTitle>
            <AlertDialogDescription>
              停用后该内置格式将立即从项目导入向导、预测导入与导出格式列表中隐藏，且拒绝新的导入导出请求；所有已落库的历史标注保持完整可读，随时可在此重新启用。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={(event) => {
                event.preventDefault();
                const target = confirmDisableTarget;
                setConfirmDisableTarget(null);
                if (target) void runTransition(target, "disable");
              }}
            >
              确认停用
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
