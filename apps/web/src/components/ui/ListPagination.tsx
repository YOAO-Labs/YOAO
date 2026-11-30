import {
  Pagination,
  PaginationEllipsis,
  PaginationItem,
  PaginationLink,
  PaginationList,
  PaginationNext,
  PaginationPrevious,
} from "@ui-sdk/react/pagination";
import { Button } from "@/components/ui/Button";
import { cn } from "@/lib/utils";

export const LIST_PAGE_SIZES = [10, 20, 50, 100] as const;
export const DEFAULT_LIST_PAGE_SIZE = 20;

export function listPageSize(value: unknown, fallback = DEFAULT_LIST_PAGE_SIZE) {
  const size = Number(value);
  return (LIST_PAGE_SIZES as readonly number[]).includes(size) ? size : fallback;
}

export interface ListPaginationProps {
  label: string;
  page: number;
  pageSize: number;
  total?: number;
  count?: number;
  hasNext?: boolean;
  loading?: boolean;
  onPageChange: (page: number) => void;
  onPageSizeChange: (pageSize: number) => void;
  previousLabel?: string;
  nextLabel?: string;
  pageSizeLabel?: string;
  className?: string;
}

export function ListPagination({
  label,
  page,
  pageSize,
  total,
  count,
  hasNext,
  loading = false,
  onPageChange,
  onPageSizeChange,
  previousLabel,
  nextLabel,
  pageSizeLabel,
  className,
}: ListPaginationProps) {
  const pages = total == null ? undefined : Math.max(1, Math.ceil(total / pageSize));
  const showTotal = total != null && !(loading && total === 0);
  const canNext = hasNext ?? (pages != null && page + 1 < pages);
  const sizes = Array.from(new Set<number>([...LIST_PAGE_SIZES, pageSize])).sort((a, b) => a - b);
  const showNumbered = hasNext === undefined && showTotal && pages != null && pages > 1;
  const pageCount = Math.max(pages ?? 1, canNext ? page + 2 : page + 1);

  return (
    <Pagination
      data-slot="list-pagination"
      aria-label={`${label}分页`}
      aria-busy={loading}
      page={Math.min(Math.max(1, page + 1), pageCount)}
      pageCount={pageCount}
      disabled={loading}
      onPageChange={(nextPage) => {
        if (loading) return;
        onPageChange(nextPage - 1);
      }}
      className={cn(
        "flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-3 px-3 py-3 text-xs text-muted-foreground sm:px-4",
        className,
      )}
    >
      <span role="status" className="tabular-nums">
        {showTotal ? `共 ${total} 条 · 第 ${page + 1} / ${pages} 页` : `第 ${page + 1} 页`}
        {total == null && count != null && ` · 本页 ${count} 条`}
        {loading && <span className="ml-2">正在加载…</span>}
      </span>
      <div className="flex flex-wrap items-center gap-2">
        <label className="mr-1 flex items-center gap-1.5 whitespace-nowrap">
          每页
          <select
            aria-label={pageSizeLabel ?? `每页${label}数`}
            value={pageSize}
            disabled={loading}
            onChange={(event) => onPageSizeChange(Number(event.target.value))}
            className="h-7 min-w-14 rounded-md border border-border bg-background px-2 text-xs tabular-nums text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
          >
            {sizes.map((size) => (
              <option key={size} value={size}>
                {size}
              </option>
            ))}
          </select>
          行
        </label>
        <PaginationList className="m-0 flex list-none flex-wrap items-center gap-1 p-0">
          {({ items }) => (
            <>
              <PaginationItem>
                <PaginationPrevious
                  aria-label={previousLabel}
                  render={(props) => (
                    <Button {...props} type="button" size="xs" disabled={loading || page <= 0}>
                      上一页
                    </Button>
                  )}
                />
              </PaginationItem>
              {showNumbered &&
                items.map((item) => (
                  <PaginationItem key={item}>
                    {typeof item === "number" ? (
                      <PaginationLink
                        page={item}
                        className="inline-flex h-6 min-w-6 cursor-pointer items-center justify-center rounded-sm border border-transparent px-1.5 text-xs tabular-nums text-muted-foreground hover:bg-accent hover:text-foreground data-current:border-border data-current:bg-muted data-current:font-semibold data-current:text-foreground data-disabled:pointer-events-none data-disabled:opacity-50"
                      />
                    ) : (
                      <PaginationEllipsis className="px-1 text-xs text-muted-foreground" />
                    )}
                  </PaginationItem>
                ))}
              <PaginationItem>
                <PaginationNext
                  aria-label={nextLabel}
                  render={(props) => (
                    <Button {...props} type="button" size="xs" disabled={loading || !canNext}>
                      下一页
                    </Button>
                  )}
                />
              </PaginationItem>
            </>
          )}
        </PaginationList>
      </div>
    </Pagination>
  );
}
