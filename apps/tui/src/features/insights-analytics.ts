import { HttpFailure } from "../runtime/session.ts";
import {
  check,
  collection,
  count,
  details,
  facts,
  uuid,
  type Content,
  type Route,
  type Row,
} from "./desk.ts";
import { governancePage, sections } from "./governance-access.ts";
import { dateText, reason } from "./insights-fields.ts";
import type { Column } from "./model.ts";
import { amount } from "./personal.ts";
import type { CategoryDatum, ChartSpec, HeatmapDatum } from "./visual.ts";

const panels = {
  throughput_daily: ["团队日吞吐", "按提交日期汇总团队标注事件"],
  reject_rate_by_type: ["驳回原因分布", "按已填写的原因统计次数与占比"],
  duration_dist: ["标注耗时分布", "从领取到提交的样本数、中位数、P95 与均值"],
  activity_heatmap: ["工时热力图", "按标注开始的星期和小时查看提交数"],
} as const;
const ranges = [7, 30, 90] as const;
type Days = (typeof ranges)[number];
type Panel = keyof typeof panels;

export function analytics(): Route {
  return dashboard(30);
}

function choices(apply: (days: Days) => Route) {
  return ranges.map((days) => ({ label: `近 ${days} 天`, link: apply(days) }));
}

function range(days: Days) {
  return `近 ${days} 天 · 每日离线同步，可能滞后 · 未提供上次同步时间`;
}

function dashboard(days: Days) {
  return governancePage("离线分析", "teamRoot", async () => ({
    ...sections(
      range(days),
      (Object.keys(panels) as Panel[]).map((panel) => [
        `近 ${days} 天`,
        panels[panel][0],
        panels[panel][1],
        panelPage(panel, days),
      ]),
    ),
    choices: choices(dashboard),
  }));
}

function panelPage(panel: Panel, days: Days): Route {
  const [title, definition] = panels[panel];
  return governancePage(title, "teamRoot", async (read) => {
    const options = choices((n) => panelPage(panel, n));
    let value;
    try {
      value = (await read(`/admin/analytics/${panel}?days=${days}`)) as {
        panel: string;
        data: unknown;
      };
    } catch (error) {
      if (!(error instanceof HttpFailure && error.status === 503)) throw error;
      return details(
        facts(title, {
          状态: "离线数据暂不可用（HTTP 503）",
          可能原因: "首次同步尚未完成或服务暂不可用",
          操作: "稍后按 r 刷新",
        }),
        {
          summary: `近 ${days} 天 · 数据未就绪`,
          counts: "暂无可用统计",
          choices: options,
        },
      );
    }
    check(value?.panel === panel && value.data != null, "离线分析面板与请求不符或缺少数据");
    const content = project(panel, value.data);
    content.summary = `${range(days)} · ${definition}`;
    content.choices = options;
    return content;
  });
}

function project(panel: Panel, data: unknown): Content {
  if (panel === "duration_dist") {
    check(typeof data === "object" && data !== null && !Array.isArray(data));
    const { n, p50, p95, mean } = data as Record<string, unknown>;
    const samples = count(n);
    const p50Ms = count(p50),
      p95Ms = count(p95),
      meanMs = count(mean);
    const duration = (value: number) =>
      samples ? `${(value / 1000).toFixed(1)} 秒（${value} ms）` : "无样本";
    return details(
      facts("标注耗时", {
        样本数: samples,
        "中位数 P50": duration(p50Ms),
        P95: duration(p95Ms),
        均值: duration(meanMs),
      }),
      {
        counts: samples ? `${samples} 次标注` : "所选范围内暂无耗时样本",
        visual: samples
          ? {
              kpis: [
                { label: "耗时样本", value: `${samples} 次`, tone: "accent" },
                { label: "中位数 P50", value: `${(p50Ms / 1000).toFixed(1)}s`, tone: "positive" },
                { label: "均值", value: `${(meanMs / 1000).toFixed(1)}s` },
                { label: "P95", value: `${(p95Ms / 1000).toFixed(1)}s`, tone: "warning" },
              ],
              charts: [
                {
                  kind: "bar",
                  title: "标注耗时统计对比",
                  subtitle: `${samples} 个样本（秒）`,
                  unit: "s",
                  items: [
                    { label: "P50", value: Math.round(p50Ms / 100) / 10, tone: "positive" },
                    { label: "均值", value: Math.round(meanMs / 100) / 10, tone: "accent" },
                    { label: "P95", value: Math.round(p95Ms / 100) / 10, tone: "warning" },
                  ],
                },
              ],
            }
          : undefined,
      },
    );
  }
  check(Array.isArray(data));
  if (panel === "throughput_daily") return throughput(data);
  if (panel === "reject_rate_by_type") return rejections(data);
  return heatmap(data);
}

type Event = Record<string, unknown>;

function throughput(data: Event[]) {
  const byDay = new Map<string, { total: number; users: Set<string> }>();
  let total = 0;
  for (const item of data) {
    const day = dateText(item?.day).slice(0, 10),
      user = uuid(item.user_id),
      n = count(item.event_count);
    let bucket = byDay.get(day);
    if (!bucket) {
      bucket = { total: 0, users: new Set() };
      byDay.set(day, bucket);
    }
    check(!bucket.users.has(user), "同一成员的日吞吐记录重复");
    bucket.users.add(user);
    bucket.total = count(bucket.total + n);
    total = count(total + n);
  }
  const sorted = [...byDay].sort(([a], [b]) => a.localeCompare(b));
  const items = sorted.map(
    ([day, bucket]): Row => ({
      id: day,
      values: { day, events: bucket.total, users: bucket.users.size },
      facts: facts("团队日吞吐", {
        日期: day,
        标注提交事件数: bucket.total,
        提交人数: bucket.users.size,
      }),
    }),
  );
  const charts: ChartSpec[] = sorted.length
    ? [
        {
          kind: "line",
          title: "团队每日提交吞吐",
          subtitle: `共 ${total} 次 · ${sorted.length} 个活跃日`,
          unit: "次",
          series: [
            {
              name: "提交事件",
              tone: "accent",
              area: true,
              points: sorted.map(([day, bucket]) => ({ label: day.slice(5), value: bucket.total })),
            },
          ],
        },
        {
          kind: "line",
          title: "每日活跃提交人数",
          unit: "人",
          series: [
            {
              name: "提交人数",
              tone: "positive",
              points: sorted.map(([day, bucket]) => ({
                label: day.slice(5),
                value: bucket.users.size,
              })),
            },
          ],
        },
      ]
    : [];
  return collection(
    [
      ["day", "提交日期"],
      ["events", "提交数"],
      ["users", "提交人数"],
    ],
    items,
    {
      counts: items.length ? `共 ${total} 次 · 最近提交日期 ${items.at(-1)?.id}` : "暂无提交记录",
      empty: "所选范围内暂无团队标注提交",
      visual: sorted.length
        ? {
            kpis: [
              { label: "累计提交", value: String(total), tone: "accent" },
              { label: "活跃天数", value: `${sorted.length} 天` },
              {
                label: "日均提交",
                value: String(Math.round(total / sorted.length)),
                tone: "positive",
              },
              { label: "最近活跃", value: sorted.at(-1)![0] },
            ],
            charts,
          }
        : undefined,
    },
  );
}

function rejections(data: Event[]) {
  let total = 0;
  const seen = new Set<string>();
  const chartItems: CategoryDatum[] = [];
  const items = data.map((item, i): Row => {
    const type = item?.reason_type;
    check(typeof type === "string" && type.trim() && !seen.has(type));
    seen.add(type);
    const name = reason(type),
      n = count(item.count),
      pct = amount(item.pct);
    check(pct <= 100);
    const share = `${Math.round(pct * 100) / 100}%`;
    total = count(total + n);
    chartItems.push({ label: name, value: n, detail: share });
    return {
      id: `reason:${i}`,
      values: { name, count: n, share },
      facts: facts("驳回原因", {
        类型: name,
        次数: n,
        占比: share,
        分母: "已填写原因类型的驳回记录",
      }),
    };
  });
  return collection(
    [
      ["name", "驳回原因"],
      ["count", "次数"],
      ["share", "占比"],
    ],
    items,
    {
      counts: `已填写原因 ${total} 次`,
      empty: "所选范围内暂无已填写原因的驳回记录",
      visual: chartItems.length
        ? {
            charts: [
              {
                kind: "donut",
                title: "驳回原因占比",
                subtitle: `已填写原因 ${total} 次`,
                unit: "次",
                items: chartItems,
              },
              {
                kind: "hbar",
                title: "驳回次数排行",
                unit: "次",
                items: chartItems,
              },
            ],
          }
        : undefined,
    },
  );
}

const daysOfWeek = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

function heatmap(data: Event[]) {
  const cells = new Map<number, number>();
  let peak = 0,
    total = 0;
  for (const item of data) {
    const day = count(item?.weekday),
      hour = count(item.hour),
      n = count(item.count);
    const key = hour * 7 + day;
    check(day < 7 && hour < 24 && !cells.has(key), "工时时段超出范围或重复");
    cells.set(key, n);
    peak = Math.max(peak, n);
    total = count(total + n);
  }
  const items: Row[] = [];
  const columns: Column[] = [["time", "开始时段"]];
  for (const day of daysOfWeek) columns.push([day, day]);
  for (let hour = 0; cells.size && hour < 24; hour++) {
    const time = `${String(hour).padStart(2, "0")}:00`;
    const values: Row["values"] = { time };
    const detail: Row["facts"] = [];
    for (const [day, name] of daysOfWeek.entries()) {
      const n = cells.get(hour * 7 + day);
      values[name] = n ?? "—";
      const share =
        n !== undefined && total ? ` · 占 ${Math.round((n / total) * 10000) / 100}%` : "";
      detail.push({
        group: `${time} 开始`,
        label: name,
        value: n === undefined ? "无记录" : `${n} 次${share}`,
      });
    }
    items.push({ id: time, values, facts: detail });
  }
  const heatCells: HeatmapDatum[] = [];
  const bands = ["00–03", "04–07", "08–11", "12–15", "16–19", "20–23"];
  if (cells.size) {
    for (let b = 0; b < 6; b++) {
      for (const [day, name] of daysOfWeek.entries()) {
        let sum = 0;
        for (let h = b * 4; h < b * 4 + 4; h++) sum += cells.get(h * 7 + day) ?? 0;
        heatCells.push({ x: name, y: bands[b], value: sum });
      }
    }
  }
  return collection(columns, items, {
    counts: cells.size ? `${total} 次提交 · 峰值 ${peak} 次 · — 无记录` : "暂无工时记录",
    empty: "所选范围内暂无工时数据",
    visual: cells.size
      ? {
          charts: [
            {
              kind: "heatmap",
              title: "团队工时热力图",
              subtitle: `共 ${total} 次 · 单小时峰值 ${peak} 次 · 按 4 小时分段聚合`,
              unit: "次",
              xLabels: daysOfWeek,
              yLabels: bands,
              cells: heatCells,
            },
          ],
        }
      : undefined,
  });
}
