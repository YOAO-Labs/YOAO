import { useCallback, useMemo, useRef, useState } from "react";
import type { DatasetSourceOut, SourceRulesImpact } from "@/api/generated/types.gen";
import { datasetSourcesApi as api } from "@/api/datasetSources";
import { Button } from "@/components/ui/Button";
import { InfoHint } from "@/components/ui/InfoHint";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import { listStyles } from "@/components/ui/listStyles";
import { useSessionGuard } from "@/hooks/useSessionGuard";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";

const labels = {
  within_scope: "仍在扫描范围",
  leaving_scope: "将移出扫描范围",
  entering_scope: "将重新纳入范围",
  outside_scope: "仍在扫描范围外",
};

interface ImpactState {
  meta: SourceRulesImpact;
  items: SourceRulesImpact["items"];
  nextCursor: string | null;
  hasMore: boolean;
  total: number | null;
}

export function DirectorySourceRules({
  source,
  act,
}: {
  source: DatasetSourceOut;
  act: (work: (current: () => boolean) => Promise<unknown>) => Promise<void>;
}) {
  const capture = useSessionGuard();
  const [recursive, setRecursive] = useState(source.recursive);
  const [include, setInclude] = useState([...source.include_globs]);
  const [exclude, setExclude] = useState(
    source.exclude_globs?.length ? [...source.exclude_globs] : [""],
  );
  const [impact, setImpact] = useState<ImpactState | null>(null);
  const [reviewed, setReviewed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState(false);
  const rules = useMemo(
    () => ({
      expected_revision: source.config_revision,
      recursive,
      include_globs: include.filter((value) => value.length > 0),
      exclude_globs: exclude.filter((value) => value.length > 0),
    }),
    [exclude, include, recursive, source.config_revision],
  );
  const reset = () => {
    setImpact(null);
    setReviewed(false);
    setLoadMoreError(false);
  };
  const run = async (work: (current: () => boolean) => Promise<unknown>) => {
    const current = capture();
    setBusy(true);
    try {
      await act(work);
    } finally {
      if (current()) setBusy(false);
    }
  };
  const preview = () =>
    void run(async (current) => {
      const result = await api.previewRules(source.id, rules);
      if (current()) {
        setImpact({
          meta: result,
          items: result.items,
          nextCursor: result.next_cursor ?? null,
          hasMore: Boolean(result.has_more && result.next_cursor),
          total: result.total ?? null,
        });
        setReviewed(false);
        setLoadMoreError(false);
      }
    });
  const loadMore = useCallback(async () => {
    if (!impact?.hasMore || !impact.nextCursor || busy || loadingMore) return;
    const current = capture();
    const cursor = impact.nextCursor;
    const expectedProof = impact.meta.proof;
    setLoadingMore(true);
    setLoadMoreError(false);
    try {
      const result = await api.previewRules(source.id, rules, { cursor });
      if (!current()) return;
      if (result.proof !== expectedProof) {
        setImpact({
          meta: result,
          items: result.items,
          nextCursor: result.next_cursor ?? null,
          hasMore: Boolean(result.has_more && result.next_cursor),
          total: result.total ?? null,
        });
        setReviewed(false);
      } else {
        setImpact((prev) => {
          if (!prev || prev.meta.proof !== expectedProof) return prev;
          const seen = new Set(prev.items.map((item) => item.path_digest));
          const merged = [
            ...prev.items,
            ...result.items.filter((item) => !seen.has(item.path_digest)),
          ];
          return {
            meta: prev.meta,
            items: merged,
            nextCursor: result.next_cursor ?? null,
            hasMore: Boolean(result.has_more && result.next_cursor),
            total: prev.total ?? result.total ?? null,
          };
        });
      }
    } catch {
      if (current()) setLoadMoreError(true);
    } finally {
      if (current()) setLoadingMore(false);
    }
  }, [impact, busy, loadingMore, capture, source.id, rules]);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const { sentinelRef, handleVisibleRange, triggerNextPage } = useVirtualInfiniteList({
    itemCount: impact?.items.length ?? 0,
    estimateSize: 40,
    hasNextPage: Boolean(impact?.hasMore),
    isFetchingNextPage: loadingMore,
    isFetchNextPageError: loadMoreError,
    fetchNextPage: loadMore,
    resetKey: impact?.meta.proof ?? "",
    scrollElementRef: scrollRef,
    enabled: Boolean(impact && !busy),
  });
  if (source.unregistered_at) return null;
  return (
    <section aria-label="扫描规则变更" className="space-y-3 border-t border-border pt-4">
      <div className="flex items-center gap-1.5">
        <h4 className="text-sm font-semibold">调整扫描规则</h4>
        <InfoHint
          kind="help"
          label="查看扫描规则变更说明"
          content="只改变后续扫描范围。保存前核对已接纳路径影响；不会删除样本、任务或标注，扩大范围后新增文件数需要重新扫描确定。"
        />
      </div>
      <div className="space-y-3">
        <label className="inline-flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={recursive}
            disabled={busy}
            onChange={(e) => {
              setRecursive(e.target.checked);
              reset();
            }}
          />
          规则包含子目录
        </label>
        <div className="grid gap-4 sm:grid-cols-2">
          <PatternFields
            label="匹配规则"
            values={include}
            onChange={(values) => {
              setInclude(values);
              reset();
            }}
            busy={busy}
          />
          <PatternFields
            label="排除规则"
            values={exclude}
            onChange={(values) => {
              setExclude(values);
              reset();
            }}
            busy={busy}
          />
        </div>
        <div>
          <Button size="sm" disabled={busy || !rules.include_globs.length} onClick={preview}>
            预览规则影响
          </Button>
        </div>
      </div>

      {impact && (
        <div
          role="region"
          aria-label="扫描规则影响预览"
          className="space-y-3 border-t border-border pt-3"
        >
          <p className="text-xs tabular-nums text-muted-foreground">
            仅评估已接纳路径 {impact.total ?? impact.items.length} 条；仍在范围{" "}
            {impact.meta.counts.within_scope ?? 0}，将移出 {impact.meta.counts.leaving_scope ?? 0}
            ，重新纳入 {impact.meta.counts.entering_scope ?? 0}，仍在范围外{" "}
            {impact.meta.counts.outside_scope ?? 0}。活动尝试 {impact.meta.active_attempt_count}。
          </p>
          <VirtualTableViewport
            items={impact.items}
            getItemKey={(i) => i.path_digest}
            columnCount={2}
            estimateSize={40}
            className="max-h-72 overflow-x-auto border-t border-border"
            tableClassName={listStyles.table}
            scrollElementRef={scrollRef}
            sentinelRef={sentinelRef}
            onVisibleRangeChange={handleVisibleRange}
            header={
              <tr>
                <th scope="col">已接纳相对路径</th>
                <th scope="col">规则影响</th>
              </tr>
            }
            renderRow={(i) => (
              <tr key={i.path_digest}>
                <td className="break-all font-mono text-xs">{i.relative_path}</td>
                <td>{labels[i.impact]}</td>
              </tr>
            )}
            footer={
              <VirtualListFooter
                loadedCount={impact.items.length}
                total={impact.total}
                hasNextPage={impact.hasMore}
                isFetchingNextPage={loadingMore}
                isFetchNextPageError={loadMoreError}
                onRetryNextPage={() => void loadMore()}
                onLoadMore={triggerNextPage}
                loadMoreLabel="加载更多规则影响"
              />
            }
          />
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={reviewed}
                disabled={busy}
                onChange={(e) => setReviewed(e.target.checked)}
              />
              已核对影响，保存后重新扫描、预检并重新启用周期计划
            </label>
            <Button
              size="sm"
              variant="primary"
              disabled={busy || !reviewed || impact.meta.active_attempt_count > 0}
              onClick={() =>
                void run(async (current) => {
                  await api.applyRules(source.id, { ...rules, impact_proof: impact.meta.proof });
                  if (current()) reset();
                })
              }
            >
              确认保存扫描规则
            </Button>
          </div>
          {impact.meta.active_attempt_count > 0 && (
            <p className="text-xs text-status-caution">
              请先结束或取消活动扫描、登记，再重新预览。
            </p>
          )}
        </div>
      )}
    </section>
  );
}

function PatternFields({
  label,
  values,
  onChange,
  busy,
}: {
  label: string;
  values: string[];
  onChange: (values: string[]) => void;
  busy: boolean;
}) {
  return (
    <fieldset className="min-w-0 space-y-2 border-0 p-0">
      <legend className="text-xs font-medium text-muted-foreground">
        {label}（每框一条，保留逗号与空格）
      </legend>
      <div className="space-y-1.5">
        {values.map((value, index) => (
          <div key={index} className="flex items-center gap-1.5">
            <textarea
              aria-label={`新的${label} ${index + 1}`}
              rows={1}
              className="h-(--sc-ctrl-h-sm) min-w-0 flex-1 resize-none rounded-md border border-input bg-card px-(--sc-ctrl-px-sm) py-1.5 text-sm leading-none text-foreground"
              value={value}
              disabled={busy}
              onChange={(event) =>
                onChange(values.map((current, i) => (i === index ? event.target.value : current)))
              }
            />
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() => onChange(values.filter((_, i) => i !== index))}
            >
              移除
            </Button>
          </div>
        ))}
      </div>
      <Button
        type="button"
        size="xs"
        variant="ghost"
        disabled={busy || values.length >= 20}
        onClick={() => onChange([...values, ""])}
      >
        新增{label}
      </Button>
    </fieldset>
  );
}
