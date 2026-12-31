import type {
  OriginalCacheUsage,
  StorageLocationOut,
  StorageMaintenanceImpact,
  StorageMaintenanceStatus,
} from "@yoao/api-types";
import { bytes, requireStorage } from "./data-chain.ts";
import { check, count, details, facts, safe, uuid, type Route, type Row } from "./desk.ts";
import { labelOf, section, sections } from "./project-fields.ts";

export const maintenanceStates = {
  active: "正常访问",
  draining: "访问排空中",
  stopped: "受控访问已停止",
};
const policies = { none: "不缓存", preview: "仅预览", on_demand: "按需缓存完整原图" };
const operationNames = {
  browse: "目录浏览",
  probe: "位置探测",
  scan: "目录扫描",
  scan_content: "扫描内容核验",
  registration_directory: "来源目录核验",
  reference_registration: "引用登记",
  reference_read: "引用原图读取",
  original_cache_read: "完整缓存读取",
  quality_read: "质量检查读取",
  connection_test: "已保存连接测试",
  connection_import: "连接器复制导入",
  connection_listing: "导入文件列举",
};

function cacheAllowed(loc: StorageLocationOut) {
  const actions = loc.allowed_actions;
  return (
    Array.isArray(actions) &&
    actions.includes("read") &&
    actions.includes("manage_location") &&
    ["filesystem", "s3", "sftp"].includes(loc.kind)
  );
}

export function maintenanceRows(loc: StorageLocationOut): Row[] {
  const rows: Row[] = [];
  if (cacheAllowed(loc)) {
    const policy = loc.cache_policy ? labelOf(policies, loc.cache_policy) : "未提供策略";
    rows.push(
      section(
        "cache",
        "原图缓存",
        policy,
        facts("原图缓存配置", {
          缓存策略: policy,
          额度: bytes(loc.original_cache_quota_bytes),
          "保留时间（秒）": loc.original_cache_ttl_seconds,
        }),
        cache(loc.id, loc.config_revision),
      ),
    );
  }
  const controlled = loc.kind === "filesystem" || !!loc.connection_id;
  if (controlled) {
    rows.push(
      section(
        "maintenance",
        "维护状态",
        "受控访问和未收尾记录",
        facts("维护范围", { 范围: "仅限该逻辑位置已登记的访问" }),
        maintenance(loc.id),
      ),
    );
  }
  if (controlled || (loc.kind === "s3" && loc.id === "4fcc68cb-ce7a-5da2-ab39-143a6de6d0f7")) {
    rows.push(
      section(
        "impact",
        "维护影响",
        "保存目标和来源关系",
        facts("统计范围", { 范围: "仅盘点已保存的关系，不读取源文件" }),
        impact(loc.id, loc.config_revision),
      ),
    );
  }
  return rows;
}

function cache(id: string, revision: number): Route {
  return {
    title: "原图缓存账本",
    async load(read, _cursor, actor) {
      requireStorage(actor, true);
      const path = `/storage-locations/${uuid(id)}`;
      const loc = (await read(path)) as StorageLocationOut;
      check(
        loc?.id === id && loc.config_revision === revision && cacheAllowed(loc),
        "位置配置或权限已变化，请重新打开位置详情",
      );
      const data = (await read(`${path}/original-cache`)) as OriginalCacheUsage;
      check(data?.expected_revision === revision, "缓存与位置修订不符，请重新打开位置详情");
      const info = facts("缓存账本", {
        配置修订: revision,
        观测时间: data.measured_at,
        策略: labelOf(policies, data.cache_policy),
        "保留时间（秒）": count(data.ttl_seconds),
        已计费: bytes(data.charged_bytes),
        额度: bytes(data.quota_bytes),
        回收异常: count(data.failed_count),
        待确认写入: count(data.uncertain_count),
      });
      for (const [name, state] of [
        ["上传中", data.uploading],
        ["已登记", data.ready],
        ["待删除", data.deleting],
      ] as const) {
        info.push(...facts(name, { 副本数: count(state.count), 大小: bytes(state.bytes) }));
      }
      return details(info, { summary: "只计本位置的完整原图缓存，实际删除前仍计费" });
    },
  };
}

function maintenance(id: string): Route {
  return {
    title: "位置访问维护",
    async load(read, _cursor, actor) {
      requireStorage(actor, true);
      const data = (await read(
        `/storage-locations/${uuid(id)}/maintenance`,
      )) as StorageMaintenanceStatus;
      check(
        data?.location_id === id &&
          data.coverage === "registered_location_access_only" &&
          data.physical_cleanup_permission === false,
        "维护范围与请求的位置不符",
      );
      const open = count(data.open_operations);
      check(
        Array.isArray(data.operations) &&
          data.operations.length <= open &&
          data.has_more === open > data.operations.length,
      );
      check(
        Object.hasOwn(maintenanceStates, data.state) &&
          typeof data.protocol_enabled === "boolean" &&
          count(data.revision) >= 1,
      );
      const state = maintenanceStates[data.state];
      const rows = [
        section(
          "state",
          "维护状态",
          `${state} · 未收尾 ${open}`,
          facts("受控访问", {
            访问状态: state,
            维护协议已启用: data.protocol_enabled,
            维护修订: data.revision,
            未收尾访问: open,
            本次返回: data.operations.length,
            仍有未列出记录: data.has_more,
            最近变更: data.changed_at,
            "变更人 ID": data.changed_by,
            统计时间: data.measured_at,
            范围: "仅统计本逻辑位置已登记的访问，不代表整个挂载或桶已静止，不提供卸载或删除许可。",
            核验: data.protocol_enabled
              ? "心跳失联或作业结束不代表实际访问已结束。"
              : "部署未启用维护协议，空账本不能证明没有访问。",
          }),
        ),
      ];
      for (const op of data.operations) {
        const purpose = labelOf(operationNames, op.purpose);
        rows.push(
          section(
            uuid(op.id),
            purpose,
            `${safe(op.node_id)} · ${safe(op.started_at)}`,
            facts("未收尾访问", {
              "访问 ID": op.id,
              用途: purpose,
              节点: op.node_id,
              修订: count(op.revision),
              开始时间: op.started_at,
            }),
          ),
        );
      }
      return sections(
        rows,
        `${data.protocol_enabled ? "受控访问" : "维护协议未启用"} · ${data.has_more ? `仅列出 ${data.operations.length} / ${open} 条未收尾访问` : "不提供物理清理许可"}`,
      );
    },
  };
}

function impact(id: string, revision: number): Route {
  return {
    title: "维护影响盘点",
    async load(read, _cursor, actor) {
      requireStorage(actor, true);
      const data = (await read(
        `/storage-locations/${uuid(id)}/maintenance-impact`,
      )) as StorageMaintenanceImpact;
      check(
        data?.location_id === id && data.config_revision === revision,
        "维护盘点与位置或配置修订不符，请重新打开位置详情",
      );
      check(
        data.scope === "stored_dependencies" &&
          data.execution_permission === false &&
          data.input_coverage === "current_task_links_only" &&
          data.frozen_coverage === "recorded_location_lineage_only",
      );
      const c = data.counts;
      return details(
        [
          ...facts("统计范围", {
            配置修订: revision,
            统计时间: data.measured_at,
            范围: "仅统计已保存关系。责任记录含在途、失败和退休记录，不等于物理对象数。零记录不代表无引用。",
          }),
          ...facts("保存目标", {
            保存定位责任: c.target_records,
            当前用途绑定: c.current_bindings,
            关联数据集: c.target_related_datasets,
            关联项目: c.target_related_projects,
            关联任务: c.target_related_tasks,
            训练版本: c.target_versions,
            实验: c.target_runs,
            "全平台未定位责任（未归入此处）": c.unlocated_targets,
          }),
          ...facts("用途责任", {
            标注文件: c.target_annotations,
            数据集原件: c.target_datasets,
            训练文件: c.target_training,
            媒体缓存: c.target_media_cache,
            审计归档: c.target_audit_archive,
            导入暂存: c.target_import,
            导出文件: c.target_export,
            头像: c.target_avatars,
            问题附件: c.target_bug_reports,
          }),
          ...facts("来源关系", {
            来源: c.sources,
            已启用: c.enabled_sources,
            已注销: c.unregistered_sources,
            数据集: c.datasets,
            项目: c.projects,
            样本: c.items,
            原地引用样本: c.reference_items,
            任务: c.tasks,
            标注: c.annotations,
            活动扫描: c.active_scans,
            活动预检及登记: c.active_registrations,
            已启用自动同步: c.enabled_schedules,
          }),
          ...facts("预览和缓存", {
            就绪预览: c.ready_previews,
            失败预览: c.failed_previews,
            预览大小: bytes(c.preview_bytes),
            原图缓存条目: c.cache_entries,
            原图缓存大小: bytes(c.cache_bytes),
            有效缓存读租约: c.active_cache_read_leases,
          }),
          ...facts("当前任务关联的临时输入", {
            活动租约: c.active_input_leases,
            待清理租约: c.cleanup_input_leases,
          }),
          ...facts("有位置血缘的冻结版本", {
            就绪: c.ready_lineage_versions,
            未完成: c.unfinished_lineage_versions,
          }),
        ],
        { summary: "仅盘点已保存关系，不提供归档、退役或回收许可" },
      );
    },
  };
}
