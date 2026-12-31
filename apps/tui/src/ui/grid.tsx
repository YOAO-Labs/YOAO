import { computed, effect, signal, Text, untracked, View, type WheelEvent } from "nsh";
import { Button, type DataTableCellClass, type DataTableColumn } from "nsh/base";
import { accent, heading, muted } from "./table.ts";
import { padEndCells, padStartCells } from "./visuals.ts";

export type TableModel = {
  columns: DataTableColumn[];
  cells: DataTableCellClass[];
  data: Record<string, string | number>[];
  more: boolean;
};

function formatCell(
  text: string,
  widthPx: number | null | undefined,
  align?: "start" | "center" | "end",
) {
  const cols = Math.max(2, Math.floor(Number(widthPx ?? 80) / 8) - 1);
  return align === "end" ? `${padStartCells(text, cols)} ` : `${padEndCells(text, cols)} `;
}

export function RowTable(props: {
  model: () => TableModel;
  selectedRow: () => number;
  visibleRows: () => number;
  empty: () => string;
  sortable: () => boolean;
  disabled: () => boolean;
  onSort: () => void;
  onRowPress: (row: number, clicks: number, mark: boolean) => void;
  onWheel: (event: WheelEvent) => void;
}) {
  const scrollTop = signal(0);
  let lastClickRow = -1;
  let lastClickAt = 0;

  effect(() => {
    const row = props.selectedRow();
    const total = props.model().data.length;
    const capacity = Math.max(1, props.visibleRows());
    const maxStart = Math.max(0, total - capacity);
    let top = Math.min(untracked(scrollTop), maxStart);
    if (row < top) top = row;
    else if (row >= top + capacity) top = Math.min(maxStart, row - capacity + 1);
    if (top !== untracked(scrollTop)) scrollTop.set(Math.max(0, top));
  });

  const cellClassMap = computed(() => {
    const map = new Map<string, string>();
    for (const entry of props.model().cells) {
      map.set(`${entry.row}:${entry.column}`, entry.class);
    }
    return map;
  });

  const visibleSlice = computed(() => {
    const data = props.model().data;
    const capacity = Math.max(1, props.visibleRows());
    const start = Math.max(0, Math.min(scrollTop(), Math.max(0, data.length - capacity)));
    return data.slice(start, start + capacity).map((values, i) => ({
      rowIndex: start + i,
      values,
    }));
  });

  function clickRow(rowIndex: number, mark: boolean) {
    if (props.disabled()) return;
    if (mark) {
      lastClickRow = -1;
      props.onRowPress(rowIndex, 1, true);
      return;
    }
    const now = Date.now();
    const clicks = lastClickRow === rowIndex && now - lastClickAt < 450 ? 2 : 1;
    lastClickRow = clicks === 2 ? -1 : rowIndex;
    lastClickAt = now;
    props.onRowPress(rowIndex, clicks, false);
  }

  return (
    <View class="flex-1 flex-col" onWheel={props.onWheel}>
      <View class="flex-row">
        <Text class={muted}> </Text>
        <Each of={props.model().columns} key="index">
          {(col) => (
            <Button
              class={props.sortable() && col().key !== "_mark" ? "hover:bg-cyan-950" : ""}
              focusable={false}
              disabled={!props.sortable() || col().key === "_mark" || props.disabled()}
              accessibilityLabel={col().title ?? col().key}
              onPress={props.onSort}
            >
              <Text class="font-semibold text-cyan-400" style={{ numberOfLines: 1 }}>
                {formatCell(col().title ?? col().key, col().width, col().align)}
              </Text>
            </Button>
          )}
        </Each>
      </View>
      <If
        when={props.model().data.length > 0}
        else={
          <View class="flex-1 items-center justify-center">
            <Text class={muted}>{props.empty()}</Text>
          </View>
        }
      >
        <View class="flex-1 flex-col">
          <Each of={visibleSlice()} key="index">
            {(item) => {
              const isSelected = () => item().rowIndex === props.selectedRow();
              return (
                <Button
                  class={isSelected() ? "flex-row bg-cyan-950" : "flex-row hover:bg-cyan-950/60"}
                  focusable={false}
                  disabled={props.disabled()}
                  selected={isSelected()}
                  accessibilityLabel={`第 ${item().rowIndex + 1} 行`}
                  onPress={() => clickRow(item().rowIndex, false)}
                >
                  <View class="flex-1 flex-row">
                    <Text class={isSelected() ? heading : muted}>{isSelected() ? "▎" : " "}</Text>
                    <Each of={props.model().columns} key="index">
                      {(col, colIdx) => {
                        const raw = () => String(item().values[col().key] ?? "—");
                        const formatted = () => formatCell(raw(), col().width, col().align);
                        const cellColor = () =>
                          cellClassMap().get(`${item().rowIndex}:${colIdx()}`) ?? "";
                        const textClass = () =>
                          cellColor()
                            ? isSelected()
                              ? `${cellColor()} font-semibold`
                              : cellColor()
                            : isSelected()
                              ? "text-foreground font-semibold"
                              : "";
                        return (
                          <If
                            when={col().key === "_mark"}
                            else={
                              <Text class={textClass()} style={{ numberOfLines: 1 }}>
                                {formatted()}
                              </Text>
                            }
                          >
                            <Button
                              class="hover:bg-cyan-900"
                              focusable={false}
                              disabled={props.disabled()}
                              accessibilityLabel="勾选任务"
                              onPress={() => clickRow(item().rowIndex, true)}
                            >
                              <Text class={cellColor() || accent} style={{ numberOfLines: 1 }}>
                                {formatted()}
                              </Text>
                            </Button>
                          </If>
                        );
                      }}
                    </Each>
                  </View>
                </Button>
              );
            }}
          </Each>
        </View>
      </If>
    </View>
  );
}
