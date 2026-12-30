export type Tone = "default" | "accent" | "positive" | "warning" | "danger" | "muted";

export type KpiCard = {
  label: string;
  value: string;
  detail?: string;
  tone?: Tone;
  progress?: number;
};

export type SeriesPoint = {
  label: string;
  value: number | null;
};

export type LineSeries = {
  name: string;
  tone?: Tone;
  points: SeriesPoint[];
  area?: boolean;
};

export type CategoryDatum = {
  label: string;
  value: number;
  detail?: string;
  tone?: Tone;
};

export type HeatmapDatum = {
  x: string;
  y: string;
  value: number;
};

export type ChartSpec =
  | {
      kind: "line";
      title: string;
      subtitle?: string;
      unit?: string;
      series: LineSeries[];
    }
  | {
      kind: "bar";
      title: string;
      subtitle?: string;
      unit?: string;
      items: CategoryDatum[];
    }
  | {
      kind: "hbar";
      title: string;
      subtitle?: string;
      unit?: string;
      items: CategoryDatum[];
    }
  | {
      kind: "donut";
      title: string;
      subtitle?: string;
      unit?: string;
      items: CategoryDatum[];
    }
  | {
      kind: "heatmap";
      title: string;
      subtitle?: string;
      unit?: string;
      xLabels: string[];
      yLabels: string[];
      cells: HeatmapDatum[];
    };

export type PageVisual = {
  kpis?: KpiCard[];
  charts?: ChartSpec[];
};
