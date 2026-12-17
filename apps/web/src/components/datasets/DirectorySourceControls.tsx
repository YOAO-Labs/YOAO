import { useId, useState } from "react";
import type { DatasetSourceOut, SourceLifecycleImpact } from "@/api/generated/types.gen";
import { datasetSourcesApi as api } from "@/api/datasetSources";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { NativeSelect } from "@/components/ui/NativeSelect";
import { useSessionGuard } from "@/hooks/useSessionGuard";
import { useVerifiedImage } from "@/hooks/useVerifiedImage";
import { formatDateTimeZh } from "@/pages/Datasets/datasetPresentation";
import { cachePolicyLabels } from "@/utils/cachePolicy";
import { DirectorySourceRules } from "./DirectorySourceRules";

export function DirectorySourceControls({
  source,
  act,
}: {
  source: DatasetSourceOut;
  act: (work: (current: () => boolean) => Promise<unknown>) => Promise<void>;
}) {
  const hint = useId();
  const selectId = useId();
  const capture = useSessionGuard();
  const [cache, setCache] = useState(source.cache_policy);
  const [impact, setImpact] = useState<SourceLifecycleImpact | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (work: (current: () => boolean) => Promise<unknown>) => {
    const current = capture();
    setBusy(true);
    try {
      await act(work);
    } finally {
      if (current()) setBusy(false);
    }
  };

  return (
    <section aria-label="来源缓存与生命周期设置" className="space-y-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold">缓存与生命周期</h3>
        <Badge variant="outline">
          {source.ownership_mode === "reference" ? "原地引用" : "托管复制"}
        </Badge>
        <Badge
          variant={source.unregistered_at ? "default" : source.enabled ? "success" : "warning"}
          dot
        >
          {source.unregistered_at ? "已注销（保留历史）" : source.enabled ? "已启用" : "已停用"}
        </Badge>
      </div>

      {!source.unregistered_at && (
        <div className="flex flex-wrap items-end gap-3">
          <div className="space-y-1.5">
            <label htmlFor={selectId} className="block text-xs font-medium text-muted-foreground">
              来源缓存策略
            </label>
            <NativeSelect
              id={selectId}
              size="sm"
              aria-label="来源缓存策略"
              aria-describedby={hint}
              value={cache}
              onChange={(e) => setCache(e.target.value as typeof cache)}
            >
              {Object.entries(cachePolicyLabels).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </NativeSelect>
          </div>
          <Button
            size="sm"
            disabled={busy || cache === source.cache_policy}
            onClick={() =>
              void run(() =>
                api.update(source.id, {
                  expected_revision: source.config_revision,
                  cache_policy: cache,
                }),
              )
            }
          >
            保存缓存策略
          </Button>
          <Button
            size="sm"
            variant="danger"
            disabled={busy}
            onClick={() =>
              void run(async (current) => {
                const result = await api.impact(source.id);
                if (current()) setImpact(result);
              })
            }
          >
            停用或注销来源
          </Button>
        </div>
      )}

      <p id={hint} className="text-xs leading-relaxed text-muted-foreground">
        当前生效：{cachePolicyLabels[source.effective_cache_policy ?? source.cache_policy]}
        ；位置上限：{cachePolicyLabels[source.location_cache_policy ?? "preview"]}
        。来源请求不能提高位置额度。变更后需重新扫描与预检；旧缓存逐步回收，来源原件和标注保留。
      </p>

      {impact && !source.unregistered_at && (
        <div
          role="region"
          aria-label="来源操作影响"
          className="space-y-2.5 border-s-2 border-status-danger bg-status-danger-soft px-3 py-2.5 text-xs"
        >
          <p className="font-medium text-foreground tabular-nums">
            关联样本 {impact.item_count} · 项目 {impact.project_count} · 任务 {impact.task_count} ·
            标注记录 {impact.annotation_count} · 活动尝试 {impact.active_attempt_count}
          </p>
          <p className="text-muted-foreground tabular-nums">
            本来源已存预览 {impact.preview_count} 个 / {impact.preview_bytes} 字节，观测于{" "}
            {formatDateTimeZh(impact.measured_at)}。
          </p>
          <p className="leading-relaxed text-muted-foreground">
            停用或注销会终止活动尝试，原地引用停止新读和标注；托管原图继续可用。保留样本、任务和标注，不修改外部文件。注销不可恢复；停用可恢复。
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              size="xs"
              disabled={busy}
              onClick={() =>
                void run(async (current) => {
                  await api.lifecycle(source.id, {
                    action: source.enabled ? "pause" : "enable",
                    expected_revision: impact.expected_revision,
                    impact_proof: impact.proof,
                  });
                  if (current()) setImpact(null);
                })
              }
            >
              {source.enabled ? "确认停用来源" : "确认恢复来源"}
            </Button>
            <Button
              size="xs"
              variant="danger"
              disabled={busy}
              onClick={() =>
                void run(async (current) => {
                  await api.lifecycle(source.id, {
                    action: "unregister",
                    expected_revision: impact.expected_revision,
                    impact_proof: impact.proof,
                  });
                  if (current()) setImpact(null);
                })
              }
            >
              确认注销来源（不可恢复）
            </Button>
            <Button size="xs" variant="ghost" onClick={() => setImpact(null)}>
              关闭影响预览
            </Button>
          </div>
        </div>
      )}

      <DirectorySourceRules source={source} act={act} />
    </section>
  );
}

function CachedImage({ sourceId, digest }: { sourceId: string; digest: string }) {
  const image = useVerifiedImage(`/dataset-sources/${sourceId}/entries/${digest}/preview`);
  return (
    <div className="mt-2 space-y-2 border-s-2 border-border ps-3">
      <p className="text-xs text-muted-foreground">
        已登记内容的只读缓存预览，不能用于标注或证明原图在线。
      </p>
      {image.url ? (
        <img
          src={image.url}
          alt="目录只读缓存预览"
          className="max-h-40 max-w-full rounded-md bg-muted object-contain outline-1 -outline-offset-1 outline-black/10 dark:outline-white/10"
        />
      ) : (
        <p role="status" className="text-xs text-muted-foreground">
          {image.error ?? "正在读取预览…"}
        </p>
      )}
      <Button size="xs" variant="ghost" onClick={image.retry}>
        重读缓存预览
      </Button>
    </div>
  );
}

export function DirectoryCachedPreview({ sourceId, digest }: { sourceId: string; digest: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="xs" variant="ghost" onClick={() => setOpen(!open)}>
        {open ? "关闭缓存预览" : "只读缓存预览"}
      </Button>
      {open && <CachedImage sourceId={sourceId} digest={digest} />}
    </>
  );
}
