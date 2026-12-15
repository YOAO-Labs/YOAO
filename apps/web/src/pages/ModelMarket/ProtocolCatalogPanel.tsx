import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useProtocolCapabilities, type ProtocolTask } from "@/api/mlCapabilities";
import { useModelCatalog } from "@/api/modelCatalog";
import { FilterCombobox, type FilterComboboxOption } from "@/components/filters/FilterCombobox";
import { FilterPanel } from "@/components/filters/FilterPanel";
import { FilterTrigger } from "@/components/filters/FilterTrigger";
import { SearchInput } from "@/components/ui/SearchInput";
import { listStyles } from "@/components/ui/listStyles";
import { VirtualListViewport } from "@/components/ui/VirtualListViewport";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { InfoHint } from "@/components/ui/InfoHint";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from "@/components/shadcn/ui/sheet";

export function ProtocolCatalogPanel() {
  const protocol = useProtocolCapabilities();
  const models = useModelCatalog({ limit: 1 });
  const [search, setSearch] = useSearchParams();
  const [detail, setDetail] = useState<ProtocolTask | null>(null);
  const [filterOpen, setFilterOpen] = useState(false);
  const opener = useRef<HTMLButtonElement | null>(null);
  const q = search.get("protocol_q") ?? "";
  const task = search.get("protocol_task") ?? "";
  const taskOptions = useMemo<FilterComboboxOption[]>(
    () => (protocol.data?.tasks ?? []).map((item) => ({ value: item.id, label: item.label })),
    [protocol.data?.tasks],
  );
  const tasks =
    protocol.data?.tasks.filter(
      (item) =>
        (!task || item.id === task) &&
        `${item.label} ${item.id} ${item.summary} ${item.typical_models.join(" ")}`
          .toLowerCase()
          .includes(q.trim().toLowerCase()),
    ) ?? [];
  const modelUrl = (id: string) => `/model-market?model_task=${encodeURIComponent(id)}`;
  function update(key: string, value: string) {
    setSearch(
      (current) => {
        const next = new URLSearchParams(current);
        if (value) next.set(key, value);
        else next.delete(key);
        return next;
      },
      { replace: true },
    );
  }
  function inputs(item: ProtocolTask) {
    return item.default_modalities.map(
      (id) => protocol.data?.modalities.find((m) => m.id === id)?.label ?? id,
    );
  }
  function outputs(item: ProtocolTask) {
    return item.default_geometry.map(
      (id) => protocol.data?.geometries.find((g) => g.id === id)?.label ?? id,
    );
  }
  return (
    <section aria-label="协议能力目录" className={`${listStyles.pane} gap-3`}>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <SearchInput
          ariaLabel="搜索协议能力"
          placeholder="任务名称、协议标识或参考模型"
          value={q}
          onChange={(value) => update("protocol_q", value)}
          width={280}
        />
        <FilterPanel
          open={filterOpen}
          onOpenChange={setFilterOpen}
          trigger={<FilterTrigger count={task ? 1 : 0} />}
          title="筛选协议能力"
          className="w-72"
        >
          <FilterCombobox
            label="任务"
            placeholder="全部任务"
            options={taskOptions}
            value={task || null}
            emptyValue=""
            onValueChange={(next) => update("protocol_task", next ?? "")}
            className="w-full"
          />
        </FilterPanel>
      </div>
      {protocol.isPending && (
        <p
          role="status"
          className="py-(--sc-pad-empty-y) text-center text-sm text-muted-foreground"
        >
          正在读取协议能力…
        </p>
      )}
      {protocol.isError && (
        <div role="alert" className="rounded-md border border-border p-4">
          <p className="mb-2 text-sm">协议能力读取失败</p>
          <Button size="sm" onClick={() => void protocol.refetch()}>
            重试
          </Button>
        </div>
      )}
      {protocol.isSuccess && (
        <>
          <div className="flex items-center gap-1 text-xs text-muted-foreground">
            <span>共 {tasks.length} 类任务</span>
            <InfoHint
              kind="help"
              label="查看目录统计口径"
              content="目录数量按具体规格与版本统计，实际可用状态以模型目录为准。"
            />
          </div>
          {!tasks.length ? (
            <div className={listStyles.surface}>
              <div
                aria-hidden="true"
                className="hidden gap-4 bg-muted px-4 py-3 text-xs text-muted-foreground md:grid md:grid-cols-12"
              >
                <span className="col-span-5">任务与用途</span>
                <span className="col-span-2">适用输入</span>
                <span className="col-span-3">标注输出</span>
                <span className="col-span-2">目录与协议</span>
              </div>
              <p className="px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center text-sm text-muted-foreground">
                没有匹配的协议能力。
              </p>
            </div>
          ) : (
            <VirtualListViewport
              items={tasks}
              getItemKey={(item) => item.id}
              estimateSize={108}
              ariaLabel="协议能力列表"
              className={`${listStyles.surface} ${listStyles.viewport}`}
              header={
                <div
                  aria-hidden="true"
                  className="sticky top-0 z-local-1 hidden gap-4 bg-muted px-4 py-3 text-xs text-muted-foreground md:grid md:grid-cols-12"
                >
                  <span className="col-span-5">任务与用途</span>
                  <span className="col-span-2">适用输入</span>
                  <span className="col-span-3">标注输出</span>
                  <span className="col-span-2">目录与协议</span>
                </div>
              }
            >
              {(item) => (
                <article className={`${listStyles.row} grid gap-3 md:grid-cols-12 md:gap-4`}>
                  <div className="min-w-0 md:col-span-5">
                    <h2 className="text-sm font-semibold">
                      {item.label}
                      <span className="ml-2 font-mono text-xs font-normal text-muted-foreground">
                        {item.id}
                      </span>
                    </h2>
                    <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                      {item.summary}
                    </p>
                  </div>
                  <div className="md:col-span-2">
                    <span className="mb-1.5 block text-xs text-muted-foreground md:hidden">
                      适用输入
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {inputs(item).map((label) => (
                        <Badge key={label}>{label}</Badge>
                      ))}
                    </div>
                  </div>
                  <div className="md:col-span-3">
                    <span className="mb-1.5 block text-xs text-muted-foreground md:hidden">
                      标注输出
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {outputs(item).map((label) => (
                        <Badge key={label} variant="outline">
                          {label}
                        </Badge>
                      ))}
                    </div>
                    {!item.default_geometry.length && (
                      <p className="text-xs text-muted-foreground">由具体模型声明</p>
                    )}
                  </div>
                  <div className="flex flex-wrap items-start gap-x-4 gap-y-2 text-xs md:col-span-2 md:flex-col">
                    <Link
                      className="text-foreground underline decoration-border-strong underline-offset-2 hover:decoration-foreground"
                      to={modelUrl(item.id)}
                    >
                      查看模型{models.data ? `（${models.data.task_counts?.[item.id] ?? 0}）` : ""}
                    </Link>
                    <button
                      type="button"
                      className="text-foreground underline decoration-border-strong underline-offset-2 hover:decoration-foreground"
                      onClick={(event) => {
                        opener.current = event.currentTarget;
                        setDetail(item);
                      }}
                    >
                      查看协议
                    </button>
                    {!models.data && (
                      <span className="text-muted-foreground">
                        {models.isError ? "目录数量暂不可用" : "数量读取中…"}
                      </span>
                    )}
                  </div>
                </article>
              )}
            </VirtualListViewport>
          )}
        </>
      )}

      <Sheet
        open={!!detail}
        onOpenChange={(open) => {
          if (!open) setDetail(null);
        }}
      >
        {detail && (
          <SheetContent
            className="w-full gap-0 sm:max-w-xl"
            closeButtonLabel="关闭协议详情"
            finalFocus={() => opener.current}
          >
            <SheetHeader className="shrink-0 border-b border-border pr-10">
              <SheetTitle>{detail.label} · 协议详情</SheetTitle>
              <SheetDescription>{detail.summary}</SheetDescription>
            </SheetHeader>
            <ScrollArea className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4 text-xs">
              <dl className="grid grid-cols-2 gap-4">
                <div>
                  <dt className="mb-2 text-muted-foreground">适用输入</dt>
                  <dd>{inputs(detail).join("、") || "由具体模型声明"}</dd>
                </div>
                <div>
                  <dt className="mb-2 text-muted-foreground">标注输出</dt>
                  <dd>{outputs(detail).join("、") || "由具体模型声明"}</dd>
                </div>
              </dl>
              <section>
                <h3 className="mb-2 font-medium">参考模型</h3>
                <div className="flex flex-wrap gap-1.5">
                  {detail.typical_models.map((name) => (
                    <Badge key={name} variant="outline">
                      {name}
                    </Badge>
                  ))}
                </div>
                <p className="mt-2 text-muted-foreground">
                  用于理解任务类型，不代表已在当前平台部署。
                </p>
              </section>
              <section>
                <h3 className="mb-2 font-medium">接口与字段约定</h3>
                <p className="break-words rounded-md border border-border bg-muted/30 p-3 font-mono leading-relaxed text-muted-foreground">
                  {detail.protocol_notes}
                </p>
              </section>
              {!!detail.suggested_backends.length && (
                <section>
                  <h3 className="mb-2 font-medium">参考模型服务实现</h3>
                  <ul className="divide-y divide-border rounded-md border border-border">
                    {detail.suggested_backends.map((backend) => (
                      <li key={backend.repo_url} className="space-y-1.5 p-3">
                        <a
                          href={backend.repo_url}
                          target="_blank"
                          rel="noreferrer"
                          className="text-foreground underline decoration-border-strong underline-offset-2 hover:decoration-foreground"
                        >
                          {backend.name} ↗
                        </a>
                        <p className="leading-relaxed text-muted-foreground">{backend.summary}</p>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </ScrollArea>
            <div className="shrink-0 border-t border-border p-4 text-xs">
              <Link
                className="text-foreground underline decoration-border-strong underline-offset-2 hover:decoration-foreground"
                to={modelUrl(detail.id)}
              >
                到模型目录选择型号 →
              </Link>
            </div>
          </SheetContent>
        )}
      </Sheet>
    </section>
  );
}
