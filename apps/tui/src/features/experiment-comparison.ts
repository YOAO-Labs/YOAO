import type { TrainingEvaluationOut } from "@yoao/api-types";
import { HttpFailure } from "../runtime/session.ts";
import { learningPage } from "./ai-access.ts";
import { check, collection, facts, safe, type Route, type Row } from "./desk.ts";
import {
  effective,
  executionInputs,
  frozen,
  readExecution,
  task,
  type Execution,
  type Input,
  type Selection,
} from "./experiment-data.ts";
import { readEvaluation, readEvents } from "./experiment-observations.ts";
import type { Column, Fact } from "./model.ts";
import { fact } from "./project-fields.ts";
import type { Request } from "./projects.ts";

const letter = (i: number) => "ABCD"[i];
const series = (e: Execution, i: number) =>
  `${letter(i)} · ${safe(e.run.name)} #${e.attempt.ordinal}`;
const columns = (data: Execution[]): Column[] =>
  data.map((_, i) => [letter(i), `实验 ${letter(i)}`]);

function selection(read: Request, projectId: string, picks: Selection[]) {
  check(
    picks.length >= 2 &&
      picks.length <= 4 &&
      new Set(picks.map((p) => p.runId)).size === picks.length,
    "请选择 2–4 个不同实验的具体执行",
  );
  return Promise.all(picks.map((p) => readExecution(read, projectId, p)));
}

export function differences(projectId: string, picks: Selection[], all = false): Route {
  return learningPage(projectId, "冻结输入对比", async (read) => {
    const data = await selection(read, projectId, picks);
    const inputs = data.map((e) => {
      const fields = new Map<string, Input>();
      for (const item of [...frozen(e.run), ...executionInputs(e)]) {
        const group = item.group === "旧配置已保存参数" ? "生效参数" : item.group;
        fields.set(`${group} · ${item.label}`, item);
      }
      return fields;
    });
    const rows: Row[] = [];
    for (const key of new Set(inputs.flatMap((map) => [...map.keys()]))) {
      const values: Record<string, string> = { label: key };
      const info: Fact[] = [];
      let changed = false;
      inputs.forEach((map, i) => {
        const value = map.get(key);
        const display = value?.value ?? "未知";
        values[letter(i)] = display;
        if (display !== values.A) changed = true;
        const group = series(data[i], i);
        info.push(fact(key, display, group));
        if (value?.origin) info.push(fact("参数来源", value.origin, group));
      });
      if (all || changed) rows.push({ id: key, values, facts: info });
    }
    return collection([["label", "冻结输入"], ...columns(data)], rows, {
      summary: `${all ? "全部可见输入" : "仅变化项"} · ${data.map(series).join(" / ")}`,
      empty: "当前可见的冻结输入没有变化项",
      choices: [
        { label: all ? "仅变化项" : "全部可见输入", link: differences(projectId, picks, !all) },
      ],
    });
  });
}

type Point = { sequence: number; values: Map<string, number> };
type Evidence = Execution & {
  points: Map<number, Point>;
  latest: number | undefined;
  report?: TrainingEvaluationOut;
  missing?: string;
};

async function readPoints(read: Request, projectId: string, pick: Selection, e: Execution) {
  const points = new Map<number, Point>();
  const segment = task(e.run) === "segment";
  const libre = e.run.config.framework === "libreyolo";
  let after: number | null = 0,
    latest: number | undefined;
  do {
    const page = await readEvents(read, projectId, pick, after);
    for (const event of page.items) {
      const epoch = event.epoch;
      if (
        event.kind !== "epoch" ||
        epoch == null ||
        !Number.isInteger(epoch) ||
        epoch < 1 ||
        epoch > 1000
      )
        continue;
      const values = new Map<string, number>();
      for (const [key, value] of Object.entries(event.metrics ?? {})) {
        if (
          !Number.isFinite(value) ||
          key === "epoch" ||
          (libre && /precision|recall/i.test(key)) ||
          (key.endsWith("(B)") && event.metrics?.[key.slice(0, -3)] != null) ||
          (/^(train\/)?metrics\/(mAP|AR|precision|recall)/.test(key) && value < 0)
        )
          continue;
        values.set(segment ? key : key.replace(/\(B\)$/, ""), value);
      }
      points.set(epoch, { sequence: event.sequence, values });
      if (latest === undefined || epoch > latest) latest = epoch;
    }
    after = page.next;
  } while (after !== null);
  return { points, latest };
}

async function finalReport(read: Request, projectId: string, pick: Selection, e: Execution) {
  if (e.attempt.status !== "succeeded") return { missing: "所选执行尚无成功发布的最终评估" };
  try {
    const { report } = await readEvaluation(read, projectId, pick);
    return { report };
  } catch (error) {
    if (error instanceof HttpFailure && (error.status === 409 || error.status === 422))
      return { missing: `最终评估不可用（HTTP ${error.status}）` };
    throw error;
  }
}

async function evidence(read: Request, projectId: string, picks: Selection[]): Promise<Evidence[]> {
  const selected = await selection(read, projectId, picks);
  return Promise.all(
    selected.map(async (e, i) => {
      const [events, final] = await Promise.all([
        readPoints(read, projectId, picks[i], e),
        finalReport(read, projectId, picks[i], e),
      ]);
      return { ...e, ...events, ...final };
    }),
  );
}

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a))
    return Array.isArray(b) && a.length === b.length && a.every((v, i) => same(v, b[i]));
  if (Array.isArray(b)) return false;
  return (
    Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(
      ([key, v]) => Object.hasOwn(b, key) && same(v, (b as Record<string, unknown>)[key]),
    )
  );
}

function identity(a: Evidence, b: Evidence): string[] {
  const x = a.report,
    y = b.report;
  if (!x || !y) return [a.missing ?? b.missing ?? "最终评估尚不可用"];
  if (
    x.identity_status !== "verified" ||
    y.identity_status !== "verified" ||
    !x.descriptor ||
    !y.descriptor ||
    !x.compatibility_digest ||
    !y.compatibility_digest
  )
    return [...new Set([...x.reasons.map(safe), ...y.reasons.map(safe), "缺少完整评估身份"])];
  if (x.compatibility_digest === y.compatibility_digest) return [];
  const reasons = [];
  if (!same(x.descriptor.benchmark, y.descriptor.benchmark))
    reasons.push("冻结验证基准或原生类别顺序不同");
  if (!same(x.descriptor.evaluator, y.descriptor.evaluator))
    reasons.push("评估器、版本、源码或实际选项不同");
  if (!same(x.descriptor.semantics, y.descriptor.semantics)) reasons.push("指标语义不同");
  if (!reasons.length) reasons.push("实际参与评估的类别覆盖不同");
  return reasons;
}

const evalOptions =
  /^(imgsz|batch|amp|conf|iou|max_det|rect|single_cls|classes|agnostic_nms|fraction|augment|eval_interval|faster_coco_eval|quantize|nms|channels_last|overlap_mask|mask_ratio)$/;
function incompatibility(a: Evidence, b: Evidence, metric?: string) {
  const reasons = identity(a, b);
  if (metric !== undefined) {
    const x = effective(a.run),
      y = effective(b.run);
    if (!Object.keys(x).length || !Object.keys(y).length)
      reasons.push("旧配置缺少完整的轮次评估参数");
    const loss = !metric.startsWith("metrics/");
    const changed = [...new Set([...Object.keys(x), ...Object.keys(y)])].filter(
      (key) =>
        (evalOptions.test(key) || (loss && /loss|box|cls|dfl|iou|bbox/.test(key))) &&
        !same(x[key], y[key]),
    );
    if (changed.length) reasons.push(`轮次评估或损失参数不同：${changed.map(safe).join("、")}`);
  }
  return reasons;
}

type Grouping = { groups: number[][]; membership: number[]; valid: boolean[]; reasons: Fact[] };
function groups(data: Evidence[], metric?: string): Grouping {
  const groups: number[][] = [];
  const reasons: Fact[] = [];
  const membership: number[] = [];
  const valid: boolean[] = [];
  data.forEach((e, i) => {
    const own = incompatibility(e, e, metric);
    valid.push(!own.length);
    if (own.length) reasons.push(fact(letter(i), own.join("；"), "不可比较"));
    const peers = new Set<number>();
    for (let j = 0; j < i; j++) {
      if (!valid[i] || !valid[j]) continue;
      const diff = incompatibility(e, data[j], metric);
      if (diff.length)
        reasons.push(fact(`${letter(j)} / ${letter(i)}`, diff.join("；"), "分组原因"));
      else peers.add(j);
    }
    let group = groups.findIndex((g) => g.every((j) => peers.has(j)));
    if (group < 0) group = groups.push([]) - 1;
    groups[group].push(i);
    membership.push(group + 1);
  });
  return { groups, reasons, membership, valid };
}

function ranking(values: (number | null | undefined)[], grouping: Grouping) {
  const ranks: string[] = values.map((value) =>
    value == null || value < 0 ? "无可用值" : "无同口径比较项",
  );
  for (const group of grouping.groups) {
    const usable = group.filter(
      (i) =>
        grouping.valid[i] && values[i] != null && Number.isFinite(values[i]) && values[i]! >= 0,
    );
    if (usable.length < 2) continue;
    const best = Math.max(...usable.map((i) => values[i]!));
    const winners = usable.filter((i) => Math.abs(values[i]! - best) <= 1e-12);
    for (const i of usable) {
      const gap = (best - values[i]!) * 100;
      ranks[i] = winners.includes(i)
        ? winners.length > 1
          ? "组内并列最优"
          : "组内最优"
        : `落后组内最优 ${Number(gap.toPrecision(6))} 个百分点`;
    }
  }
  return ranks;
}

export function scores(projectId: string, picks: Selection[]): Route {
  return learningPage(projectId, "最佳权重与最近轮次", async (read) => {
    const data = await evidence(read, projectId, picks);
    const rows: Row[] = [];
    for (const best of [true, false]) {
      const source = best ? "最佳权重" : "最近轮次";
      const grouped = groups(data, best ? undefined : "metrics/");
      const results = data.map((e) =>
        best
          ? new Map(Object.entries(e.report?.summary ?? {}))
          : e.latest == null
            ? undefined
            : e.points.get(e.latest)?.values,
      );
      const keys = new Set(
        results.flatMap((map) =>
          map ? [...map.keys()].filter((k) => k.startsWith("metrics/")) : [],
        ),
      );
      if (!keys.size) keys.add("");
      for (const key of keys) {
        const values = results.map((map) => map?.get(key));
        const ranks = ranking(values, grouped);
        const label = key ? `${source} · ${safe(key).slice(8)}` : `${source} · 暂无指标`;
        const row: Row = {
          id: `${source}:${rows.length}`,
          values: { label },
          facts: [fact("指标", key ? safe(key) : "暂无指标", source)],
        };
        data.forEach((e, i) => {
          const value = values[i];
          const group = series(e, i);
          row.values[letter(i)] = safe(value);
          row.facts.push(
            ...facts(group, {
              原值: value,
              口径组: grouped.valid[i] ? grouped.membership[i] : "不可比较",
              对比: ranks[i],
              [best ? "最佳轮次" : "最近上报轮次"]: best
                ? e.report?.descriptor?.candidate.best_epoch
                : e.latest,
              执行ID: e.attempt.id,
            }),
          );
        });
        row.facts.push(...grouped.reasons);
        rows.push(row);
      }
    }
    return collection([["label", "指标"], ...columns(data)], rows, {
      summary: `i 查看同口径排名、差距与分组原因 · ${data.map(series).join(" / ")}`,
    });
  });
}

export function curves(
  projectId: string,
  picks: Selection[],
  selected?: string,
  smooth = false,
): Route {
  return learningPage(projectId, "逐轮指标对比", async (read) => {
    const data = await evidence(read, projectId, picks);
    const metric =
      selected ??
      (data.every((e) => task(e.run) === "segment") ? "metrics/mAP50-95(M)" : "metrics/mAP50-95");
    const available = new Set<string>();
    const epochs = new Set<number>();
    for (const e of data)
      for (const [epoch, point] of e.points) {
        epochs.add(epoch);
        for (const key of point.values.keys()) available.add(key);
      }
    const grouping = groups(data, metric);
    const previous: (number | undefined)[] = [];
    let last = 0;
    const rows = [...epochs]
      .sort((a, b) => a - b)
      .map((epoch) => {
        const values: Record<string, string | number> = { epoch };
        const info: Fact[] = [fact("原始指标", safe(metric))];
        data.forEach((e, i) => {
          const point = e.points.get(epoch),
            raw = point?.values.get(metric);
          const prior = previous[i];
          const value =
            smooth && epoch === last + 1 && prior != null && raw != null
              ? prior * 0.6 + raw * 0.4
              : raw;
          previous[i] = value;
          values[letter(i)] = safe(value);
          const group = series(e, i);
          info.push(
            fact("原值", raw, group),
            fact("事件序号", point?.sequence, group),
            fact("口径组", grouping.valid[i] ? grouping.membership[i] : "不可比较", group),
          );
          if (smooth) info.push(fact("指数平滑值", value, group));
        });
        last = epoch;
        return { id: String(epoch), values, facts: [...info, ...grouping.reasons] };
      });
    return collection([["epoch", "轮次"], ...columns(data)], rows, {
      summary: `${safe(metric)} · ${smooth ? "指数平滑 0.4，缺失时重置" : "原始上报"}${grouping.reasons.length ? " · 口径不兼容，按 i 查看" : ""} · f 切换指标`,
      empty: "所选执行尚无轮次上报",
      choices: [
        {
          label: smooth ? "显示原值" : "指数平滑 · 当前点权重 0.4",
          link: curves(projectId, picks, metric, !smooth),
        },
        ...[...available].map((key) => ({
          label: safe(key),
          link: curves(projectId, picks, key, smooth),
        })),
      ],
    });
  });
}
