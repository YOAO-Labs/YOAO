import { Area, AreaChart, ReferenceLine, ResponsiveContainer, YAxis } from "recharts";
import type { Reading } from "./topology";

const decimal = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });
export const unit = (value: number | null | undefined, suffix: string) =>
  value == null ? "—" : `${decimal.format(value)}${suffix}`;
export const gib = (mb: number) => decimal.format(mb / 1024);

export function Trend<T>({
  label,
  samples,
  read,
  suffix,
  ceiling,
  capacity,
  color,
}: {
  label: string;
  samples: readonly (T | null)[];
  read: (point: T) => number | null | undefined;
  suffix: string;
  ceiling?: number;
  capacity?: boolean;
  color: 1 | 2 | 3 | 4;
}) {
  let low = Infinity,
    high = -Infinity;
  const data = samples.map((sample) => {
    const value = sample == null ? null : (read(sample) ?? null);
    if (value != null) {
      low = Math.min(low, value);
      high = Math.max(high, value);
    }
    return { value };
  });
  const latest = data[data.length - 1]?.value;
  const floor = ceiling == null ? Math.max(0, Math.floor(low / 10) * 10) : 0;
  const top =
    ceiling != null && ceiling > 0 && high <= ceiling
      ? ceiling
      : Math.max(floor + 10, Math.ceil(high / 10) * 10);
  const ink = `var(--sc-chart-${color})`;
  return (
    <figure className="min-w-0" aria-label={`${label}趋势`}>
      <figcaption>
        <span className="block text-xs text-muted-foreground">{label}</span>
        <span className="mt-1 block text-sm font-semibold tabular-nums">
          {latest == null
            ? capacity && ceiling != null
              ? `— / ${unit(ceiling, suffix)}`
              : "未上报"
            : capacity && ceiling != null
              ? `${decimal.format(latest)} / ${unit(ceiling, suffix)}`
              : unit(latest, suffix)}
        </span>
      </figcaption>
      {high !== -Infinity && (
        <>
          <div aria-hidden="true" className="health-plot">
            <ResponsiveContainer
              width="100%"
              height="100%"
              minWidth={0}
              initialDimension={{ width: 160, height: 52 }}
            >
              <AreaChart
                data={data}
                margin={{ top: 3, right: 1, bottom: 2, left: 1 }}
                accessibilityLayer={false}
              >
                <YAxis hide domain={[floor, top]} allowDataOverflow />
                <ReferenceLine
                  y={(floor + top) / 2}
                  stroke="var(--sc-border-strong)"
                  strokeDasharray="2 4"
                />
                <Area
                  dataKey="value"
                  type="linear"
                  baseValue={floor}
                  stroke={ink}
                  fill={ink}
                  fillOpacity={0.08}
                  strokeWidth={1.75}
                  dot={data.length === 1 ? { r: 2 } : false}
                  activeDot={false}
                  connectNulls={false}
                  isAnimationActive={false}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
          <span className="block text-xs text-muted-foreground tabular-nums">
            样本范围{" "}
            <span className="inline-block">
              {decimal.format(low)}–{unit(high, suffix)}
            </span>
          </span>
          <span className="sr-only">
            从左至右为最早至最新样本，纵轴 {decimal.format(floor)} 至 {unit(top, suffix)}。
          </span>
        </>
      )}
    </figure>
  );
}

export function DeviceTrends({
  track,
  slice = false,
  capacityMb = null,
}: {
  track: Reading;
  slice?: boolean;
  capacityMb?: number | null;
}) {
  const capacity = track.latest?.memory_total_mb ?? track.latest?.total_memory_mb ?? capacityMb;
  return (
    <>
      {track.source && (
        <p className="mb-3 break-all text-xs text-muted-foreground">读数来源：{track.source}</p>
      )}
      <div className="health-trends">
        <Trend
          label="GPU 利用率"
          samples={track.samples}
          read={(g) => g.gpu_utilization_percent}
          suffix="%"
          ceiling={100}
          color={1}
        />
        <Trend
          label={slice ? "分区显存" : "显存占用 / 容量"}
          samples={track.samples}
          read={(g) => (g.memory_used_mb == null ? null : g.memory_used_mb / 1024)}
          suffix=" GiB"
          ceiling={capacity == null ? undefined : capacity / 1024}
          capacity
          color={4}
        />
        {!slice && (
          <>
            <Trend
              label="温度"
              samples={track.samples}
              read={(g) => g.gpu_temperature_celsius}
              suffix=" °C"
              color={3}
            />
            <Trend
              label="功耗"
              samples={track.samples}
              read={(g) => g.gpu_power_watts}
              suffix=" W"
              color={2}
            />
          </>
        )}
      </div>
    </>
  );
}
