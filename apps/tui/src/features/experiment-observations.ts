import type {
  ExecutorEvent,
  TelemetryItem,
  TelemetryPage,
  TrainingEvaluationOut,
  TrainingRecovery,
} from "@yoao/api-types";
import { learningPage, parameters } from "./ai-access.ts";
import {
  check,
  collection,
  count,
  details,
  facts,
  limit,
  pageInfo,
  query,
  safe,
  uuid,
  type Route,
} from "./desk.ts";
import { metricFacts, runPath, states, type Selection } from "./experiment-data.ts";
import { jobPage } from "./jobs.ts";
import type { Fact } from "./model.ts";
import { fact, labelOf } from "./project-fields.ts";
import type { Request } from "./projects.ts";
import type { ChartSpec, LineSeries } from "./visual.ts";

function attemptPath(projectId: string, selected: Selection) {
  return `${runPath(projectId, selected.runId)}/attempts/${uuid(selected.attemptId)}`;
}

export function logs(projectId: string, selected: Selection) {
  return learningPage(projectId, "执行日志 · 已脱敏", async (read, cursor) => {
    const page = await jobPage(read, { kind: "logs", projectId, ...selected }, cursor);
    return collection(page.columns, page.items, {
      total: page.total,
      nextCursor: page.nextCursor,
      summary: `执行 ${selected.attemptId} · 按 r 刷新`,
      empty: "当前执行没有可读的日志记录",
    });
  });
}

export function recovery(projectId: string, selected: Selection) {
  return learningPage(projectId, "检查点与续训资格", async (read) => {
    const result = (await read(
      `${runPath(projectId, selected.runId)}/recovery`,
    )) as TrainingRecovery;
    check(result?.attempt_id === selected.attemptId, "当前执行已变化，请返回实验重新选择");
    const reasons = {
      study_budget_unavailable: "搜索预算不足、耗时未知或另有试验执行中",
      attempt_not_stopped: "当前执行尚未确认停止",
      lease_not_released: "当前执行仍占用资源",
      unfinished_checkpoint_missing: "没有可继续训练的已提交检查点",
      runtime_unknown: "执行器环境尚未确认",
      runtime_incompatible: "执行器与冻结配置不兼容",
      authority_unavailable: "权限不允许续训",
      checkpoint_unavailable: "检查点存储校验未通过",
    };
    return details(
      [
        ...facts("当前执行", {
          执行ID: result.attempt_id,
          具备续训资格: result.eligible,
          检查点轮次: result.checkpoint_epoch,
          执行器在线: result.executor_online,
          运行环境兼容: result.runtime_compatible,
        }),
        ...result.reasons.map((reason) => fact(safe(reason), labelOf(reasons, reason), "限制原因")),
      ],
      { summary: "资格按查询时的执行和环境核对，不代表已续训" },
    );
  });
}

export async function readEvents(
  read: Request,
  projectId: string,
  selected: Selection,
  after: number,
) {
  const page = (await read(
    `${runPath(projectId, selected.runId)}/events${query({ after, attempt_id: uuid(selected.attemptId) })}`,
  )) as { attempt_id: string; items: ExecutorEvent[] };
  check(
    page?.attempt_id === selected.attemptId &&
      Array.isArray(page.items) &&
      page.items.length <= 100,
    "事件与所选执行不符",
  );
  let last = after;
  for (const item of page.items) {
    check(count(item.sequence) > last && item.sequence <= 100000, "训练事件序号未推进，请刷新");
    last = item.sequence;
  }
  return { items: page.items, next: page.items.length === 100 && last < 100000 ? last : null };
}

export function events(projectId: string, selected: Selection) {
  return learningPage(projectId, "阶段事件与逐轮指标", async (read, cursor) => {
    const page = await readEvents(
      read,
      projectId,
      selected,
      cursor === null ? 0 : count(Number(cursor)),
    );
    const metricSeries = new Map<string, { label: string; value: number }[]>();
    for (const item of page.items) {
      if (item.metrics && typeof item.metrics === "object" && !Array.isArray(item.metrics)) {
        const xLabel = item.epoch != null ? `E${item.epoch}` : `#${item.sequence}`;
        for (const [k, v] of Object.entries(item.metrics as Record<string, unknown>)) {
          if (typeof v !== "number" || !Number.isFinite(v)) continue;
          const list = metricSeries.get(k) ?? [];
          list.push({ label: xLabel, value: v });
          metricSeries.set(k, list);
        }
      }
    }
    const tones = ["accent", "positive", "warning", "danger"] as const;
    const series: LineSeries[] = [...metricSeries.entries()]
      .filter(([, pts]) => pts.length >= 2)
      .slice(0, 4)
      .map(([name, pts], i) => ({
        name: safe(name),
        tone: tones[i % tones.length],
        area: i === 0,
        points: pts,
      }));
    return collection(
      [
        ["sequence", "事件序号"],
        ["kind", "阶段"],
        ["epoch", "轮次"],
        ["summary", "原始指标"],
      ],
      page.items.map((item) => {
        const metrics = metricFacts("原始上报", item.metrics);
        const kind = item.kind === "epoch" ? "轮次上报" : labelOf(states, item.kind);
        return {
          id: String(item.sequence),
          values: {
            sequence: item.sequence,
            kind,
            epoch: safe(item.epoch),
            summary: metrics.map((m) => `${m.label} ${m.value}`).join(" · ") || "—",
          },
          facts: [
            ...facts("训练事件", {
              执行ID: selected.attemptId,
              事件序号: item.sequence,
              阶段: kind,
              轮次: item.epoch,
            }),
            ...metrics,
          ],
        };
      }),
      {
        total: null,
        nextCursor: page.next === null ? null : String(page.next),
        empty: "此执行暂无更多上报事件",
        summary: "逐条保留上报值 · 事件不含时间戳，资源采样时间见遥测",
        visual: series.length
          ? {
              charts: [
                {
                  kind: "line",
                  title: "训练指标曲线",
                  subtitle: `本页 ${page.items.length} 条上报事件`,
                  series,
                },
              ],
            }
          : undefined,
      },
    );
  });
}

const resources = {
  cpu_cores: "进程组 CPU 核数",
  rss_bytes: "进程组 RSS 总和",
  cuda_allocated_bytes: "PyTorch 已分配显存",
  cuda_reserved_bytes: "PyTorch 保留显存",
  gpu_utilization: "整卡 GPU 利用率",
  gpu_used_mib: "整卡已用显存",
  gpu_total_mib: "整卡总显存",
  process_gpu_utilization: "进程 GPU 利用率",
  images_per_second: "原生批次吞吐",
};
const unavailable = {
  baseline_pending: "等待第二次采样",
  process_unavailable: "训练进程不可用",
  permission_denied: "采样权限不足",
  pid_reused: "进程身份已变化",
  device_unavailable: "设备采样不可用",
  invalid_value: "未取得有效数值",
  pid_namespace_unresolved: "进程与设备 PID 对应未知",
  cuda_uninitialized: "CUDA 尚未初始化",
  callback_unavailable: "原生回调未提供",
  callback_stale: "原生回调数据已过期",
  recovery_no_process: "恢复上传时无训练进程",
};

function sampleFacts(item: TelemetryItem, page: TelemetryPage) {
  const progress = item.progress;
  const eta = progress?.eta;
  const info = facts("资源采样", {
    执行ID: page.attempt_id,
    采样序号: item.sequence,
    采集时间: item.captured_at,
    接收时间: "received_at" in item ? item.received_at : null,
    阶段: labelOf(states, item.phase),
    "阶段耗时（秒）": item.phase_elapsed_seconds,
    "距回调（秒）": item.callback_age_seconds,
    已完成轮次: progress?.completed_epoch,
    计划轮次: progress?.total_epochs,
    "原生轮次耗时（秒）": progress?.native_raw?.epoch_seconds,
  });
  for (const [key, m] of Object.entries(item.metrics)) {
    const unit = page.metric_definitions[key]?.unit;
    const value =
      m.value == null ? (m.reason ? labelOf(unavailable, m.reason) : "不可用") : m.value;
    info.push(
      fact(`${labelOf(resources, key)}${unit ? `（${safe(unit)}）` : ""}`, value, "原始采样"),
    );
  }
  if (eta)
    info.push(
      ...facts("采样时估算 · 仅训练", {
        可用: eta.available,
        原因: eta.reason,
        采样周期数: eta.sample_count,
        剩余轮次: eta.remaining_epochs,
        "下限（秒）": eta.minimum_seconds,
        "上限（秒）": eta.maximum_seconds,
        收尾阶段: eta.closing,
      }),
    );
  for (const [phase, seconds] of Object.entries(progress?.phase_durations ?? {}))
    info.push(fact(labelOf(states, phase), seconds, "阶段耗时（秒）"));
  for (const cycle of progress?.cycles ?? [])
    info.push(
      fact(
        `第 ${count(cycle.epoch)} 轮`,
        `${safe(cycle.seconds)} 秒 · 可比较：${safe(cycle.comparable)} · 收尾：${safe(cycle.closing)}`,
        "训练周期",
      ),
    );
  return info;
}

export function telemetry(projectId: string, selected: Selection, overview = false): Route {
  return learningPage(
    projectId,
    overview ? "采样摘要与峰值" : "资源遥测与耗时",
    async (read, cursor) => {
      const after = cursor === null ? 0 : count(Number(cursor));
      const page = (await read(
        `${attemptPath(projectId, selected)}/telemetry${query({ after, limit: overview ? 1 : limit })}`,
      )) as TelemetryPage;
      check(
        page?.attempt_id === selected.attemptId &&
          Array.isArray(page.items) &&
          page.items.length <= limit,
        "遥测与所选执行不符",
      );
      const latest = page.summary?.latest;
      if (overview) {
        const info = facts("采样范围", {
          执行ID: page.attempt_id,
          最早保留序号: page.earliest_cursor,
          最新序号: page.latest_cursor,
        });
        for (const gap of page.gaps)
          info.push(
            fact(
              `${count(gap.after) + 1}–${count(gap.through)}`,
              gap.reason === "retention" ? "超出保留窗口" : "采集端已移除",
              "缺失序号",
            ),
          );
        if (latest) {
          if (
            Date.now() - Date.parse(latest.captured_at) > 15000 ||
            (latest.callback_age_seconds ?? 0) > 10
          )
            info.push(fact("时效", "采样或回调已过期，不作当前剩余时间估算"));
          info.push(...sampleFacts(latest, page));
        }
        for (const [key, value] of Object.entries(page.summary?.peaks ?? {})) {
          const definition = page.metric_definitions[key];
          info.push(
            fact(labelOf(resources, key), `${safe(value)} ${safe(definition?.unit)}`, "采样峰值"),
          );
        }
        for (const [key, def] of Object.entries(page.metric_definitions))
          info.push(
            fact(
              labelOf(resources, key),
              `${safe(key)} · ${safe(def.unit)} · ${safe(def.scope)} · ${safe(def.source)}`,
              "单位、范围与来源",
            ),
          );
        return details(info, {
          summary: "整卡数值包括其他进程 · 观测中断不代表训练已停止",
          choices: [{ label: "逐条采样", link: telemetry(projectId, selected) }],
        });
      }
      let last = after;
      const rows = page.items.map((item) => {
        check(count(item.sequence) > last, "遥测序号未推进，请刷新");
        last = item.sequence;
        return {
          id: String(last),
          values: {
            sequence: last,
            phase: labelOf(states, item.phase),
            created_at: safe(item.captured_at),
            epoch: safe(item.progress?.completed_epoch),
            gpu: safe(item.metrics.gpu_utilization?.value),
            seconds: safe(item.phase_elapsed_seconds),
          },
          facts: sampleFacts(item, page),
        };
      });
      const next = count(page.next_cursor);
      check(
        next >= last &&
          next <= 2147483647 &&
          page.has_more === next < count(page.latest_cursor) &&
          (!page.has_more || next > after),
      );
      const gpuPoints = page.items
        .filter((item) => typeof item.metrics.gpu_utilization?.value === "number")
        .map((item) => ({
          label: `#${item.sequence}`,
          value: item.metrics.gpu_utilization!.value as number,
        }));
      const tputPoints = page.items
        .filter((item) => typeof item.metrics.images_per_second?.value === "number")
        .map((item) => ({
          label: `#${item.sequence}`,
          value: item.metrics.images_per_second!.value as number,
        }));
      const telemetryCharts: ChartSpec[] = [];
      if (gpuPoints.length >= 2)
        telemetryCharts.push({
          kind: "line",
          title: "整卡 GPU 利用率",
          subtitle: "本页采样序列（%）",
          unit: "%",
          series: [{ name: "GPU %", tone: "accent", area: true, points: gpuPoints }],
        });
      if (tputPoints.length >= 2)
        telemetryCharts.push({
          kind: "line",
          title: "原生批次吞吐",
          subtitle: "images/s",
          unit: "img/s",
          series: [{ name: "吞吐", tone: "positive", area: true, points: tputPoints }],
        });
      return collection(
        [
          ["sequence", "采样序号"],
          ["phase", "观测阶段"],
          ["created_at", "采集时间"],
          ["epoch", "完成轮次"],
          ["gpu", "整卡 GPU %"],
          ["seconds", "阶段秒数"],
        ],
        rows,
        {
          total: null,
          nextCursor: page.has_more ? String(next) : null,
          empty: "无保留的采样记录，按 f 查看摘要",
          summary: `${page.gaps.length ? "部分采样缺失 · " : ""}f 查看最近采样、峰值与缺失范围`,
          choices: [
            { label: "最近采样、峰值与缺失范围", link: telemetry(projectId, selected, true) },
          ],
          visual: telemetryCharts.length ? { charts: telemetryCharts } : undefined,
        },
      );
    },
  );
}

export async function readEvaluation(
  read: Request,
  projectId: string,
  selected: Selection,
  cursor: string | null = null,
) {
  const report = (await read(
    `${attemptPath(projectId, selected)}/evaluation${query({ limit, cursor })}`,
  )) as TrainingEvaluationOut;
  check(
    report?.provenance?.run_id === selected.runId &&
      report.provenance.attempt_id === selected.attemptId,
    "最终评估与所选实验或执行不符",
  );
  const pagination = pageInfo(
    {
      items: report.per_class,
      total: report.per_class_total,
      has_more: report.has_more,
      next_cursor: report.next_cursor,
    },
    cursor,
  );
  return { report, pagination };
}

function evidence(report: TrainingEvaluationOut): Fact[] {
  const p = report.provenance,
    d = report.descriptor;
  const info = [
    ...metricFacts("最终评估", report.summary),
    ...facts("评估身份", {
      身份: labelOf({ verified: "已核验", unknown: "未知" }, report.identity_status),
      原因: report.reasons.map(safe).join("；"),
      兼容性摘要: report.compatibility_digest,
      实验ID: p.run_id,
      执行ID: p.attempt_id,
      配置摘要: p.config_digest,
      "报告 SHA256": p.report_sha256,
      "最佳权重 SHA256": p.weights_sha256,
      最佳轮次: d?.candidate.best_epoch,
      提供分类别指标: report.per_class_available,
      参与评估类别数: report.per_class_total,
    }),
  ];
  if (d) {
    info.push(
      ...facts("评估口径", {
        修订: d.revision,
        权重选择: d.candidate.selection,
        验证集摘要: d.benchmark.validation_digest,
        原生类别顺序: d.benchmark.classes.map(safe).join("、"),
        任务: d.evaluator.task,
        框架: d.evaluator.framework,
        版本: d.evaluator.version,
        实现: d.evaluator.implementation,
        "源码 SHA256": d.evaluator.source_sha256,
      }),
      ...parameters("实际评估选项", d.evaluator.options),
    );
    for (const [key, sem] of Object.entries(d.semantics))
      info.push(
        fact(
          safe(key),
          `${safe(sem.unit)} · ${safe(sem.minimum)}–${safe(sem.maximum)} · ${safe(sem.direction)} · 低于 ${safe(sem.unavailable_below)} 不可用`,
          "指标语义",
        ),
      );
  }
  return info;
}

export function evaluation(projectId: string, selected: Selection, classes = false): Route {
  return learningPage(
    projectId,
    classes ? "分类别最终评估" : "最佳权重最终评估",
    async (read, cursor) => {
      const { report, pagination } = await readEvaluation(read, projectId, selected, cursor);
      if (!classes)
        return details(evidence(report), {
          summary: report.per_class_available
            ? "f 查看分类别指标 · 评估不代表模型已注册或发布"
            : "此评估器未提供分类别指标",
          choices: report.per_class_available
            ? [{ label: "分类别指标", link: evaluation(projectId, selected, true) }]
            : [],
        });
      const rows = report.per_class.map((row) => {
        const metrics = metricFacts("原生类别指标", row.metrics);
        return {
          id: String(count(row.index)),
          values: {
            class_name: safe(row.name),
            index: row.index,
            summary: metrics.map((m) => `${m.label} ${m.value}`).join(" · "),
          },
          facts: [
            ...facts("原生类别", { 名称: row.name, 序号: row.index, 执行ID: selected.attemptId }),
            ...metrics,
          ],
        };
      });
      return collection(
        [
          ["class_name", "原生类别"],
          ["index", "序号"],
          ["summary", "指标"],
        ],
        rows,
        {
          ...pagination,
          empty: report.per_class_available ? "没有实际参与评估的类别" : "此评估器未提供分类别指标",
          choices: [{ label: "评估摘要与口径", link: evaluation(projectId, selected) }],
        },
      );
    },
  );
}
