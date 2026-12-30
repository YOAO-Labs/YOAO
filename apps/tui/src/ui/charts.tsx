import { Text, View } from "nsh";
import { Button, Progress } from "nsh/base";
import { Area, Bar, Cell, Grid, Line, Pie, Plot, PlotAxis } from "nsh/base/plot";
import type { ChartSpec, KpiCard, PageVisual, Tone } from "../features/visual.ts";
import { plain } from "../runtime/session.ts";
import { accent, danger, heading, muted, warning } from "./table.ts";
import {
  barBlocks,
  donutSlices,
  formatCompact,
  heatmapSummary,
  normalizeLineData,
  padEndCells,
  truncateCells,
  type RowVisual,
  type VisualBudget,
} from "./visuals.ts";

const positive = "text-emerald-400";

export function toneText(tone: Tone = "default") {
  switch (tone) {
    case "accent":
      return accent;
    case "positive":
      return positive;
    case "warning":
      return warning;
    case "danger":
      return danger;
    case "muted":
      return muted;
    default:
      return "text-foreground";
  }
}

function toneFill(tone: Tone = "accent") {
  switch (tone) {
    case "positive":
      return "fill-emerald-400";
    case "warning":
      return "fill-amber-400";
    case "danger":
      return "fill-red-400";
    case "muted":
      return "fill-muted-foreground";
    default:
      return "fill-cyan-400";
  }
}

function toneStroke(tone: Tone = "accent") {
  switch (tone) {
    case "positive":
      return "stroke-emerald-400";
    case "warning":
      return "stroke-amber-400";
    case "danger":
      return "stroke-red-400";
    case "muted":
      return "stroke-muted-foreground";
    default:
      return "stroke-cyan-400";
  }
}

function toneAreaFill(tone: Tone = "accent") {
  switch (tone) {
    case "positive":
      return "fill-emerald-500/25";
    case "warning":
      return "fill-amber-500/25";
    case "danger":
      return "fill-red-500/25";
    default:
      return "fill-cyan-500/25";
  }
}

function toneBarBg(tone: Tone = "accent") {
  switch (tone) {
    case "positive":
      return "bg-emerald-400";
    case "warning":
      return "bg-amber-400";
    case "danger":
      return "bg-red-400";
    case "muted":
      return "bg-muted-foreground";
    default:
      return "bg-cyan-400";
  }
}

const paletteTones: Tone[] = ["accent", "positive", "warning", "danger", "muted"];

function InlineProgress(props: { value: number; tone?: Tone }) {
  return (
    <Progress
      value={Math.max(0, Math.min(100, props.value))}
      class="w-full"
      style={{ height: 16 }}
      trackClass="bg-muted/40"
      indicatorClass={toneBarBg(props.tone)}
    />
  );
}

function KpiItemCard(props: { card: KpiCard }) {
  return (
    <View class="flex-1 flex-col border border-border rounded-lg px-2">
      <View class="flex-row">
        <Text class={`${muted} flex-1`} style={{ numberOfLines: 1 }}>
          {plain(props.card.label)}
        </Text>
        <If when={props.card.progress !== undefined}>
          <Text class={toneText(props.card.tone)}>{`${props.card.progress}%`}</Text>
        </If>
      </View>
      <View class="flex-row">
        <Text class={`${toneText(props.card.tone)} font-semibold`} style={{ numberOfLines: 1 }}>
          {plain(props.card.value)}
        </Text>
        <If when={!!props.card.detail}>
          <Text class={`${muted} flex-1`} style={{ numberOfLines: 1 }}>
            {`  ${plain(props.card.detail ?? "")}`}
          </Text>
        </If>
      </View>
      <If when={props.card.progress !== undefined}>
        <InlineProgress value={props.card.progress ?? 0} tone={props.card.tone} />
      </If>
    </View>
  );
}

function KpiStrip(props: { kpis: () => KpiCard[]; budget: () => VisualBudget }) {
  const rows = () => {
    const list = props.kpis();
    const cols = Math.max(1, props.budget().kpiColumns);
    const out: KpiCard[][] = [];
    for (let i = 0; i < list.length; i += cols) out.push(list.slice(i, i + cols));
    return out;
  };
  return (
    <If when={props.budget().showKpis && props.kpis().length > 0}>
      <If
        when={props.budget().kpiMode === "strip"}
        else={
          <View class="flex-col">
            <Each of={rows()}>
              {(row) => (
                <View class="flex-row gap-2">
                  <Each of={row()}>{(card) => <KpiItemCard card={card()} />}</Each>
                </View>
              )}
            </Each>
          </View>
        }
      >
        <View class="flex-row flex-wrap px-2">
          <Each of={props.kpis()}>
            {(item, i) => (
              <View class="flex-row">
                <If when={i() > 0}>
                  <Text class={muted}>{"  │  "}</Text>
                </If>
                <Text class={muted}>{`${plain(item().label)} `}</Text>
                <Text class={`${toneText(item().tone)} font-semibold`}>{plain(item().value)}</Text>
              </View>
            )}
          </Each>
        </View>
      </If>
    </If>
  );
}

function LineChartBody(props: {
  spec: Extract<ChartSpec, { kind: "line" }>;
  plotRows: () => number;
}) {
  const parsed = () => normalizeLineData(props.spec.series);
  const plotHeight = () => Math.max(4, props.plotRows() - 1) * 16;
  const tickValues = () => {
    const labels = parsed().labels;
    const maxXLabels = Math.min(5, labels.length);
    const step = Math.max(1, Math.ceil(labels.length / Math.max(1, maxXLabels)));
    return labels
      .map((_, i) => i)
      .filter((i) => i === 0 || i === labels.length - 1 || i % step === 0);
  };

  return (
    <View class="flex-col">
      <View class="flex-row flex-wrap">
        <Each of={parsed().summaries}>
          {(s, idx) => (
            <View class="flex-row">
              <If when={idx() > 0}>
                <Text class={muted}>{"   "}</Text>
              </If>
              <Text class={toneText(s().tone)}>{"━ "}</Text>
              <Text>{plain(s().name)}</Text>
              <If when={s().latest !== null}>
                <Text class={`${toneText(s().tone)} font-semibold`}>
                  {` ${formatCompact(s().latest!)}${props.spec.unit ? props.spec.unit : ""}`}
                </Text>
              </If>
            </View>
          )}
        </Each>
      </View>
      <View style={{ paddingLeft: 48, paddingBottom: 16 }}>
        <Plot data={parsed().rows} interactive={false} style={{ height: plotHeight() }}>
          <Grid class="stroke-border" ticks={3} />
          <Each of={parsed().summaries}>
            {(s) => (
              <If
                when={s().area}
                else={<Line y={s().key} curve="natural" class={toneStroke(s().tone)} />}
              >
                <Area
                  y1={s().key}
                  curve="natural"
                  class={`${toneAreaFill(s().tone)} ${toneStroke(s().tone)}`}
                />
              </If>
            )}
          </Each>
          <PlotAxis placement="left" ticks={3} format={(v) => formatCompact(v)} class={muted} />
          <PlotAxis
            placement="bottom"
            tickValues={tickValues()}
            format={(i) => parsed().labels[Math.round(i)] ?? ""}
            class={muted}
          />
        </Plot>
      </View>
    </View>
  );
}

function VerticalBarBody(props: {
  spec: Extract<ChartSpec, { kind: "bar" }>;
  plotRows: () => number;
}) {
  const items = () => props.spec.items.slice(0, 10);
  const peak = () => items().reduce((m, item) => (item.value > m.value ? item : m), items()[0]);
  const plotHeight = () => Math.max(4, props.plotRows() - 1) * 16;
  return (
    <View class="flex-col">
      <If when={peak()}>
        {(p) => (
          <Text class={muted} style={{ numberOfLines: 1 }}>
            {`峰值 ${plain(p().label)} ${formatCompact(p().value)}${props.spec.unit ?? ""}  ·  共 ${items().length} 项`}
          </Text>
        )}
      </If>
      <View style={{ paddingLeft: 48, paddingBottom: 16 }}>
        <Plot
          data={items()}
          xScale={{ type: "band", paddingInner: 0.28, paddingOuter: 0.12 }}
          interactive={false}
          style={{ height: plotHeight() }}
        >
          <Grid class="stroke-border" ticks={3} />
          <Bar value="value" class={toneFill(items()[0]?.tone ?? "accent")} />
          <PlotAxis placement="left" ticks={3} format={(v) => formatCompact(v)} class={muted} />
          <PlotAxis
            placement="bottom"
            format={(i) => truncateCells(items()[Math.round(i)]?.label ?? "", 7)}
            class={muted}
          />
        </Plot>
      </View>
    </View>
  );
}

function HorizontalBarBody(props: {
  spec: Extract<ChartSpec, { kind: "hbar" }>;
  plotRows: () => number;
  cardCols: () => number;
}) {
  const items = () =>
    props.spec.items.slice(0, Math.max(3, Math.min(props.spec.items.length, props.plotRows())));
  const maxVal = () => Math.max(1, ...items().map((item) => item.value));
  const labelWidth = () => Math.min(16, Math.max(8, Math.floor(props.cardCols() * 0.28)));
  const barWidth = () => Math.max(6, props.cardCols() - labelWidth() - 17);

  return (
    <View class="flex-col">
      <Each of={items()}>
        {(item, idx) => {
          const tone = () => item().tone ?? paletteTones[idx() % paletteTones.length];
          const bars = () => barBlocks(item().value / maxVal(), barWidth());
          const right = () => `${formatCompact(item().value)}${props.spec.unit ?? ""}`;
          return (
            <View class="flex-row">
              <Text
                style={{ numberOfLines: 1 }}
              >{`${padEndCells(item().label, labelWidth())} `}</Text>
              <Text class={toneText(tone())}>{bars().filled}</Text>
              <Text class={muted}>{bars().empty}</Text>
              <Text class={`${toneText(tone())} font-semibold`}>{` ${right()}`}</Text>
              <If when={!!item().detail && props.cardCols() >= 48}>
                <Text class={muted} style={{ numberOfLines: 1 }}>
                  {` ${truncateCells(item().detail ?? "", 10)}`}
                </Text>
              </If>
            </View>
          );
        }}
      </Each>
    </View>
  );
}

function DonutChartBody(props: {
  spec: Extract<ChartSpec, { kind: "donut" }>;
  plotRows: () => number;
  cardCols: () => number;
}) {
  const summary = () => donutSlices(props.spec.items, Math.min(6, Math.max(3, props.plotRows())));
  const showRing = () => props.cardCols() >= 38 && props.plotRows() >= 5;
  const ringCols = () => Math.min(18, Math.max(12, Math.floor(props.cardCols() * 0.36)));
  const ringHeight = () => Math.max(5, props.plotRows()) * 16;

  return (
    <View class="flex-row gap-2">
      <If when={showRing()}>
        <View style={{ width: ringCols() * 8, height: ringHeight() }}>
          <Plot data={summary().slices} interactive={false} style={{ height: ringHeight() }}>
            <Pie
              value="value"
              innerRadius="48%"
              outerRadius="92%"
              padAngle={0.04}
              sliceClass={(_, i) =>
                toneFill(summary().slices[i]?.tone ?? paletteTones[i % paletteTones.length])
              }
            />
          </Plot>
        </View>
      </If>
      <View class="flex-1 flex-col">
        <Text class={muted} style={{ numberOfLines: 1 }}>
          {`合计 ${formatCompact(summary().total)}${props.spec.unit ?? ""}`}
        </Text>
        <Each of={summary().slices}>
          {(slice, idx) => {
            const tone = () => slice().tone ?? paletteTones[idx() % paletteTones.length];
            const labelBudget = () =>
              Math.max(8, props.cardCols() - (showRing() ? ringCols() + 20 : 18));
            return (
              <View class="flex-row">
                <Text class={toneText(tone())}>{"● "}</Text>
                <Text class="flex-1" style={{ numberOfLines: 1 }}>
                  {truncateCells(slice().label, labelBudget())}
                </Text>
                <Text class="font-semibold">{`${formatCompact(slice().value)} `}</Text>
                <Text class={muted}>{`${slice().pct}%`}</Text>
              </View>
            );
          }}
        </Each>
      </View>
    </View>
  );
}

function HeatmapChartBody(props: {
  spec: Extract<ChartSpec, { kind: "heatmap" }>;
  plotRows: () => number;
}) {
  const stats = () => heatmapSummary(props.spec.cells);
  const plotHeight = () => Math.max(5, props.plotRows() - 1) * 16;
  return (
    <View class="flex-col">
      <View class="flex-row">
        <Text class={`${muted} flex-1`} style={{ numberOfLines: 1 }}>
          {stats().peak
            ? `高频段 ${stats().peak!.x} ${stats().peak!.y} (${stats().peak!.value}${props.spec.unit ?? ""})`
            : "暂无数据"}
        </Text>
        <Text class={muted}>{"低 "}</Text>
        <Text class="text-cyan-900">{"■"}</Text>
        <Text class="text-cyan-600">{"■"}</Text>
        <Text class="text-cyan-400">{"■"}</Text>
        <Text class={muted}>{` 高 (${stats().max})`}</Text>
      </View>
      <View style={{ paddingLeft: 48, paddingBottom: 16 }}>
        <Plot
          data={props.spec.cells}
          xScale={{ type: "band", domain: props.spec.xLabels, paddingInner: 0.08 }}
          yScale={{ type: "band", domain: props.spec.yLabels, paddingInner: 0.08 }}
          colorScale={{
            type: "sequential",
            domain: [0, Math.max(1, stats().max)],
            range: ["#0f172a", "#0e7490", "#22d3ee"],
          }}
          interactive={false}
          style={{ height: plotHeight() }}
        >
          <Cell x="x" y="y" value="value" />
          <PlotAxis placement="bottom" class={muted} />
          <PlotAxis placement="left" class={muted} />
        </Plot>
      </View>
    </View>
  );
}

function ChartCard(props: { spec: ChartSpec; plotRows: () => number; cardCols: () => number }) {
  return (
    <View class="flex-1 flex-col border border-border rounded-lg px-2">
      <View class="flex-row">
        <Text class={`${heading} flex-1`} style={{ numberOfLines: 1 }}>
          {plain(props.spec.title)}
        </Text>
        <If when={!!props.spec.subtitle}>
          <Text class={muted} style={{ numberOfLines: 1 }}>
            {` ${plain(props.spec.subtitle ?? "")}`}
          </Text>
        </If>
      </View>
      {props.spec.kind === "line" ? (
        <LineChartBody spec={props.spec} plotRows={props.plotRows} />
      ) : props.spec.kind === "bar" ? (
        <VerticalBarBody spec={props.spec} plotRows={props.plotRows} />
      ) : props.spec.kind === "hbar" ? (
        <HorizontalBarBody spec={props.spec} plotRows={props.plotRows} cardCols={props.cardCols} />
      ) : props.spec.kind === "donut" ? (
        <DonutChartBody spec={props.spec} plotRows={props.plotRows} cardCols={props.cardCols} />
      ) : (
        <HeatmapChartBody spec={props.spec} plotRows={props.plotRows} />
      )}
    </View>
  );
}

export function ChartDeck(props: {
  visual: () => PageVisual | undefined;
  budget: () => VisualBudget;
  width: () => number;
  collapsed: () => boolean;
  activeIndex: () => number;
  onToggle: () => void;
  onSelectChart: (index: number) => void;
}) {
  const charts = () => props.visual()?.charts ?? [];
  const kpis = () => props.visual()?.kpis ?? [];
  const hasAnything = () => kpis().length > 0 || charts().length > 0;
  const visibleCharts = () => {
    const list = charts();
    const cols = props.budget().chartColumns;
    if (list.length <= cols) return list;
    const start = Math.max(0, Math.min(props.activeIndex(), list.length - cols));
    return list.slice(start, start + cols);
  };
  const cardCols = () =>
    Math.max(24, Math.floor((props.width() - 4) / props.budget().chartColumns) - 4);
  const plotRows = () => props.budget().plotRows;

  return (
    <If when={hasAnything()}>
      <View class="flex-col">
        <If when={props.collapsed()}>
          <View class="flex-row px-2">
            <Button
              class="hover:bg-cyan-950"
              focusable={false}
              accessibilityLabel="展开可视化概览"
              onPress={props.onToggle}
            >
              <Text class={accent}>
                {`▸ 展开可视化概览 (t)${charts().length ? ` · ${charts().length} 个图表` : ""}${kpis().length ? ` · ${kpis().length} 项指标` : ""}`}
              </Text>
            </Button>
          </View>
        </If>
        <If when={!props.collapsed()}>
          <View class="flex-col">
            <KpiStrip kpis={kpis} budget={props.budget} />
            <If when={props.budget().showCharts && charts().length > 0}>
              <View class="flex-col">
                <If when={charts().length > props.budget().chartColumns}>
                  <View class="flex-row flex-wrap px-2">
                    <Each of={charts()} key="index">
                      {(chart, idx) => (
                        <Button
                          class="hover:bg-cyan-950"
                          focusable={false}
                          accessibilityLabel={chart().title}
                          selected={idx() === props.activeIndex()}
                          onPress={() => props.onSelectChart(idx())}
                        >
                          <Text class={idx() === props.activeIndex() ? heading : muted}>
                            {`${idx() === props.activeIndex() ? "● " : "○ "}${plain(chart().title)}  `}
                          </Text>
                        </Button>
                      )}
                    </Each>
                    <Text class={muted}>{"(z 切换)"}</Text>
                  </View>
                </If>
                <View class="flex-row gap-2">
                  <Each of={visibleCharts()}>
                    {(chart) => (
                      <ChartCard spec={chart()} plotRows={plotRows} cardCols={cardCols} />
                    )}
                  </Each>
                </View>
              </View>
            </If>
          </View>
        </If>
      </View>
    </If>
  );
}

export function InspectorVisual(props: { visual: () => RowVisual | null; panelWidth: number }) {
  const barWidth = Math.max(8, props.panelWidth - 18);
  return (
    <If when={props.visual()}>
      {(vis) => (
        <View class="flex-col">
          <If when={vis().progress}>
            {(prog) => (
              <View class="flex-col">
                <View class="flex-row">
                  <Text class={`${muted} flex-1`}>{` ${prog().label}`}</Text>
                  <Text class={`${toneText(prog().tone)} font-semibold`}>
                    {`${prog().detail} `}
                  </Text>
                </View>
                <View class="px-2">
                  <InlineProgress value={prog().value} tone={prog().tone} />
                </View>
              </View>
            )}
          </If>
          <If when={(vis().breakdown?.length ?? 0) > 0}>
            <View class="flex-col px-2">
              <Each of={vis().breakdown ?? []}>
                {(entry) => {
                  const maxVal = () => Math.max(1, ...(vis().breakdown ?? []).map((x) => x.value));
                  const bars = () => barBlocks(entry().value / maxVal(), barWidth);
                  return (
                    <View class="flex-row">
                      <Text class={muted}>{`${padEndCells(entry().label, 8)} `}</Text>
                      <Text class={toneText(entry().tone)}>{bars().filled}</Text>
                      <Text class={muted}>{bars().empty}</Text>
                      <Text class="font-semibold">{` ${formatCompact(entry().value)}`}</Text>
                    </View>
                  );
                }}
              </Each>
            </View>
          </If>
          <If when={vis().sparkline?.kind === "line" ? vis().sparkline : undefined}>
            {(spark) => (
              <View class="flex-col px-2">
                <Text class={muted}>{`趋势预览 · ${plain(spark().title)}`}</Text>
                <LineChartBody
                  spec={spark() as Extract<ChartSpec, { kind: "line" }>}
                  plotRows={() => 4}
                />
              </View>
            )}
          </If>
        </View>
      )}
    </If>
  );
}
