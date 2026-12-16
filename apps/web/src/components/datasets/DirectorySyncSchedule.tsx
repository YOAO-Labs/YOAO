import { useEffect, useId, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError } from "@/api/client";
import { datasetSourcesApi as api } from "@/api/datasetSources";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { InfoHint } from "@/components/ui/InfoHint";
import { NativeSelect } from "@/components/ui/NativeSelect";
import { useSessionGuard } from "@/hooks/useSessionGuard";
import { verifiedContentError } from "@/hooks/useVerifiedImage";
import type { BadgeStatusVariant } from "@/pages/Datasets/datasetPresentation";

const states: Record<string, { label: string; variant: BadgeStatusVariant }> = {
  idle: { label: "等待下次周期", variant: "success" },
  scanning: { label: "扫描中", variant: "warning" },
  preflighting: { label: "预检中", variant: "warning" },
  awaiting_review: { label: "等待核对差异", variant: "warning" },
  registering: { label: "登记中", variant: "warning" },
  blocked: { label: "已阻断，需重新核对授权或配置", variant: "danger" },
};
const errors: Record<string, string> = {
  schedule_revision_changed: "周期计划已变化，请刷新状态后重试",
  schedule_review_changed: "待核对轮次已变化，请刷新后重新查看差异",
  schedule_cycle_authority_pinned:
    "当前扫描或预检仍在执行，请先完成或取消任务，再更换执行账号或凭据",
  worker_anchor_unverified: "请先对来源执行一次只读预扫描，确认工作节点可访问",
  source_busy: "来源有手动任务，等待结束后再扫描",
  dispatch_unavailable: "派发暂不可用，检查点已保留",
  access_revoked: "执行账号权限已变化，请核对后重新启用",
  api_key_authority_revoked: "执行凭据已撤销、过期或变更，请重新启用",
  configuration_changed: "来源或位置配置已变化，请核对后重新启用",
  root_identity_changed: "存储根身份已变化，请先核对存储位置",
  cancelled_by_user: "本轮任务已取消，按间隔安排下一轮",
  run_authority_changed: "本轮任务已由其他身份接续，请核对后重新启用",
};

const inputSm =
  "h-(--sc-ctrl-h-sm) rounded-md border border-input bg-card px-(--sc-ctrl-px-sm) py-0 text-sm leading-none text-foreground";
const labelClass = "block text-xs font-medium text-muted-foreground";

function scheduleError(error: unknown): string {
  if (error instanceof ApiError && error.detailRaw && typeof error.detailRaw === "object") {
    const code = String((error.detailRaw as { code?: unknown }).code ?? "");
    if (errors[code]) return errors[code];
  }
  return verifiedContentError(error);
}

export function DirectorySyncSchedule({
  sourceId,
  owner,
  datasetId,
}: {
  sourceId: string;
  owner: string;
  datasetId: string;
}) {
  const client = useQueryClient();
  const idPrefix = useId();
  const capture = useSessionGuard();
  const [policyDraft, setPolicyDraft] = useState<"manual" | "pure_additions" | null>(null);
  const [timezoneDraft, setTimezoneDraft] = useState<string | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [reviewed, setReviewed] = useState(false);
  const query = useQuery({
    queryKey: ["source-sync-schedule", owner, sourceId],
    queryFn: ({ signal }) => api.syncSchedule(sourceId, signal),
    refetchInterval: (q) => (q.state.data?.enabled ? 5000 : false),
  });
  const row = query.data;
  const policy = policyDraft ?? row?.new_file_policy ?? "manual";
  const timezone = timezoneDraft ?? row?.timezone ?? "UTC";
  const displayTime = (date: string) => {
    try {
      return new Date(date).toLocaleString("zh-CN", {
        timeZone: row?.timezone ?? "UTC",
        hour12: false,
      });
    } catch {
      return `${new Date(date).toISOString()}（UTC，本机不支持已选时区）`;
    }
  };
  const interval = draft ?? String(row?.interval_minutes ?? 60);
  useEffect(() => {
    setReviewed(false);
  }, [row?.scan_id, row?.revision]);
  useEffect(() => {
    if (!row?.scan_id) return;
    void client.invalidateQueries({ queryKey: ["dataset-items", datasetId] });
    void client.invalidateQueries({ queryKey: ["dataset-item", datasetId] });
    void client.invalidateQueries({ queryKey: ["dataset-workbench", datasetId] });
    void client.invalidateQueries({ queryKey: ["datasets"] });
    void client.invalidateQueries({ queryKey: ["dataset", datasetId] });
    void client.invalidateQueries({ queryKey: ["dataset-scans", owner, sourceId] });
    void client.invalidateQueries({ queryKey: ["directory-registration", owner, row.scan_id] });
  }, [client, owner, sourceId, datasetId, row?.scan_id, row?.state]);

  const act = async (work: () => Promise<unknown>) => {
    const current = capture();
    setBusy(true);
    setError("");
    try {
      await work();
      if (current()) {
        setDraft(null);
        setPolicyDraft(null);
        setTimezoneDraft(null);
        setReviewed(false);
      }
    } catch (e) {
      if (current()) setError(scheduleError(e));
    } finally {
      if (current()) {
        await client.invalidateQueries({ queryKey: ["source-sync-schedule", owner, sourceId] });
        if (current()) setBusy(false);
      }
    }
  };

  const stateMeta = row
    ? row.enabled || row.state === "blocked"
      ? (states[row.state] ?? { label: row.state, variant: "outline" as const })
      : { label: "周期计划已暂停", variant: "default" as const }
    : null;

  return (
    <section aria-label="周期扫描计划" className="space-y-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-sm font-semibold">周期扫描与预检</h3>
          <InfoHint
            kind="help"
            label="查看周期扫描计划说明"
            items={[
              "按本次启用账号的当前权限自动扫描、预检；默认人工确认登记，可选仅在纯新增且无错误轮次自动登记。",
              "使用 IANA 时区名称；间隔按实际分钟计算（15–10080 分钟，1440 分钟为 24 小时），不补跑错过的周期。",
              "权限或配置变化后需重新启用；暂停只停止后续触发，已开始任务可在任务中心取消。",
            ]}
          />
          {stateMeta && (
            <Badge variant={stateMeta.variant} dot>
              {stateMeta.label}
            </Badge>
          )}
        </div>
        <Button size="xs" variant="ghost" disabled={busy} onClick={() => void query.refetch()}>
          刷新状态
        </Button>
      </div>

      {row && (
        <p role="status" className="text-xs tabular-nums text-muted-foreground">
          {row.next_run_at && row.enabled ? `下次计划 ${displayTime(row.next_run_at)} · ` : ""}
          时区 <span className="font-mono">{row.timezone}</span>
          {row.last_checked_at ? ` · 最近检查 ${displayTime(row.last_checked_at)}` : ""}
        </p>
      )}

      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1.5">
          <label htmlFor={`${idPrefix}-interval`} className={labelClass}>
            间隔（分钟）
          </label>
          <input
            id={`${idPrefix}-interval`}
            aria-label="周期扫描间隔（分钟）"
            type="number"
            min={15}
            max={10080}
            className={`${inputSm} w-28 tabular-nums`}
            value={interval}
            onChange={(e) => setDraft(e.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <label htmlFor={`${idPrefix}-policy`} className={labelClass}>
            新增接纳策略
          </label>
          <NativeSelect
            id={`${idPrefix}-policy`}
            size="sm"
            aria-label="新增接纳策略"
            aria-describedby={`${idPrefix}-policy-hint`}
            value={policy}
            onChange={(e) => setPolicyDraft(e.target.value as typeof policy)}
          >
            <option value="manual">人工确认</option>
            <option value="pure_additions">纯新增轮次自动登记</option>
          </NativeSelect>
        </div>
        <div className="space-y-1.5">
          <label htmlFor={`${idPrefix}-tz`} className={labelClass}>
            显示时区
          </label>
          <input
            id={`${idPrefix}-tz`}
            aria-label="周期计划时区"
            className={`${inputSm} w-44 font-mono`}
            value={timezone}
            onChange={(e) => setTimezoneDraft(e.target.value)}
            placeholder="Asia/Shanghai"
          />
        </div>
        <Button
          size="sm"
          disabled={
            query.isPending ||
            !!query.error ||
            busy ||
            !Number.isInteger(Number(interval)) ||
            Number(interval) < 15 ||
            Number(interval) > 10080
          }
          onClick={() =>
            void act(() =>
              api.configureSync(sourceId, {
                expected_revision: row?.revision ?? 0,
                enabled: true,
                interval_minutes: Number(interval),
                new_file_policy: policy,
                timezone,
              }),
            )
          }
        >
          {row?.enabled ? "保存周期计划" : "启用周期扫描"}
        </Button>
        {row?.enabled && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() =>
              void act(() =>
                api.configureSync(sourceId, {
                  expected_revision: row.revision,
                  enabled: false,
                  interval_minutes: row.interval_minutes,
                  new_file_policy: row.new_file_policy,
                  timezone: row.timezone,
                }),
              )
            }
          >
            暂停周期扫描
          </Button>
        )}
      </div>

      <p id={`${idPrefix}-policy-hint`} className="text-xs leading-relaxed text-muted-foreground">
        默认由人工核对差异；自动登记仅适用于纯新增且无错误的轮次。
      </p>

      {row?.last_error && (
        <p className="text-xs text-status-caution">
          {errors[row.last_error] ?? "周期检查暂未完成，请稍后刷新或查看后台任务"}
        </p>
      )}
      {row?.enabled && row.state === "awaiting_review" && row.scan_id && (
        <div className="flex flex-wrap items-center gap-3 border-s-2 border-status-caution bg-status-caution-soft px-3 py-2 text-xs">
          <label className="flex items-center gap-2 text-foreground">
            <input
              type="checkbox"
              checked={reviewed}
              onChange={(e) => setReviewed(e.target.checked)}
            />
            已核对本轮差异，跳过时不登记任何样本
          </label>
          <Button
            size="xs"
            disabled={busy || !reviewed}
            onClick={() =>
              void act(() =>
                api.continueSync(sourceId, {
                  expected_revision: row.revision,
                  scan_id: row.scan_id!,
                }),
              )
            }
          >
            跳过本轮差异，继续周期
          </Button>
        </div>
      )}
      {(error || query.error) && (
        <p role="alert" className="text-xs text-status-danger">
          {error || scheduleError(query.error)}
        </p>
      )}
    </section>
  );
}
