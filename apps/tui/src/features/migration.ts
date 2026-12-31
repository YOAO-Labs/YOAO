import type {
  StorageMigrationCopyFailedObjects,
  StorageMigrationCopyHistory,
  StorageMigrationCopyItem as Copy,
  StorageMigrationCopyTargets,
  StorageMigrationFinalizationItem as Finalization,
  StorageMigrationInventoryHistory,
  StorageMigrationInventoryItem as Inventory,
  StorageMigrationWindowHistory,
  StorageMigrationWindowItem as WindowItem,
} from "@yoao/api-types";
import { bytes, requireStorage } from "./data-chain.ts";
import {
  check,
  collection,
  count,
  facts,
  isId,
  limit,
  pageInfo,
  query,
  safe,
  uuid,
  type Content,
  type Route,
  type Row,
} from "./desk.ts";
import type { Fact } from "./model.ts";
import { section, sections } from "./project-fields.ts";
import type { Request } from "./projects.ts";

const inventories = "/storage/migration-inventories";
const copies = "/storage/migration-copies";
const windows = "/storage/migration-windows";
const statuses = {
  pending: "等待中",
  running: "运行中",
  completed: "作业已完成",
  failed: "失败",
  cancelled: "已取消",
};
const operations = { prepare: "准备计划", run: "执行复制", verify: "只读重新核验" };
const windowStates = {
  draining: "等待访问收尾",
  stopped: "已停止登记访问",
  closing: "关闭中",
  closed: "已关闭",
};
const finalStates = {
  bound: "已绑定，待最终核验",
  sealing: "正在最终核验",
  sealed: "最终核验证据已封存",
  invalidating: "等待收尾并解除绑定",
  invalidated: "绑定已解除",
};
const copyBoundary = "作业成功不等于全部核验。复制不代表绑定切换、源端删除或迁移完成。";
const windowBoundary = "登记访问排空不能证明全源停写。旧上传链接、未登记调用和自动过期仍需核实。";

function view(
  title: string,
  load: (read: Request, cursor: string | null) => Promise<Content>,
): Route {
  return {
    title,
    async load(read, cursor, actor) {
      requireStorage(actor, true);
      return load(read, cursor);
    },
  };
}

function paging(cursor: string | null, inventoryJobId?: string) {
  return query({ inventory_job_id: inventoryJobId, limit, cursor, include_total: cursor === null });
}

function label(labels: Record<string, string>, key: string | null) {
  if (key == null) return "—";
  check(Object.hasOwn(labels, key));
  return labels[key];
}

function digest(value: string | null | undefined) {
  if (value == null) return null;
  check(typeof value === "string" && /^[a-f0-9]{64}$/i.test(value), "迁移摘要格式不正确");
  return value;
}

function metrics(
  group: string,
  values: Record<string, unknown> | null,
  labels: Record<string, string>,
): Fact[] {
  if (!values) return [];
  const rows: Fact[] = [];
  for (const [key, name] of Object.entries(labels)) {
    if (Object.hasOwn(values, key))
      rows.push({ group, label: name, value: String(count(values[key])) });
  }
  return rows;
}

const reasons: Record<string, string> = {
  inventory_incomplete: "清单覆盖不完整，请核对读取预算和问题数",
  inventory_read_failed: "源清单读取失败",
  inventory_source_changed: "源配置已变化",
  inventory_lease_expired: "清单作业租约已过期",
  storage_operation_unsettled: "存储操作尚未确认收尾",
  migration_source_read_denied: "源读取未获准，请核实迁移窗口和源访问门禁",
  copy_window_changed: "批次的窗口绑定已变化",
  copy_execution_unsettled: "原执行尚未确认收尾",
  copy_subset_incomplete: "可复制子集尚未全部核验",
  copy_lease_expired: "复制作业租约已过期",
  copy_source_changed: "固定来源已变化",
  source_changed: "源对象已变化",
  source_metadata_changed: "源对象元数据已变化",
  target_versioning_required: "目标必须启用版本控制",
  target_version_unconfirmed: "无法确认准确的目标版本",
  target_history_conflict: "目标已有冲突的历史版本",
  target_creation_conflict: "目标创建冲突",
  target_changed: "目标对象已变化",
  body_digest_mismatch: "内容摘要不匹配",
  body_size_mismatch: "内容大小不匹配",
  object_byte_budget: "超过单对象预算",
  finalization_unsettled: "最终核验仍有作业或物理操作未收尾",
  finalization_decision_blocked: "对象处理决策阻止封存",
};

function reason(code?: string | null) {
  if (!code) return "—";
  if (typeof code !== "string" || !/^[a-z][a-z0-9_]{0,79}$/.test(code)) return "错误码已隐藏";
  return Object.hasOwn(reasons, code) ? `${reasons[code]}（${code}）` : safe(code);
}

function receipt(rows: Row[], key: string, title: string, id?: string | null) {
  if (isId(id))
    rows.push(section(key, title, id, facts(title, { "作业 ID": id }), { kind: "job", id }));
}

function binding(rows: Row[], item: Inventory | Copy) {
  if (item.window_id == null) return;
  const id = uuid(item.window_id);
  rows.push(
    section(
      "window",
      "绑定窗口",
      id,
      facts("迁移窗口", {
        窗口: id,
        绑定修订: item.window_revision,
        范围: "窗口清单须沿固定父批次准备后续批次，不能用于初次复制。",
      }),
      windowDetail(id, "target_location_id" in item ? uuid(item.target_location_id) : undefined),
    ),
  );
}

const purposes = {
  annotations: "标注文件",
  datasets: "托管数据集",
  "bug-reports": "问题附件",
  "media-cache": "派生媒体缓存",
  "audit-archive": "审计归档",
  import: "导入暂存",
  export: "导出文件",
  avatars: "用户头像",
  training: "冻结训练数据",
};
const policies = { migrate: "迁移", retain: "保留源端", rebuild: "后续重建", unreviewed: "未审阅" };

function policyRows(item: Inventory | Copy) {
  return [
    section(
      "handling",
      "九用途处理声明",
      "按用途查看",
      Object.entries(purposes).map(([key, name]) => ({
        label: name,
        value: label(policies, item.handling[key]),
      })),
    ),
    section(
      "limits",
      "执行限制",
      "对象、读取、上传与时限",
      metrics("限制", item.limits, {
        max_pages: "读取页数上限",
        page_size: "每页条目上限",
        max_entries: "清单条目上限",
        max_objects: "每次处理对象上限",
        max_object_bytes: "单对象上限（字节）",
        max_total_bytes: "累计读取上限（字节）",
        max_source_bytes: "源读取上限（字节）",
        max_upload_bytes: "目标上传上限（字节）",
        max_verify_bytes: "目标核验上限（字节）",
        max_seconds: "执行时限（秒）",
        connect_timeout_seconds: "连接超时（秒）",
        read_timeout_seconds: "读取超时（秒）",
      }),
    ),
  ];
}

function jobFacts(item: Inventory | Copy) {
  const active = item.status === "pending" || item.status === "running";
  return facts("作业", {
    作业状态: label(statuses, item.status),
    原因: reason(item.error_code),
    已请求取消: item.cancel_requested,
    ...(active && item.cancel_requested ? { 取消说明: "等待底层操作收尾，尚未确认停止。" } : {}),
    "作业 ID": isId(item.job_id) ? item.job_id : null,
  });
}

export function migration(): Route {
  return view("存储迁移", async () =>
    sections(
      [
        section(
          "inventories",
          "清单历史",
          "配置源、读取统计与候选目标",
          facts("清单", { 范围: "仅覆盖选定的配置源，不代表所有已登记位置。" }),
          inventoryHistory(),
        ),
        section(
          "copies",
          "复制批次",
          "计划、增量差异、核验与失败对象",
          facts("复制", { 范围: copyBoundary }),
          copyHistory(),
        ),
        section(
          "windows",
          "迁移窗口",
          "登记访问与最终核验",
          facts("窗口", { 范围: windowBoundary }),
          windowHistory(),
        ),
      ],
      "只读摘要 · 作业成功不能证明迁移完成或可以切换。",
    ),
  );
}

function integrity(item: Inventory) {
  return item.complete == null ? "待确认" : item.complete === true ? "完整" : "不完整";
}

function inventoryFacts(item: Inventory) {
  return [
    ...facts("配置源清单", {
      完整性: integrity(item),
      报告可用: item.report_available,
      源位置: uuid(item.source_location_id),
      迁移就绪: item.migration_ready,
      创建: item.created_at,
      开始: item.started_at,
      结束: item.completed_at,
      窗口: item.window_id == null ? "未绑定" : uuid(item.window_id),
      绑定修订: item.window_revision,
      "报告 SHA-256": digest(item.report_sha256),
      "报告大小（字节）": item.report_size_bytes == null ? null : count(item.report_size_bytes),
    }),
    ...jobFacts(item),
    ...metrics("读取统计", item.counts, {
      buckets: "桶",
      objects: "对象版本",
      delete_markers: "删除标记",
      multipart: "未完成上传",
      verified_objects: "已核验对象",
      issues: "问题",
      entries: "清单条目",
      pages: "读取页数",
      bytes_read: "已读取（字节）",
      verified_bytes: "已核验（字节）",
    }),
  ];
}

function inventoryHistory() {
  return view("迁移清单历史", async (read, cursor) => {
    const page = (await read(inventories + paging(cursor))) as StorageMigrationInventoryHistory;
    const info = pageInfo(page, cursor);
    return collection(
      [
        ["created", "创建时间"],
        ["complete", "清单完整性"],
        ["status", "作业状态"],
        ["verified", "已核验对象"],
        ["issues", "问题"],
        ["report", "报告可用"],
      ],
      page.items.map((item) => ({
        id: uuid(item.job_id),
        values: {
          created: safe(item.created_at),
          complete: integrity(item),
          status: label(statuses, item.status),
          verified: safe(item.counts?.verified_objects),
          issues: safe(item.counts?.issues),
          report: safe(item.report_available),
        },
        facts: inventoryFacts(item),
        link: inventoryDetail(item.job_id, cursor),
      })),
      {
        ...info,
        empty: "尚无迁移清单",
        summary: "仅选定的配置源 · 清单完整性与作业状态分别记录。",
      },
    );
  });
}

function inventoryDetail(id: string, cursor: string | null) {
  return view("迁移清单详情", async (read) => {
    const page = (await read(
      inventories + query({ limit, cursor, include_total: false }),
    )) as StorageMigrationInventoryHistory;
    pageInfo(page, cursor);
    const item = page.items.find((entry) => entry.job_id === id);
    check(item, "清单已不在原页，请返回并刷新清单历史");
    const rows = [
      section(
        "inventory",
        "配置源清单",
        `${integrity(item)} · ${label(statuses, item.status)}`,
        inventoryFacts(item),
      ),
    ];
    receipt(rows, "job", "清单作业回执", id);
    binding(rows, item);
    if (item.window_id == null && item.report_available === true && item.report_sha256) {
      rows.push(
        section(
          "targets",
          "初次复制候选目标",
          "已启用的全局 S3 位置",
          facts("候选目标", { 范围: "清单不完整时仅处理合格子集。候选不代表能力已经验证。" }),
          targets(id),
        ),
      );
    }
    rows.push(...policyRows(item));
    return sections(rows, "清单不代表迁移已就绪。核验范围以读取统计为准。");
  });
}

function targets(id: string) {
  return view("初次复制候选目标", async (read, cursor) => {
    const page = (await read(
      "/storage/migration-copy-targets" + paging(cursor, uuid(id)),
    )) as StorageMigrationCopyTargets;
    const info = pageInfo(page, cursor);
    return collection(
      [
        ["name", "全局 S3 位置"],
        ["revision", "配置修订"],
        ["id", "位置 ID"],
      ],
      page.items.map((item) => ({
        id: uuid(item.location_id),
        values: {
          name: safe(item.name),
          revision: count(item.config_revision),
          id: item.location_id,
        },
        facts: facts("候选目标", {
          名称: item.name,
          位置: item.location_id,
          配置修订: item.config_revision,
          清单作业: id,
          要求: "目标须启用版本控制，实际执行仍需复核配置与权限。",
        }),
        link: { kind: "location" as const, locationId: item.location_id },
      })),
      {
        ...info,
        empty: "没有可用的全局 S3 目标",
        summary: "仅列出已启用的全局 S3 位置，不代表目标能力已验证。",
      },
    );
  });
}

function subset(item: Copy) {
  if (!item.prepared) return "尚无封存计划";
  if (item.decisions && (item.decisions.copy ?? 0) === 0) return "无可复制对象";
  if (item.copy_subset_complete == null) return "子集核验待确认";
  return item.copy_subset_complete === true ? "可复制子集已核验" : "可复制子集尚未全部核验";
}

function copyFacts(item: Copy) {
  return [
    ...facts("复制批次", {
      核验范围: subset(item),
      批次: uuid(item.copy_id),
      代次: count(item.generation ?? 1),
      目标: item.target_name,
      目标位置: uuid(item.target_location_id),
      计划已封存: item.prepared,
      批次只读: item.read_only === true || !!item.successor_copy_id,
      ...(item.successor_copy_id
        ? { 只读原因: "已预留后续批次" }
        : item.read_only
          ? { 只读原因: "已冻结用于最终核验" }
          : {}),
      源清单完整: item.source_complete,
      迁移就绪: item.migration_ready,
      最近操作: label(operations, item.operation),
      创建: item.created_at,
      更新: item.updated_at,
    }),
    ...jobFacts(item),
    ...metrics("批次累计", item.counts, {
      verified: "已核验",
      pending: "待处理",
      writing: "写入中",
      uncertain: "结果不明",
      failed: "失败",
      skipped: "跳过",
    }),
  ];
}

function copyHistory() {
  return view("迁移复制批次", async (read, cursor) => {
    const page = (await read(copies + paging(cursor))) as StorageMigrationCopyHistory;
    const info = pageInfo(page, cursor);
    return collection(
      [
        ["target", "目标"],
        ["generation", "代次"],
        ["verified", "核验范围"],
        ["status", "最近作业"],
        ["operation", "操作"],
        ["failed", "失败对象"],
        ["updated", "更新"],
      ],
      page.items.map((item) => ({
        id: uuid(item.copy_id),
        values: {
          target: safe(item.target_name ?? item.target_location_id),
          generation: item.generation ?? 1,
          verified: subset(item),
          status: label(statuses, item.status),
          operation: label(operations, item.operation),
          failed: safe(item.counts?.failed),
          updated: safe(item.updated_at),
        },
        facts: copyFacts(item),
        link: copyDetail(item.copy_id, item.target_location_id),
      })),
      { ...info, empty: "尚无迁移复制批次", summary: copyBoundary },
    );
  });
}

function evidenceRows(item: Copy) {
  const rows = [section("copy", "批次与累计状态", subset(item), copyFacts(item))];
  const catalog = item.catalog_summary;
  rows.push(
    section(
      "verification",
      "最近执行与核验",
      `${label(operations, item.operation)} · ${label(statuses, item.status)}`,
      [
        ...jobFacts(item),
        ...facts("核验范围", {
          可复制子集全部核验: item.copy_subset_complete,
          选定重试对象: item.selected_count == null ? null : count(item.selected_count),
          选定对象已核验数:
            item.selected_verified_count == null ? null : count(item.selected_verified_count),
          选定子集全部核验: item.attempt_subset_complete,
          说明: "选定重试与本次读写量不代表批次累计结果。准备成功仅说明可审阅计划。",
        }),
        ...metrics("本次读写", item.io, {
          objects: "处理对象",
          source_bytes: "源读取（字节）",
          upload_bytes: "目标上传（字节）",
          verify_bytes: "目标核验（字节）",
        }),
      ],
    ),
  );
  receipt(rows, "job", "最近作业回执", item.job_id);
  if (item.prepared && item.counts && item.counts.failed > 0) {
    rows.push(
      section(
        "failed",
        "失败对象",
        `${item.counts.failed} 项`,
        facts("失败对象", { 范围: "仅显示对象摘要 ID、大小与错误码。结果不明项另计。" }),
        failures(item.copy_id),
      ),
    );
  }
  rows.push(
    section("source", "固定源与引用目录", item.source_complete ? "源清单完整" : "源清单不完整", [
      ...facts("固定源", {
        "清单 SHA-256": digest(item.source_report_sha256),
        清单完整: item.source_complete,
        清单作业:
          item.source_inventory_job_id == null
            ? "原任务引用已过期，固定输入与计划仍保留"
            : isId(item.source_inventory_job_id)
              ? item.source_inventory_job_id
              : null,
      }),
      ...metrics("源对象", item.source_summary, {
        observed_versions_and_markers: "观察到的版本与标记",
        objects: "源对象",
        delete_markers: "删除标记",
        verified_objects: "已核验",
        unverified_objects: "未核验",
        over_object_limit: "超过单对象上限",
        mutable_null_objects: "可变空版本对象",
        unpinned_objects: "未固定版本对象",
        exact_catalog_matches: "准确引用匹配",
      }),
      ...facts("引用目录", {
        完整: catalog?.complete,
        枚举完整: catalog?.enumeration_complete,
        定位完整: catalog?.resolution_complete,
        说明: "引用匹配未知不代表孤儿对象，未覆盖范围不计为已核验。",
      }),
      ...metrics("引用目录", catalog?.counts ?? null, {
        references: "引用",
        unexpanded: "未展开",
        issues: "问题",
        resolution_unknown: "定位未知",
        conflicts: "冲突",
      }),
    ]),
  );
  receipt(rows, "inventory-job", "源清单作业回执", item.source_inventory_job_id);
  if (item.decisions)
    rows.push(
      section(
        "decisions",
        "范围与处理结果",
        "按处理方式统计",
        metrics("处理结果", item.decisions, {
          copy: "纳入复制",
          retain: "保留源端",
          rebuild: "后续重建",
          delete_marker: "删除标记",
          handling_ambiguous: "处理歧义",
          source_unverified: "源未核验",
          object_byte_budget: "超过单对象预算",
          source_identity_conflict: "源身份冲突",
        }),
      ),
    );
  if (item.generation_summary)
    rows.push(
      section("generation", "后续清单差异", "复用、重复制与冲突", [
        ...metrics("清单差异", item.generation_summary, {
          reused_objects: "复用映射",
          new_objects: "新增对象",
          mutable_recopies: "可变对象重复制",
          source_identity_conflicts: "源身份冲突",
          previous_only_objects: "本次未观察到",
          delete_markers: "删除标记",
          history_records: "保留历史记录",
        }),
        ...facts("核验范围", {
          说明: "复用映射须在本批次读回准确版本才计为已核验。未观察到、删除标记与历史记录不代表源端已删除。",
        }),
      ]),
    );
  return rows;
}

function copyDetail(id: string, target: string, windowId?: string): Route {
  return view("复制批次详情", async (read) => {
    const item = (await read(`${copies}/${uuid(id)}`)) as Copy;
    check(
      item?.copy_id === id &&
        item.target_location_id === target &&
        (!windowId || item.window_id === windowId),
      "复制批次、目标或窗口与请求不符",
    );
    const rows = evidenceRows(item);
    binding(rows, item);
    if (item.parent_copy_id != null)
      rows.push(
        section(
          "parent",
          "原批次",
          uuid(item.parent_copy_id),
          facts("原批次", {
            批次: item.parent_copy_id,
            "证据 SHA-256": digest(item.parent_evidence_sha256),
          }),
          copyDetail(item.parent_copy_id, target),
        ),
      );
    if (item.successor_copy_id != null)
      rows.push(
        section(
          "successor",
          "后续批次",
          uuid(item.successor_copy_id),
          facts("后续批次", { 批次: item.successor_copy_id }),
          copyDetail(item.successor_copy_id, target),
        ),
      );
    rows.push(...policyRows(item));
    return sections(rows, copyBoundary);
  });
}

function failures(id: string) {
  return view("复制失败对象", async (read, cursor) => {
    const page = (await read(
      `${copies}/${uuid(id)}/failed-objects` + paging(cursor),
    )) as StorageMigrationCopyFailedObjects;
    const info = pageInfo(page, cursor);
    return collection(
      [
        ["object", "对象摘要"],
        ["reason", "失败原因"],
        ["size", "大小"],
      ],
      page.items.map((item) => {
        const object = digest(item.object_id);
        check(object);
        const error = reason(item.error_code);
        return {
          id: object,
          values: { object: object.slice(0, 12), reason: error, size: bytes(item.size_bytes) },
          facts: facts("失败对象", {
            "对象摘要 ID": object,
            失败原因: error,
            "大小（字节）": count(item.size_bytes),
            批次: id,
          }),
        };
      }),
      {
        ...info,
        empty: "当前没有失败对象",
        summary: "仅列出失败项，不含结果不明项。摘要 ID 不是对象地址。",
      },
    );
  });
}

function windowFacts(item: WindowItem) {
  const operations = count(item.registered_operations);
  const state = label(windowStates, item.state);
  const progress =
    item.state === "closed"
      ? "窗口已关闭，普通登记访问已恢复；此窗口不可继续读取。"
      : operations > 0
        ? "仍有登记操作未收尾，不能确认停止。"
        : item.registered_access_drained === true
          ? "登记访问已排空。"
          : "登记操作数为零，仍需显式确认停止。";
  return facts("迁移窗口", {
    状态: state,
    登记操作: operations,
    登记访问已排空: item.registered_access_drained,
    说明: progress,
    ...(item.state === "closing" ? { 关闭中: "窗口读取已禁止，操作收尾后仍需显式关闭。" } : {}),
    范围: windowBoundary,
    已证明全源停写: item.source_quiescence_proven,
    迁移就绪: item.migration_ready,
    窗口: uuid(item.window_id),
    窗口修订: count(item.revision),
    源门禁修订: count(item.source_gate_revision),
    源配置修订: count(item.source_config_revision),
    父复制批次: uuid(item.parent_copy_id),
    目标位置: uuid(item.target_location_id),
    最终核验: item.finalization ? label(finalStates, item.finalization.state) : "暂无记录",
    创建人: item.created_by == null ? null : uuid(item.created_by),
    创建: item.created_at,
    更新: item.updated_at,
  });
}

function windowHistory() {
  return view("迁移窗口历史", async (read, cursor) => {
    const page = (await read(windows + paging(cursor))) as StorageMigrationWindowHistory;
    const info = pageInfo(page, cursor);
    return collection(
      [
        ["state", "窗口状态"],
        ["operations", "登记操作"],
        ["final", "最终核验"],
        ["updated", "更新"],
        ["id", "窗口 ID"],
      ],
      page.items.map((item) => ({
        id: uuid(item.window_id),
        values: {
          state: label(windowStates, item.state),
          operations: item.registered_operations,
          final: item.finalization ? label(finalStates, item.finalization.state) : "暂无记录",
          updated: safe(item.updated_at),
          id: item.window_id,
        },
        facts: windowFacts(item),
        link: windowDetail(item.window_id, item.target_location_id),
      })),
      { ...info, empty: "尚无迁移窗口", summary: windowBoundary },
    );
  });
}

function finalizationFacts(item: Finalization) {
  const hints = {
    bound: "尚未封存最终清单与复制证据。",
    sealing: "正在核验最终清单与准确版本复制，请等待作业收尾。",
    sealed: "已封存最终清单与准确版本复制证据。",
    invalidating: "等待作业和物理操作收尾，由运维显式解除绑定；普通访问不会自动恢复。",
    invalidated: "绑定已解除，访问是否恢复以窗口状态为准。",
  };
  return [
    ...facts("最终核验", {
      状态: label(finalStates, item.state),
      说明: label(hints, item.state),
      原因: reason(item.error_code),
      ...(item.error_code ? { 核实: "请由运维核实作业与本机来源状态。" } : {}),
      范围: "原生观测是历史记录，不证明来源当前仍处于物理封闭状态。封存不代表业务切换或迁移完成。",
      核验记录: uuid(item.finalization_id),
      修订: count(item.revision),
      窗口修订: count(item.window_revision),
      原生观测时间: item.native_observed_at,
      封存时间: item.sealed_at,
      解除时间: item.invalidated_at,
      迁移就绪: item.migration_ready,
      创建: item.created_at,
      更新: item.updated_at,
    }),
    ...metrics("封存证据", item.counts ?? null, {
      current_objects: "当前对象",
      current_delete_markers: "当前删除标记",
      copied_objects: "复制",
      retained_objects: "保留",
      rebuild_objects: "重建",
      verified_target_bytes: "目标已核验（字节）",
      source_buckets: "源桶",
      source_verified_bytes: "源已核验（字节）",
      mutable_null_objects: "可变空版本对象",
      unpinned_objects: "未固定版本对象",
      over_object_limit: "超过单对象上限",
      exact_catalog_matches: "准确引用匹配",
      previous_only_objects: "本次未观察到",
      history_records: "保留历史记录",
    }),
  ];
}

function windowDetail(id: string, target?: string): Route {
  return view("迁移窗口详情", async (read) => {
    const item = (await read(`${windows}/${uuid(id)}`)) as WindowItem;
    check(
      item?.window_id === id && (target == null || item.target_location_id === target),
      "迁移窗口或目标与请求不符",
    );
    const rows = [
      section("window", "登记访问", label(windowStates, item.state), windowFacts(item)),
    ];
    const final = item.finalization;
    if (final) {
      rows.push(
        section(
          "finalization",
          "最终核验",
          label(finalStates, final.state),
          finalizationFacts(final),
        ),
      );
      receipt(rows, "inventory-job", "最终清单作业回执", final.inventory_job_id);
      if (final.copy_id != null)
        rows.push(
          section(
            "final-copy",
            "最终复制批次",
            uuid(final.copy_id),
            facts("最终核验", { 批次: final.copy_id }),
            copyDetail(final.copy_id, item.target_location_id, id),
          ),
        );
    }
    rows.push(
      section(
        "parent",
        "父复制批次",
        item.parent_copy_id,
        facts("父复制批次", { 批次: item.parent_copy_id }),
        copyDetail(item.parent_copy_id, item.target_location_id),
      ),
    );
    return sections(rows, windowBoundary);
  });
}
