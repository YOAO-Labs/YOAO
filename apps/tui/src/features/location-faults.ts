import type {
  StorageFaultList,
  StorageFaultOut,
  StorageObservationRateCounts,
  StorageObservationRates,
} from "@yoao/api-types";
import { requireStorage } from "./data-chain.ts";
import { permits } from "./governance-access.ts";
import { audit } from "./audit.ts";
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
  type Row,
} from "./desk.ts";
import { labelOf } from "./project-fields.ts";

const states = { active: "未恢复", recovered: "已恢复", all: "全部" };
const categories = {
  root_unavailable: "根目录不可用",
  access_denied: "存储访问被拒绝",
  source_changed: "原件内容变化",
  preview_failed: "预览生成失败",
};
const operations = {
  scan: "目录扫描",
  scan_content: "内容核验",
  reference_read: "原件读取",
  preview_generate: "预览生成",
};
const scopes = {
  current: "保存的观测范围匹配",
  historical: "历史配置或内容范围",
  unknown: "当前范围未确认",
};

function faultRow(
  f: StorageFaultOut,
  locationId: string,
  filter: keyof typeof states,
  canAudit: boolean,
): Row {
  check(
    f.location_id === locationId && (filter === "all" || f.state === filter),
    "故障与请求的位置或筛选状态不符",
  );
  const id = uuid(f.id);
  const category = labelOf(categories, f.category);
  const operation = labelOf(operations, f.operation);
  const state = labelOf(states, f.state);
  const source = safe(f.source_name ?? "来源记录已删除");
  const datasetId = f.dataset_id == null ? null : uuid(f.dataset_id);
  const sourceId = f.source_id == null ? null : uuid(f.source_id);
  const jobId = f.job_id == null ? null : uuid(f.job_id);
  return {
    id,
    values: {
      category,
      source,
      state,
      operation,
      failures: count(f.failure_count),
      last: safe(f.last_failed_at),
    },
    facts: [
      ...facts("故障观测", {
        "故障 ID": id,
        类别: category,
        操作: operation,
        状态: state,
        范围: labelOf(scopes, f.scope_status),
        节点: f.node_id,
        已记录失败次数: f.failure_count,
        首次失败: f.first_failed_at,
        最近失败: f.last_failed_at,
        [f.state === "active" ? "上次恢复观测" : "恢复观测"]: f.recovered_at,
        处理方: labelOf(
          { platform_admin: "平台管理员", dataset_admin: "数据集管理员" },
          f.responsible_role,
        ),
        处理人: f.responsible_user_id ?? "未指定个人",
      }),
      ...facts("关联记录", {
        来源: source,
        "来源 ID": sourceId,
        "数据集 ID": datasetId,
        "后台任务 ID": jobId,
        "扫描轮次 ID": f.run_id,
        "登记 ID": f.registration_id,
        "任务 ID": f.task_id,
        "样本 ID": f.item_id,
        "资产 ID": f.asset_id,
      }),
    ],
    choices: canAudit
      ? [
          {
            label: "故障转换记录",
            drill: true,
            link: audit({ target_type: "storage_location", detail: `fault_id=${id}` }),
          },
        ]
      : undefined,
    link:
      datasetId && sourceId
        ? { kind: "source", datasetId, sourceId }
        : jobId
          ? { kind: "job", id: jobId }
          : undefined,
  };
}

function utc(value: string) {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(value)) return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19)
    ? time
    : NaN;
}

function failureRate(data: StorageObservationRateCounts) {
  const {
    success_count: success,
    failure_count: failures,
    total_count: total,
    failure_rate: rate,
  } = data;
  check(count(success) + count(failures) === count(total), "故障尝试次数不一致");
  if (total === 0) {
    check(rate === null);
    return "暂无完成尝试";
  }
  check(
    typeof rate === "number" && rate >= 0 && rate <= 1 && Math.abs(rate - failures / total) <= 1e-9,
    "故障比率与次数不符",
  );
  if (rate > 0 && rate < 0.0001) return "<0.01%";
  if (rate < 1 && rate > 0.9999) return ">99.99%";
  return `${Number((rate * 100).toFixed(2))}%`;
}

function rateFacts(rates: StorageObservationRates | null | undefined) {
  if (!rates) return facts("当日观测", { 统计: "暂无当日统计，不能推断实时健康" });
  const start = utc(rates.window_start);
  const end = utc(rates.window_end);
  check(
    rates.timezone === "UTC" &&
      rates.coverage === "recorded_attempts_only" &&
      rates.unit === "attempt" &&
      utc(rates.measured_at) === end &&
      start % 86400000 === 0 &&
      start <= end &&
      end - start < 86400000,
    "故障统计时间范围不符",
  );
  const info = facts("当日观测（UTC）", {
    开始: rates.window_start,
    截至: rates.window_end,
    口径: "只统计已记录的完成尝试，可能包含旧配置。状态筛选不改变汇总。无故障记录不等于实时健康。",
  });
  for (const [label, data] of [
    ["原件读取", rates.original_read],
    ["预览生成", rates.preview_generate],
  ] as const) {
    info.push(
      ...facts(label, {
        失败率: failureRate(data),
        完成尝试: data.total_count,
        成功: data.success_count,
        失败: data.failure_count,
      }),
    );
  }
  return info;
}

export function faults(id: string, filter: keyof typeof states | "rates" = "active"): Route {
  return {
    title: filter === "rates" ? "当日故障率" : `来源故障 · ${states[filter]}`,
    async load(read, cursor, actor) {
      requireStorage(actor);
      const params = query({
        state: filter === "rates" ? "all" : filter,
        limit: filter === "rates" ? 1 : limit,
        cursor,
        include_total: true,
      });
      const page = (await read(
        `/storage-locations/${uuid(id)}/faults${params}`,
      )) as StorageFaultList;
      const pagination = pageInfo(page, cursor);
      const summary = `未恢复 ${count(page.counts.active)} · 已恢复 ${count(page.counts.recovered)}`;
      const choices = (["active", "recovered", "all", "rates"] as const).map((key) => ({
        label: key === "rates" ? "当日故障率" : states[key],
        link: faults(id, key),
      }));
      if (filter === "rates") {
        check(
          page.items.every((f) => f.location_id === id),
          "故障与请求的位置不符",
        );
        return details(
          [
            ...facts("故障状态", { 未恢复: page.counts.active, 已恢复: page.counts.recovered }),
            ...rateFacts(page.rates),
          ],
          { summary, choices },
        );
      }
      return collection(
        [
          ["category", "故障"],
          ["source", "来源"],
          ["state", "状态"],
          ["operation", "操作"],
          ["failures", "失败次数"],
          ["last", "最近失败"],
        ],
        page.items.map((item) => faultRow(item, id, filter, permits(actor, "teamRoot"))),
        {
          ...pagination,
          choices,
          summary: `${summary} · 已恢复只表示同一范围曾成功`,
          empty: "暂无匹配的故障观测",
        },
      );
    },
  };
}
