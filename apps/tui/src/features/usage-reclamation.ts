import type {
  ManagedOriginalReclaimHistory,
  ManagedOriginalReclaimItem,
  ManagedOriginalReclamationPreview,
  ManagedOriginalRetentionHold,
  ManagedOriginalRetentionState,
  ManagedOriginalRetentionSummary,
  ManagedOriginalVerificationHistory,
  ManagedOriginalVerificationItem,
  ReferenceReconciliationOut,
} from "@yoao/api-types";
import { bytes, requireStorage, storedPath } from "./data-chain.ts";
import { reclamationActions, startReconciliationReview } from "./governance-writes.ts";
import {
  check,
  collection,
  count,
  facts,
  limit,
  pageInfo,
  query,
  safe,
  uuid,
  type Route,
  type Row,
} from "./desk.ts";
import { label, reason, state } from "./usage-reasons.ts";

type Assertion = ManagedOriginalReclamationPreview["items"][number];
const protectionStates = { retained: "保留中", protected: "仍有保护要求", blocked: "资格待核实" };
const identityStates = {
  current: "当前配置匹配",
  unknown: "存储身份未确认",
  mismatch: "存储配置已变化",
};
const holdKinds = { backup: "备份保留", migration: "迁移观察" };
const phases = {
  claimed: "已认领，等待读取",
  reading: "完整读取中",
  delete_intent: "已登记删除责任",
  delete_ack: "已收到删除应答",
  absence_verified: "已验证准确版本缺失",
  settled: "已收尾",
};
const outcomes = {
  matched: "本次完整匹配",
  missing: "读取时未找到",
  changed: "内容或条件已变化",
  unverifiable: "本次无法核验",
  failed: "失败",
  cancelled: "已取消",
  deleted: "准确版本已回收",
  already_absent: "准确版本已缺失",
  unknown: "删除结果待确认",
};
const references = {
  total_assertions: "退休记录",
  physical_groups: "物理对象组",
  protected_groups: "受引用保护",
  retained_groups: "保留中",
  blocked_groups: "待核实或阻断",
  unreferenced_groups: "未发现引用",
};
const unknownReferences = {
  unknown_training_versions: "训练快照",
  unknown_active_learning_rounds: "主动学习历史",
  unknown_reference_aliases: "引用别名",
  unknown_operations: "无法定位的活动读取",
};

function referenceAudit(): Route {
  return {
    title: "周期引用核对",
    async load(read, _cursor, actor) {
      requireStorage(actor, true);
      const data = (await read(
        "/storage/managed-original-reference-reconciliation",
      )) as ReferenceReconciliationOut;
      check(
        data &&
          typeof data.status === "string" &&
          Array.isArray(data.deltas) &&
          data.counts &&
          data.unknown,
      );
      const job = data.async_job_id == null ? null : uuid(data.async_job_id);
      const status = state(data.status);
      const rows: Row[] = [
        {
          id: "audit",
          values: { metric: "最近一轮", value: status, before: "—", change: "—" },
          facts: facts("周期引用核对", {
            状态: status,
            错误原因: reason(data.error_code),
            计数观测时间: data.measured_at,
            最近成功: data.last_success_at,
            作业: job,
            范围: "每日核对已登记原件的数据库引用与保留关系，不读取或自动删除对象。",
            限制: "核对失败时保留旧结果。未知不表示零引用，未发现引用不表示允许删除。",
          }),
          link: job ? { kind: "job", id: job } : undefined,
        },
      ];
      for (const [key, metric] of Object.entries(references)) {
        if (!Object.hasOwn(data.counts, key)) continue;
        const value = count(data.counts[key]);
        const delta = data.deltas.find((item) => item.metric === key);
        if (delta)
          check(count(delta.after) === value && value - count(delta.before) === delta.change);
        const before = delta?.before ?? "—";
        const change =
          delta && Number(delta.change) > 0 ? `+${delta.change}` : (delta?.change ?? "—");
        rows.push({
          id: key,
          values: { metric, value, before, change },
          facts: facts(metric, {
            最近观测: value,
            上次成功: before,
            变化: change,
            观测时间: data.measured_at,
          }),
        });
      }
      for (const [key, name] of Object.entries(unknownReferences)) {
        if (!Object.hasOwn(data.unknown, key)) continue;
        const value = count(data.unknown[key]);
        rows.push({
          id: key,
          values: { metric: `未知 · ${name}`, value, before: "—", change: "—" },
          facts: facts("未知覆盖", {
            [name]: value,
            观测时间: data.measured_at,
            限制: "未知不能视为零引用",
          }),
        });
      }
      return collection(
        [
          ["metric", "核对项"],
          ["value", "最近观测"],
          ["before", "差异前值"],
          ["change", "变化"],
        ],
        rows,
        {
          summary:
            data.status === "failed"
              ? "核对失败，保留结果不代表当前状态"
              : "未发现引用不等于允许删除",
          ...(actor.role === "super_admin" && data.status !== "pending" && data.status !== "running"
            ? {
                actions: [
                  {
                    label: "启动引用对账（异步 202）",
                    hint: "只读核对数据库引用与保留关系，不删除对象",
                    select: () => startReconciliationReview(actor),
                  },
                ],
              }
            : {}),
        },
      );
    },
  };
}

function protection(data: Assertion | ManagedOriginalRetentionSummary) {
  check(typeof data.indefinite_retention === "boolean" && data.retain_until !== undefined);
  return {
    本条保留至: data.retain_until ?? "无限期保护",
    共同保护至: data.indefinite_retention
      ? "无限期保护"
      : (data.effective_retain_until ?? "期限未知"),
    相关记录: count(data.peer_assertions),
    有效备份保留: count("backup_holds" in data ? data.backup_holds : data.declared_backup_holds),
    有效迁移观察: count(
      "migration_holds" in data ? data.migration_holds : data.declared_migration_holds,
    ),
    范围: "同桶同键保守归组，不证明为相同物理副本。仅含已登记的保留要求。",
  };
}

function blockers(codes: string[]) {
  check(Array.isArray(codes));
  return codes.map((code, i) => ({
    group: "阻断原因",
    label: `条件 ${i + 1}`,
    value: reason(code),
  }));
}

function assertionRow(item: Assertion, measuredAt: string): Row {
  const id = uuid(item.id);
  check(
    typeof item.policy_candidate === "boolean" &&
      ((item.owner_type === "dataset_asset" && item.auxiliary_original_id === null) ||
        (item.owner_type === "dataset_auxiliary" &&
          item.dataset_item_id === null &&
          item.asset_id === null)),
  );
  const identity =
    item.owner_type === "dataset_asset"
      ? { 历史样本: uuid(item.dataset_item_id), 内容身份: uuid(item.asset_id) }
      : { 辅助原件: uuid(item.auxiliary_original_id) };
  const status = label(protectionStates, item.status);
  const size = item.size_bytes == null ? "大小未知" : bytes(item.size_bytes);
  const roots = item.roots;
  return {
    id,
    values: {
      record: `${item.owner_type === "dataset_asset" ? "样本" : "辅助"} · ${id.slice(0, 8)}`,
      status,
      candidate: safe(item.policy_candidate),
      size,
      time: safe(item.retired_at),
    },
    facts: [
      ...facts("退休记录", {
        状态: status,
        策略候选: item.policy_candidate,
        记录: id,
        历史数据集: uuid(item.dataset_id),
        ...identity,
        关系移除: item.retired_at,
        记录大小: size,
        存储身份: label(identityStates, item.identity_state),
        策略修订: count(item.policy_revision),
        观测时间: measuredAt,
        限制: "配置匹配不证明现场存在或内容已核验；策略候选不表示允许删除。",
      }),
      ...blockers(item.blockers),
      ...facts("保留关系", protection(item)),
      ...facts("保护引用", {
        内容位置: count(roots.asset_locations),
        数据集样本: count(roots.dataset_items),
        任务: count(roots.tasks),
        任务数据集关联: count(roots.task_dataset_links),
        训练版本: count(roots.training_versions),
        主动学习历史: count(roots.active_learning_roots),
        桶归属不明的旧任务: count(roots.ambiguous_legacy_tasks),
      }),
    ],
    link: retirement(id, "retention"),
  };
}

export function reclamation(): Route {
  return {
    title: "托管原件保留与回收",
    async load(read, cursor, actor) {
      requireStorage(actor, true);
      const data = (await read(
        `/storage/managed-original-reclamation${query({ limit, cursor })}`,
      )) as ManagedOriginalReclamationPreview;
      check(
        data?.scope === "registered_managed_original_retirement_assertions" &&
          data.unit === "retirement_assertion" &&
          data.execution_permission === false &&
          data.reclaimable_bytes === null &&
          Number.isFinite(Date.parse(data.measured_at)) &&
          data.counts,
        "保留记录的观测范围不符，无法确认回收限制",
      );
      const paging = pageInfo(data, cursor);
      const c = data.counts;
      const total = count(c.total_assertions);
      const candidates = count(c.policy_candidate_assertions);
      const size = bytes(c.known_asserted_bytes);
      const rows: Row[] = [
        {
          id: "assertions",
          values: {
            record: "汇总 · 引用核对",
            status: `共 ${total} 条`,
            candidate: candidates,
            size,
            time: safe(data.measured_at),
          },
          facts: facts("保留记录汇总", {
            观测时间: data.measured_at,
            记录总数: total,
            策略候选: candidates,
            保留中: count(c.retained_assertions),
            仍有保护要求: count(c.protected_assertions),
            资格待核实: count(c.blocked_assertions),
            已知大小合计: size,
            大小未知记录: count(c.unknown_size_assertions),
            可释放容量: "未知，同一原件可能重复计入",
            无法解析的训练快照: count(c.unknown_training_versions),
            无法解析的主动学习历史: count(c.unknown_active_learning_rounds),
            范围: "仅已登记的托管原件退休记录。历史定位未回填，不含外部原件、缓存和训练副本。",
            引用: "仅支持可解析的训练快照、已记录的主动学习成员与来源快照。未知不代表零引用。",
            限制: "未检查现场对象或独占归属，未登记的备份和迁移要求未知。不提供物理删除许可。",
          }),
          link: referenceAudit(),
        },
      ];
      for (const item of data.items) rows.push(assertionRow(item, data.measured_at));
      return collection(
        [
          ["record", "退休记录"],
          ["status", "保护状态"],
          ["candidate", "策略候选"],
          ["size", "记录大小"],
          ["time", "观测 / 移除时间"],
        ],
        rows,
        {
          ...paging,
          total,
          counts: `本页记录 ${data.items.length} 条 · 共 ${total} 条 · 策略候选 ${candidates} 条`,
          summary: total
            ? "首行查看引用核对 · 选记录查看保留、核验与回收历史"
            : "暂无登记记录，不代表没有遗留原件或保护要求",
        },
      );
    },
  };
}

const views = {
  retention: "保留要求",
  verifications: "内容核验历史",
  reclaims: "准确版本回收历史",
};
function retirement(id: string, view: keyof typeof views): Route {
  return {
    title: `${views[view]} · ${id.slice(0, 8)}`,
    async load(read, cursor, actor) {
      requireStorage(actor, true);
      const data = (await read(
        `/storage/managed-original-retirements/${uuid(id)}/${view}${query({ limit, cursor })}`,
      )) as
        | ManagedOriginalRetentionState
        | ManagedOriginalVerificationHistory
        | ManagedOriginalReclaimHistory;
      check(
        data?.retirement_id === id && Number.isFinite(Date.parse(data.measured_at)),
        "服务器返回的退休记录与请求不符",
      );
      const choices = [
        { label: views.retention, link: retirement(id, "retention") },
        { label: views.verifications, link: retirement(id, "verifications") },
        { label: views.reclaims, link: retirement(id, "reclaims") },
      ];
      if (view === "retention") {
        check(
          "holds" in data &&
            data.coverage === "declared_requirements_only" &&
            data.execution_permission === false &&
            count(data.policy_revision) > 0,
        );
        const total = count(data.total_holds);
        const paging = pageInfo(
          { items: data.holds, total, has_more: data.has_more, next_cursor: data.next_cursor },
          cursor,
        );
        const policy = protection(data.summary);
        const rows: Row[] = [
          {
            id: "policy",
            values: {
              kind: "共同保护至",
              status: safe(policy.共同保护至),
              code: `修订 ${data.policy_revision}`,
              source: id.slice(0, 8),
            },
            facts: facts("保留策略", {
              退休记录: id,
              策略修订: data.policy_revision,
              观测时间: data.measured_at,
              ...policy,
              登记要求总数: total,
              删除许可: false,
            }),
          },
        ];
        for (const hold of data.holds) rows.push(holdRow(hold, id));
        return collection(
          [
            ["kind", "保留要求"],
            ["status", "期限 / 状态"],
            ["code", "修订 / 参考编号"],
            ["source", "登记记录"],
          ],
          rows,
          {
            ...paging,
            choices,
            counts: `本页要求 ${data.holds.length} 条 · 共 ${total} 条`,
            summary: "f 切换保留、核验与回收 · 首行为保留策略",
          },
        );
      }
      check(!("holds" in data));
      const verify = view === "verifications";
      const allowed = "can_start" in data ? data.can_start : data.can_preview;
      check(
        typeof allowed === "boolean" &&
          (verify
            ? "can_start" in data &&
              data.scope === "registered_retirement_assertion_only" &&
              data.execution_permission === false
            : "can_preview" in data),
      );
      check(count(data.max_bytes) > 0 && count(data.timeout_seconds) > 0);
      const paging = pageInfo(data, cursor);
      const condition = verify ? "核验启动条件" : "回收预览条件";
      const rows: Row[] = [
        {
          id: "conditions",
          values: {
            record: condition,
            status: allowed ? "满足" : "未满足",
            result: `${data.blockers.length} 项阻断`,
            time: safe(data.measured_at),
          },
          facts: [
            ...facts("条件观测", {
              退休记录: id,
              观测时间: data.measured_at,
              [condition]: allowed,
              完整读取上限: bytes(data.max_bytes),
              协作截止秒数: data.timeout_seconds,
              限制: verify
                ? "仅针对本条退休记录。本次匹配不证明当前仍可用，也不授予删除权限。"
                : "可预览不等于允许删除。任务结束不代表删除成功或操作已收尾。",
            }),
            ...blockers(data.blockers),
          ],
        },
      ];
      for (const item of data.items) {
        check(verify === "context_matches" in item);
        rows.push(attemptRow(item, data.blockers));
      }
      const actions = reclamationActions(id, verify ? "verifications" : "reclaims", allowed, actor);
      return collection(
        [
          ["record", "条件 / 记录"],
          ["status", "状态"],
          ["result", "结果"],
          ["time", "观测 / 申请时间"],
        ],
        rows,
        {
          ...paging,
          choices,
          counts: `本页历史 ${data.items.length} 条${paging.total == null ? "" : ` · 共 ${paging.total} 条`}`,
          summary: "首行查看条件与阻断原因 · f 切换历史",
          ...(actions.length ? { actions } : {}),
        },
      );
    },
  };
}

function holdRow(hold: ManagedOriginalRetentionHold, anchor: string): Row {
  const source = uuid(hold.retirement_id);
  const kind = label(holdKinds, hold.kind);
  const status = hold.released_at == null ? "有效，需显式解除" : "已解除";
  return {
    id: uuid(hold.id),
    values: { kind, status, code: safe(hold.reference_code), source: source.slice(0, 8) },
    facts: facts(kind, {
      状态: status,
      参考编号: hold.reference_code,
      原因: hold.reason,
      登记记录: source,
      保留要求: hold.id,
      修订: count(hold.revision),
      登记人: uuid(hold.created_by),
      登记时间: hold.created_at,
      解除人: hold.released_by == null ? null : uuid(hold.released_by),
      解除时间: hold.released_at,
      解除原因: hold.release_reason,
    }),
    link: source === anchor ? undefined : retirement(source, "retention"),
  };
}

function attemptRow(
  item: ManagedOriginalVerificationItem | ManagedOriginalReclaimItem,
  conditions: string[],
): Row {
  const id = uuid(item.id);
  const job = item.async_job_id == null ? null : uuid(item.async_job_id);
  const verify = "context_matches" in item;
  const unavailable =
    verify &&
    (item.status === "pending" || item.status === "running") &&
    conditions.includes("verification_job_unavailable");
  const status = state(item.status);
  const result = label(outcomes, item.outcome);
  check(
    typeof item.unsettled_operation === "boolean" && Number.isFinite(Date.parse(item.requested_at)),
  );
  const fields = facts(verify ? "核验记录" : "回收记录", {
    状态: status,
    本次结果: result,
    错误原因: reason(item.error_code),
    操作收尾待确认: item.unsettled_operation,
    记录: id,
    作业: unavailable ? "活动作业记录不可用" : job,
    申请时间: item.requested_at,
    开始时间: item.started_at,
    结束时间: item.completed_at,
    请求取消时间: item.cancel_requested_at,
    预期大小: bytes(item.expected_size_bytes),
  });
  if (verify) {
    check(typeof item.context_matches === "boolean");
    fields.push(
      ...facts("内容证据", {
        当前上下文匹配: item.context_matches,
        观测大小: bytes(item.observed_size_bytes),
        "预期 SHA-256": item.expected_sha256,
        "观测 SHA-256": item.observed_sha256 ?? "未取得完整摘要",
      }),
    );
  } else {
    check(
      typeof item.delete_started === "boolean" &&
        typeof item.absence_proven === "boolean" &&
        typeof item.version_id === "string" &&
        item.version_id !== "" &&
        item.version_id !== "null",
    );
    fields.push(
      ...facts("准确版本", {
        阶段: label(phases, item.phase),
        已登记删除责任: item.delete_started,
        已证实缺失: item.absence_proven,
        创建记录: uuid(item.creation_id),
        逻辑位置: uuid(item.location_id),
        上次尝试: item.retry_of_id == null ? null : uuid(item.retry_of_id),
      }),
      { group: "准确版本", label: "远程版本标识", value: storedPath(item.version_id) },
    );
  }
  return {
    id,
    values: { record: id.slice(0, 8), status, result, time: safe(item.requested_at) },
    facts: fields,
    link: job && !unavailable ? { kind: "job", id: job } : undefined,
  };
}
