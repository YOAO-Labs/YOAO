import type {
  DatasetQualityRunList,
  DatasetQualityRunOut,
  DatasetQualityResultList,
  DatasetQualityResultOut,
  QualityReviewBatchList,
  QualityReviewBatchOut,
  QualityReviewMemberList,
  QualityReviewMemberOut,
  QualityReviewQuery,
} from "@yoao/api-types";
import { managedDataset } from "./data-chain.ts";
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
  type Choice,
  type Content,
  type Route,
  type Row,
} from "./desk.ts";
import type { Fact } from "./model.ts";
import type { Request } from "./projects.ts";

const findings = {
  decode_failed: "图片无法解码",
  dimensions_out_of_range: "尺寸超出范围",
  exact_duplicate: "精确重复",
  skipped: "未检测",
};
const reviews = { open: "待复核", confirmed: "已确认", dismissed: "已忽略" };
const statuses = {
  preview: "未确认预览（尚未执行）",
  pending: "等待执行",
  running: "执行中",
  completed: "已完成",
  partial: "部分完成",
  cancelled: "已取消",
  failed: "已中断",
};
const resultStates = { pending: "等待检测", skipped: "未检测", checked: "已检测" };
const outcomes = {
  pending: "等待处理",
  applied: "已复核",
  conflict: "冲突，已跳过",
  blocked: "检测未完成，已跳过",
};
const reasons = {
  path_unavailable: "源路径缺失或不可达",
  permission_denied: "源文件访问被拒绝",
  filesystem_unavailable: "文件系统不可用",
  directory_identity_changed: "目录身份已变化",
  root_identity_changed: "存储根身份已变化",
  path_changed: "源路径已变化",
  content_unverified: "尚无可信内容身份",
  media_not_supported: "本轮仅检测图片",
  item_removed: "样本已删除",
  content_mismatch: "原图字节已变化",
  source_changed: "源文件已变化",
  content_binding_changed: "内容绑定已变化",
  source_unavailable: "来源不可用",
  location_unavailable: "存储位置不可用",
  no_readable_original: "无可读原图",
  content_source_unavailable: "原图读取失败",
  source_missing: "源文件缺失",
  file_missing: "源文件缺失",
  worker_read_not_verified: "执行节点未核验此目录",
  image_format_unsupported: "图片编码暂不支持",
  invalid_image: "图片无法解码",
  image_pixel_budget_exceeded: "图片超过像素预算",
  content_too_large: "原图超过读取预算",
  content_read_timeout: "原图读取超时",
  snapshot_capacity_exceeded: "读取容量繁忙",
  access_revoked: "当前执行权限已失效",
  worker_failed: "执行中断，保留已完成项",
  cancelled: "已取消，保留已完成项",
  dataset_archived: "数据集已归档",
  dataset_lifecycle_changed: "数据集状态已变化",
  dataset_busy: "数据集繁忙",
  evidence_or_review_changed: "证据或复核修订已变化",
  result_pending: "检测尚未完成",
};

function label(labels: Record<string, string>, code: unknown) {
  check(typeof code === "string" && code.length > 0);
  return Object.hasOwn(labels, code) ? labels[code] : safe(code);
}

function reason(code: unknown) {
  if (code == null) return null;
  const text = label(reasons, code);
  return typeof code === "string" && Object.hasOwn(reasons, code) ? `${text}（${code}）` : text;
}

function object(value: unknown): asserts value is Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value));
}

function optionalCount(value: unknown) {
  return value == null ? null : count(value);
}

function sha(value: unknown) {
  check(
    typeof value === "string" && /^[a-f0-9]{64}$/.test(value),
    "SHA-256 应为 64 位十六进制字符",
  );
  return value;
}

function qualityRoute(
  datasetId: string,
  title: string,
  load: (read: Request, base: string, cursor: string | null) => Promise<Content>,
): Route {
  return {
    title,
    async load(read, cursor, actor) {
      await managedDataset(read, actor, datasetId, "quality");
      return load(read, `/datasets/${datasetId}/quality-runs`, cursor);
    },
  };
}

function paging(cursor: string | null, filters?: QualityReviewQuery) {
  return query({ limit, cursor, include_total: true, ...filters });
}

function progress(data: DatasetQualityRunOut | QualityReviewBatchOut) {
  const processed = count(data.processed),
    total = count(data.total);
  check(processed <= total && typeof data.created_at === "string");
  object(data.summary);
  const status = label(statuses, data.status);
  const values = { created: safe(data.created_at), status, progress: `${processed} / ${total}` };
  return {
    values,
    facts: facts("执行", {
      状态: status,
      已处理: processed,
      总数: total,
      原因: reason(data.error_code),
      创建时间: data.created_at,
      完成时间: data.completed_at,
      异步作业ID: data.async_job_id === null ? null : uuid(data.async_job_id),
    }),
  };
}

function report(row: Row, links: Choice[], jobId: string | null) {
  if (jobId !== null) links.push({ label: "异步作业详情", link: { kind: "job", id: uuid(jobId) } });
  const content = details(
    [...links.map(({ label }) => ({ group: "查看", label, value: "按 Enter 打开" })), ...row.facts],
    { summary: `${row.values.created} · ${row.values.status} · 已处理 ${row.values.progress}` },
  );
  links.forEach(({ link }, index) => {
    content.items[index].link = link;
  });
  return content;
}

function settings(rule: unknown, config: unknown) {
  object(config);
  check(typeof rule === "string");
  function range(min: unknown, max: unknown) {
    const start = count(min),
      end = count(max);
    check(start > 0 && start <= end && end <= 100000);
    return `${start}–${end} px`;
  }
  return facts("检测设置", {
    规则版本: rule,
    宽度: range(config.min_width, config.max_width),
    高度: range(config.min_height, config.max_height),
  });
}

function runRow(run: DatasetQualityRunOut, datasetId: string): Row {
  check(run?.dataset_id === datasetId, "检测轮次与数据集不符");
  const id = uuid(run.id);
  const execution = progress(run);
  const s = run.summary;
  const issues = optionalCount(s.issue_count),
    groups = optionalCount(s.duplicate_group_count);
  return {
    id,
    values: { ...execution.values, issues: safe(issues), groups: safe(groups) },
    facts: [
      ...execution.facts,
      ...facts("检测结果", {
        已检测: optionalCount(s.checked_count),
        解码或尺寸异常: issues,
        重复组: groups,
        重复成员: optionalCount(s.duplicate_member_count),
        未检测: optionalCount(s.skipped_count),
      }),
      ...settings(run.rule_version, run.config),
      ...facts("轮次", { 数据集ID: datasetId, 轮次ID: id }),
    ],
  };
}

export function quality(datasetId: string): Route {
  return qualityRoute(datasetId, "质量检测历史", async (read, base, cursor) => {
    const page = (await read(base + paging(cursor))) as DatasetQualityRunList;
    const info = pageInfo(page, cursor);
    const rows = page.items.map((run) => {
      const row = runRow(run, datasetId);
      row.link = runDetail(datasetId, row.id);
      return row;
    });
    return collection(
      [
        ["created", "创建时间"],
        ["status", "状态"],
        ["progress", "已处理 / 总数"],
        ["issues", "解码或尺寸异常"],
        ["groups", "重复组"],
      ],
      rows,
      { ...info, empty: "当前数据集暂无质量检测记录" },
    );
  });
}

function runDetail(datasetId: string, runId: string) {
  return qualityRoute(datasetId, "质量检测轮次", async (read, base) => {
    const run = (await read(`${base}/${uuid(runId)}`)) as DatasetQualityRunOut;
    check(run?.id === runId, "检测轮次与请求不符");
    return report(
      runRow(run, datasetId),
      [
        { label: "检测结果", link: results(datasetId, runId) },
        { label: "批量复核历史", link: batches(datasetId, runId) },
      ],
      run.async_job_id,
    );
  });
}

function evidence(data: Record<string, unknown>, historical: unknown, group: string) {
  check(
    typeof data.file_name === "string" &&
      typeof data.bytes_verified === "boolean" &&
      typeof historical === "boolean",
  );
  check(Array.isArray(data.findings));
  const itemId = uuid(data.item_id);
  const state = label(resultStates, data.state);
  const issues = data.findings.map((code) => label(findings, code));
  const digest = data.sha256 == null ? null : sha(data.sha256);
  const duplicates = count(data.duplicate_count);
  const revision = count(data.review_revision);
  const why = reason(data.reason_code);
  let result = data.state === "checked" ? issues.join("、") || "解码与尺寸正常" : state;
  if (why && data.state === "skipped") result += ` · ${why}`;
  if (duplicates > 1) {
    check(data.bytes_verified && digest !== null);
    result += ` · 精确重复 ${duplicates} 项`;
  }
  return {
    itemId,
    revision,
    values: { file: safe(data.file_name), result, evidence: historical ? "历史证据" : group },
    facts: facts(group, {
      文件名: data.file_name,
      样本ID: itemId,
      资产ID: data.asset_id == null ? null : uuid(data.asset_id),
      历史证据: historical ? "是，样本绑定已变化或删除，复核决定不转移到新内容" : false,
      状态: state,
      检测结果: result,
      原因: why,
      观测时间: data.observed_at,
      "宽度（px）": optionalCount(data.width),
      "高度（px）": optionalCount(data.height),
      "大小（字节）": optionalCount(data.size_bytes),
      "SHA-256": digest ?? "尚无可信身份",
      本轮完整字节核验: data.bytes_verified,
      同组成员数: duplicates,
    }),
  };
}

function resultRow(
  data: DatasetQualityResultOut,
  datasetId: string,
  runId: string,
  filters: QualityReviewQuery,
): Row {
  check(data?.run_id === runId, "检测结果与轮次不符");
  const id = uuid(data.id);
  const proof = evidence(data, data.stale, "检测证据");
  const review = label(reviews, data.review_state);
  const finding = filters.finding;
  check(
    (!filters.review || data.review_state === filters.review) &&
      (!filters.sha256 || (data.bytes_verified && data.sha256 === filters.sha256)) &&
      (!finding ||
        (finding === "exact_duplicate"
          ? data.duplicate_count > 1
          : finding === "skipped"
            ? data.state === "skipped"
            : data.findings.includes(finding))),
    "检测结果与筛选条件不符",
  );
  check(typeof data.review_note === "string");
  return {
    id,
    link: { kind: "sample", datasetId, itemId: proof.itemId },
    values: { ...proof.values, review },
    facts: [
      ...proof.facts,
      ...facts("复核", {
        复核状态: review,
        复核备注: data.review_note,
        复核修订: proof.revision,
        复核人ID: data.reviewed_by === null ? null : uuid(data.reviewed_by),
        复核时间: data.reviewed_at,
        轮次ID: runId,
        结果ID: id,
      }),
    ],
  };
}

function results(datasetId: string, runId: string, filters: QualityReviewQuery = {}): Route {
  const apply = (patch: QualityReviewQuery) => results(datasetId, runId, { ...filters, ...patch });
  const route = qualityRoute(datasetId, "检测结果", async (read, base, cursor) => {
    const page = (await read(
      `${base}/${uuid(runId)}/results${paging(cursor, filters)}`,
    )) as DatasetQualityResultList;
    const info = pageInfo(page, cursor);
    const groups = new Set<string>();
    const choices: Choice[] = [{ label: "清空全部筛选", link: results(datasetId, runId) }];
    if (filters.sha256) choices.push({ label: "清除 SHA-256 筛选", link: apply({ sha256: null }) });
    choices.push({ label: "全部检测结果", link: apply({ finding: null }) });
    for (const finding of Object.keys(findings) as (keyof typeof findings)[]) {
      choices.push({ label: findings[finding], link: apply({ finding }) });
    }
    choices.push({ label: "全部复核状态", link: apply({ review: null }) });
    for (const review of Object.keys(reviews) as (keyof typeof reviews)[]) {
      choices.push({ label: reviews[review], link: apply({ review }) });
    }
    const rows = page.items.map((data) => {
      const row = resultRow(data, datasetId, runId, filters);
      const digest = data.sha256;
      if (!filters.sha256 && data.duplicate_count > 1 && digest && !groups.has(digest)) {
        groups.add(digest);
        choices.push({
          label: `重复组 ${digest.slice(0, 12)} · ${data.duplicate_count} 项`,
          hint: String(row.values.file),
          link: apply({ sha256: digest }),
        });
      }
      return row;
    });
    return collection(
      [
        ["file", "样本"],
        ["result", "检测结果"],
        ["review", "复核"],
        ["evidence", "证据"],
      ],
      rows,
      {
        ...info,
        choices,
        empty: "没有符合筛选条件的检测结果",
        summary: [
          filters.finding ? findings[filters.finding] : "全部检测结果",
          filters.review ? reviews[filters.review] : "全部复核状态",
          filters.sha256 ? `SHA-256 ${filters.sha256}` : null,
        ]
          .filter(Boolean)
          .join(" · "),
        counts: "Enter 查看样本 · i 查看证据与复核备注 · f 筛选或查看重复组 · / 按 SHA-256 查找",
      },
    );
  });
  route.search = {
    label: "按已核验内容 SHA-256 查找",
    value: filters.sha256 ?? "",
    apply: (text) => apply({ sha256: text.trim() ? sha(text.trim().toLowerCase()) : null }),
  };
  return route;
}

function scopeFacts(batch: QualityReviewBatchOut): Fact[] {
  const { selection, proof } = batch;
  object(selection);
  object(proof);
  const scope = label({ selected: "勾选结果", filtered: "筛选结果" }, selection.scope);
  const filters = selection.query;
  object(filters);
  return [
    ...facts("固定范围", {
      选择方式: scope,
      检测筛选: filters.finding == null ? null : label(findings, filters.finding),
      复核筛选: filters.review == null ? null : label(reviews, filters.review),
      "SHA-256 筛选": filters.sha256 == null ? null : sha(filters.sha256),
    }),
    ...settings(proof.rule_version, proof.config),
  ];
}

function batchRow(data: QualityReviewBatchOut, runId: string): Row {
  check(data?.quality_run_id === runId, "复核批次与检测轮次不符");
  const id = uuid(data.id);
  const execution = progress(data);
  const s = data.summary;
  check(typeof data.note === "string" && (s.partial == null || typeof s.partial === "boolean"));
  const decision = label(reviews, data.decision);
  return {
    id,
    values: { ...execution.values, decision },
    facts: [
      ...execution.facts,
      ...facts("批量复核", {
        复核决定: decision,
        复核备注: data.note,
        固定成员: data.total,
        可复核: count(data.actionable_count),
        已复核: optionalCount(s.applied_count),
        冲突: optionalCount(s.conflict_count),
        阻止: optionalCount(s.blocked_count),
        部分完成: s.partial,
        历史证据数: count(data.historical_count),
        创建人ID: data.created_by === null ? null : uuid(data.created_by),
        预览过期时间: data.expires_at,
        轮次ID: runId,
        批次ID: id,
      }),
      ...scopeFacts(data),
    ],
  };
}

function batches(datasetId: string, runId: string) {
  return qualityRoute(datasetId, "批量复核历史", async (read, base, cursor) => {
    const page = (await read(
      `${base}/${uuid(runId)}/review-batches${paging(cursor)}`,
    )) as QualityReviewBatchList;
    const info = pageInfo(page, cursor);
    const rows = page.items.map((data) => {
      const row = batchRow(data, runId);
      row.link = batchDetail(datasetId, runId, row.id);
      return row;
    });
    return collection(
      [
        ["created", "创建时间"],
        ["decision", "复核决定"],
        ["status", "状态"],
        ["progress", "已处理 / 固定成员"],
      ],
      rows,
      { ...info, empty: "本轮暂无批量复核记录" },
    );
  });
}

function batchDetail(datasetId: string, runId: string, batchId: string) {
  return qualityRoute(datasetId, "批量复核记录", async (read, base) => {
    const path = `${base}/${uuid(runId)}/review-batches/${uuid(batchId)}`;
    const batch = (await read(path)) as QualityReviewBatchOut;
    check(batch?.id === batchId, "复核批次与请求不符");
    return report(
      batchRow(batch, runId),
      [{ label: "固定成员", link: members(datasetId, runId, batchId) }],
      batch.async_job_id,
    );
  });
}

function memberRow(member: QualityReviewMemberOut, datasetId: string, batchId: string): Row {
  const id = uuid(member?.id);
  object(member.snapshot);
  const proof = evidence(member.snapshot, member.snapshot.historical, "预览固定证据");
  const outcome = label(outcomes, member.state);
  const revision = optionalCount(member.applied_revision);
  return {
    id,
    link: { kind: "sample", datasetId, itemId: proof.itemId },
    values: { ...proof.values, outcome, revision: `${proof.revision} → ${safe(revision)}` },
    facts: [
      ...facts("批次成员", {
        处理结果: outcome,
        原因: reason(member.reason_code),
        固定修订: proof.revision,
        应用后修订: revision,
        处理时间: member.processed_at,
        结果ID: uuid(member.result_id),
        批次ID: batchId,
        成员ID: id,
      }),
      ...proof.facts,
    ],
  };
}

function members(datasetId: string, runId: string, batchId: string) {
  return qualityRoute(datasetId, "批量复核固定成员", async (read, base, cursor) => {
    const path = `${base}/${uuid(runId)}/review-batches/${uuid(batchId)}/members`;
    const page = (await read(path + paging(cursor))) as QualityReviewMemberList;
    const info = pageInfo(page, cursor);
    return collection(
      [
        ["file", "样本"],
        ["outcome", "处理结果"],
        ["revision", "修订变化"],
        ["evidence", "证据"],
        ["result", "检测结果"],
      ],
      page.items.map((member) => memberRow(member, datasetId, batchId)),
      {
        ...info,
        summary: "证据固定于预览时，复核决定不转移到新内容。Enter 查看当前样本。",
      },
    );
  });
}
