import type { Display } from "../features/operations.ts";
import type {
  CategoryDatum,
  ChartSpec,
  HeatmapDatum,
  LineSeries,
  PageVisual,
  Tone,
} from "../features/visual.ts";
import { plain } from "../runtime/session.ts";
import { cellWidth } from "./table.ts";

export type VisualBudget = {
  showKpis: boolean;
  kpiMode: "cards" | "strip";
  kpiColumns: number;
  showCharts: boolean;
  chartColumns: 1 | 2;
  plotRows: number;
  reservedRows: number;
};

export type RowBadge = {
  label: string;
  glyph: string;
  tone: Tone;
};

export type RowVisual = {
  badge?: RowBadge;
  progress?: { label: string; value: number; detail: string; tone: Tone };
  breakdown?: CategoryDatum[];
  sparkline?: ChartSpec;
};

export function visualBudget(
  width: number,
  height: number,
  visual: PageVisual | undefined,
  collapsed: boolean,
): VisualBudget {
  const kpiCount = visual?.kpis?.length ?? 0;
  const chartCount = visual?.charts?.length ?? 0;
  if (!kpiCount && !chartCount) {
    return {
      showKpis: false,
      kpiMode: "strip",
      kpiColumns: 1,
      showCharts: false,
      chartColumns: 1,
      plotRows: 0,
      reservedRows: 0,
    };
  }
  if (collapsed) {
    return {
      showKpis: false,
      kpiMode: "strip",
      kpiColumns: 1,
      showCharts: false,
      chartColumns: 1,
      plotRows: 0,
      reservedRows: 1,
    };
  }
  const showKpis = kpiCount > 0 && height >= 20 && width >= 56;
  const kpiMode: "cards" | "strip" = height >= 28 && width >= 88 ? "cards" : "strip";
  const kpiColumns = kpiMode === "cards" ? Math.min(kpiCount, width >= 112 ? 4 : 2) : kpiCount;
  const kpiRows = !showKpis ? 0 : kpiMode === "strip" ? 1 : kpiCount > kpiColumns ? 8 : 4;

  const showCharts = chartCount > 0 && height >= 24 && width >= 68;
  const chartColumns: 1 | 2 = chartCount > 1 && width >= 116 ? 2 : 1;
  const plotRows = !showCharts ? 0 : height >= 36 ? 8 : height >= 30 ? 7 : 6;
  const chartRows = showCharts ? plotRows + 4 + (chartCount > chartColumns ? 1 : 0) : 0;

  const maxVisualRows = Math.max(0, height - 13);
  if (kpiRows + chartRows > maxVisualRows) {
    if (showCharts && chartRows <= maxVisualRows) {
      const compactKpi = showKpis && chartRows + 1 <= maxVisualRows;
      return {
        showKpis: compactKpi,
        kpiMode: "strip",
        kpiColumns: kpiCount,
        showCharts: true,
        chartColumns,
        plotRows,
        reservedRows: chartRows + (compactKpi ? 1 : 0),
      };
    }
    if (showKpis) {
      const stripRows = 1;
      return {
        showKpis: maxVisualRows >= stripRows,
        kpiMode: "strip",
        kpiColumns: kpiCount,
        showCharts: false,
        chartColumns: 1,
        plotRows: 0,
        reservedRows: maxVisualRows >= stripRows ? stripRows : 0,
      };
    }
    return {
      showKpis: false,
      kpiMode: "strip",
      kpiColumns: 1,
      showCharts: false,
      chartColumns: 1,
      plotRows: 0,
      reservedRows: 0,
    };
  }
  return {
    showKpis,
    kpiMode,
    kpiColumns,
    showCharts,
    chartColumns,
    plotRows,
    reservedRows: kpiRows + chartRows,
  };
}

export function formatCompact(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (abs >= 10_000) return `${(value / 1_000).toFixed(1)}k`;
  if (Number.isInteger(value)) return String(value);
  return String(Math.round(value * 100) / 100);
}

export function truncateCells(text: string, maxCells: number): string {
  const clean = plain(text);
  if (maxCells <= 0) return "";
  if (cellWidth(clean) <= maxCells) return clean;
  let out = "";
  let used = 0;
  for (const ch of clean) {
    const w = cellWidth(ch);
    if (used + w + 1 > maxCells) break;
    out += ch;
    used += w;
  }
  return out ? `${out}…` : "…";
}

export function padEndCells(text: string, targetCells: number): string {
  const trimmed = truncateCells(text, targetCells);
  const gap = Math.max(0, targetCells - cellWidth(trimmed));
  return trimmed + " ".repeat(gap);
}

export function padStartCells(text: string, targetCells: number): string {
  const trimmed = truncateCells(text, targetCells);
  const gap = Math.max(0, targetCells - cellWidth(trimmed));
  return " ".repeat(gap) + trimmed;
}

export function barBlocks(ratio: number, width: number): { filled: string; empty: string } {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  const total = Math.max(1, Math.floor(width));
  const exact = clamped * total;
  const full = Math.floor(exact);
  const frac = exact - full;
  const partials = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"];
  const partialIdx = full < total ? Math.min(7, Math.floor(frac * 8)) : 0;
  const filled = "█".repeat(full) + (partialIdx > 0 ? partials[partialIdx] : "");
  const filledCells = full + (partialIdx > 0 ? 1 : 0);
  const empty = "░".repeat(Math.max(0, total - filledCells));
  return { filled, empty };
}

export function normalizeLineData(series: LineSeries[]) {
  const labels: string[] = [];
  const labelIndex = new Map<string, number>();
  for (const s of series) {
    for (const p of s.points) {
      if (!labelIndex.has(p.label)) {
        labelIndex.set(p.label, labels.length);
        labels.push(p.label);
      }
    }
  }
  const rows: Record<string, number | string | undefined>[] = labels.map((label, index) => ({
    index,
    label,
  }));
  const summaries = series.map((s, idx) => {
    const key = `s${idx}`;
    let min = Infinity;
    let max = -Infinity;
    let latest: number | null = null;
    for (const p of s.points) {
      const i = labelIndex.get(p.label);
      if (i !== undefined && p.value !== null && Number.isFinite(p.value)) {
        rows[i][key] = p.value;
        min = Math.min(min, p.value);
        max = Math.max(max, p.value);
        latest = p.value;
      }
    }
    return {
      key,
      name: s.name,
      tone: s.tone ?? (["accent", "positive", "warning", "danger"] as const)[idx % 4],
      area: !!s.area,
      latest,
      min: Number.isFinite(min) ? min : null,
      max: Number.isFinite(max) ? max : null,
    };
  });
  return { rows, labels, summaries };
}

export function donutSlices(items: CategoryDatum[], maxSlices = 5) {
  const positive = items.filter((item) => item.value > 0).sort((a, b) => b.value - a.value);
  const total = positive.reduce((sum, item) => sum + item.value, 0);
  if (!total) return { total: 0, slices: [] as (CategoryDatum & { pct: number })[] };
  const head = positive.slice(0, maxSlices);
  const rest = positive.slice(maxSlices);
  if (rest.length) {
    head.push({
      label: "其他",
      value: rest.reduce((sum, item) => sum + item.value, 0),
      tone: "muted",
    });
  }
  return {
    total,
    slices: head.map((item) => ({
      ...item,
      pct: Math.round((item.value / total) * 1000) / 10,
    })),
  };
}

export function heatmapSummary(cells: HeatmapDatum[]) {
  let max = 0;
  let total = 0;
  let peak: HeatmapDatum | null = null;
  for (const cell of cells) {
    total += cell.value;
    if (cell.value > max) {
      max = cell.value;
      peak = cell;
    }
  }
  return { max, total, peak };
}

const badgeMap = new Map<string, { glyph: string; tone: Tone }>([
  ["已完成", { glyph: "●", tone: "positive" }],
  ["成功", { glyph: "●", tone: "positive" }],
  ["训练成功", { glyph: "●", tone: "positive" }],
  ["已通过", { glyph: "●", tone: "positive" }],
  ["已就绪", { glyph: "●", tone: "positive" }],
  ["已解决", { glyph: "●", tone: "positive" }],
  ["正常", { glyph: "●", tone: "positive" }],
  ["在线", { glyph: "●", tone: "positive" }],
  ["健康", { glyph: "●", tone: "positive" }],
  ["已启用", { glyph: "●", tone: "positive" }],
  ["使用中", { glyph: "●", tone: "positive" }],
  ["空闲", { glyph: "●", tone: "positive" }],
  ["进行中", { glyph: "◐", tone: "accent" }],
  ["标注中", { glyph: "◐", tone: "accent" }],
  ["审核中", { glyph: "◐", tone: "accent" }],
  ["运行中", { glyph: "◐", tone: "accent" }],
  ["训练中", { glyph: "◐", tone: "accent" }],
  ["执行中", { glyph: "◐", tone: "accent" }],
  ["上传中", { glyph: "◐", tone: "accent" }],
  ["未读", { glyph: "●", tone: "accent" }],
  ["待标注", { glyph: "○", tone: "warning" }],
  ["待审核", { glyph: "○", tone: "warning" }],
  ["待处理", { glyph: "○", tone: "warning" }],
  ["排队中", { glyph: "○", tone: "warning" }],
  ["等待执行", { glyph: "○", tone: "warning" }],
  ["降级", { glyph: "▲", tone: "warning" }],
  ["已过期", { glyph: "▲", tone: "warning" }],
  ["部分完成", { glyph: "◐", tone: "warning" }],
  ["失败", { glyph: "✕", tone: "danger" }],
  ["训练失败", { glyph: "✕", tone: "danger" }],
  ["已退回", { glyph: "✕", tone: "danger" }],
  ["待重做", { glyph: "✕", tone: "danger" }],
  ["离线", { glyph: "✕", tone: "danger" }],
  ["不可用", { glyph: "✕", tone: "danger" }],
  ["异常", { glyph: "✕", tone: "danger" }],
  ["执行器失联", { glyph: "✕", tone: "danger" }],
  ["已归档", { glyph: "◌", tone: "muted" }],
  ["已取消", { glyph: "◌", tone: "muted" }],
  ["已停用", { glyph: "◌", tone: "muted" }],
  ["已读", { glyph: "◌", tone: "muted" }],
]);

export function statusBadge(raw: unknown): RowBadge | undefined {
  if (raw == null || raw === "" || raw === "—") return;
  const label = plain(String(raw));
  const hit = badgeMap.get(label);
  if (!hit) return;
  return { label, ...hit };
}

export function rowVisual(page: Display | null): RowVisual | null {
  if (!page || !page.items.length) return null;
  const item = page.items[page.row];
  if (!item) return null;
  const result: RowVisual = {};
  const statusRaw = item.values.status ?? item.values.state ?? item.values.availability;
  result.badge = statusBadge(statusRaw);

  if (page.kind === "projects") {
    const total = Number(item.values.total ?? 0);
    const completed = Number(item.values.completed ?? 0);
    const review = Number(item.values.review ?? 0);
    const working = Number(item.values.working ?? 0);
    const ai = Number(item.values.ai ?? 0);
    if (Number.isFinite(total) && total > 0) {
      const pct = Math.max(0, Math.min(100, Math.round((completed / total) * 100)));
      const remaining = Math.max(0, total - completed - review - working);
      result.progress = {
        label: "任务完成进度",
        value: pct,
        detail: `${completed} / ${total} (${pct}%)`,
        tone: pct >= 100 ? "positive" : "accent",
      };
      result.breakdown = (
        [
          { label: "已完成", value: completed, tone: "positive" },
          { label: "待审核", value: review, tone: "warning" },
          { label: "进行中", value: working, tone: "accent" },
          { label: "待标注", value: remaining, tone: "muted" },
          ...(ai > 0 ? [{ label: "AI 派生", value: ai, tone: "accent" as const }] : []),
        ] satisfies CategoryDatum[]
      ).filter((entry) => entry.value > 0);
    }
  }

  const snapshotFacts = item.facts.filter(
    (f) =>
      (f.group === "每周快照" || f.group === "UTC") &&
      f.label !== "首尾变化" &&
      /^-?\d+(?:\.\d+)?/.test(f.value),
  );
  if (snapshotFacts.length >= 3) {
    const points = snapshotFacts.map((f) => ({
      label: f.label.replace(" 天前", "d").replace(" 周前", "w"),
      value: Number(f.value.match(/^-?\d+(?:\.\d+)?/)![0]),
    }));
    result.sparkline = {
      kind: "line",
      title: String(item.values.label ?? item.values.title ?? "趋势"),
      series: [{ name: "数值", tone: "accent", area: true, points }],
    };
  }

  return result.badge || result.progress || result.breakdown || result.sparkline ? result : null;
}
