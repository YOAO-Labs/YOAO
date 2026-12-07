export const listStyles = {
  page: "flex h-full min-w-0 flex-col",
  pane: "flex min-h-0 min-w-0 flex-1 flex-col",
  selectionHost:
    "relative flex min-h-0 min-w-0 flex-1 flex-col [&~[data-list-pagination]]:pr-16 [&~footer_[data-list-pagination]]:pr-16",
  viewport:
    "min-h-24 min-w-0 flex-1 overflow-auto overscroll-contain [&~[data-list-pagination]]:pr-16 [&~footer_[data-list-pagination]]:pr-16",
  selectionViewportPadding: "pb-16",
  surface: "overflow-hidden rounded-xl border border-border bg-card",
  scroll: "overflow-x-auto",
  numericCell: "whitespace-nowrap text-end tabular-nums",
  stickyHeader: "sticky top-0 z-local-1 bg-muted",
  table:
    "w-full border-collapse text-left text-sm [&_th]:h-9 [&_th]:whitespace-nowrap [&_thead_th]:bg-muted/50 [&_th]:px-3 [&_th]:py-2 [&_th]:text-xs [&_th]:font-medium [&_th]:text-muted-foreground [&_td]:px-3 [&_td]:py-2.5 [&_td]:align-middle [&_tbody>tr]:border-b [&_tbody>tr]:border-border [&_tbody>tr]:transition-colors [&_tbody>tr:last-child]:border-b-0 [&_tbody>tr:hover]:bg-muted/40 [&_tbody>tr:is([data-selected=true],[data-state=selected],[aria-selected=true])]:bg-selected [&_tbody>tr:is([data-selected=true],[data-state=selected],[aria-selected=true]):hover]:bg-selected",
  row: "border-b border-border px-3 py-2.5 transition-colors last:border-b-0 hover:bg-muted/40 data-[selected=true]:bg-selected data-[selected=true]:hover:bg-selected sm:px-4",
  header:
    "border-b border-border bg-muted/50 px-3 py-2 text-xs font-medium text-muted-foreground sm:px-4",
  empty: "px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center text-sm text-muted-foreground",
} as const;
