import type {
  DatasetSourceCapabilitiesOut,
  SourceLifecycleImpact,
  SourceSyncScheduleOut,
} from "@yoao/api-types";
import { bytes, managedDataset, storedPath } from "./data-chain.ts";
import { check, count, details, facts, safe, uuid, type Route } from "./desk.ts";
import { labelOf, section, sections } from "./project-fields.ts";
import { reason, sourceRoute, type SourceRef } from "./source-context.ts";
import { scan } from "./source-scans.ts";

const syncStates = {
  idle: "等待下次周期",
  scanning: "扫描中",
  preflighting: "预检中",
  awaiting_review: "等待核对差异",
  registering: "登记中",
  blocked: "已阻断，请核对授权或配置",
};
const policies = { manual: "人工确认", pure_additions: "纯新增轮次自动登记" };

export function schedule(ref: SourceRef): Route {
  return sourceRoute(ref, "周期同步计划", async (read, _cursor, source, dataset) => {
    check(
      !dataset.archived_at && source.enabled && !source.unregistered_at,
      "数据集已归档或来源已停用，不能查看周期计划",
    );
    const plan = (await read(
      `/dataset-sources/${source.id}/sync-schedule`,
    )) as SourceSyncScheduleOut | null;
    if (plan === null)
      return details([], { empty: "该来源尚未配置周期同步计划", summary: safe(source.name) });
    check(plan?.source_id === ref.sourceId, "周期计划不属于当前来源");
    check(typeof plan.enabled === "boolean");
    const state = labelOf(syncStates, plan.state);
    const policy = labelOf(policies, plan.new_file_policy);
    const status = plan.enabled ? "已启用" : "已暂停";
    const rows = [
      section(
        "plan",
        "周期计划",
        `${status} · ${policy}`,
        facts("周期计划", {
          来源ID: plan.source_id,
          计划修订: count(plan.revision),
          已启用: plan.enabled,
          间隔分钟: count(plan.interval_minutes),
          时区: plan.timezone,
          执行账号ID: uuid(plan.actor_id),
          新增接纳策略: policy,
          说明: "自动登记仅针对完整无误、存在新增且无其他变化的比较结果；计划不等于登记回执",
        }),
      ),
      section(
        "state",
        "执行状态",
        `${state} · ${reason(plan.last_error)}`,
        facts("执行状态", {
          状态: state,
          最近错误: reason(plan.last_error),
          上次检查: plan.last_checked_at,
          上次开始: plan.last_started_at,
          下次执行: plan.next_run_at,
          扫描ID: plan.scan_id,
          登记ID: plan.registration_id,
        }),
      ),
    ];
    if (plan.scan_id != null) {
      const scanId = uuid(plan.scan_id);
      const registrationId = plan.registration_id == null ? undefined : uuid(plan.registration_id);
      rows.push(
        section(
          "scan",
          "关联扫描与登记",
          scanId,
          facts("本轮", { 扫描ID: scanId, 登记ID: registrationId }),
          scan({ ...ref, scanId }, registrationId),
        ),
      );
    }
    return sections(rows, `${safe(source.name)} · ${status} · ${state}`);
  });
}

export function impact(ref: SourceRef): Route {
  return sourceRoute(ref, "来源关联与生命周期影响", async (read, _cursor, source, dataset) => {
    check(
      !dataset.archived_at && !source.unregistered_at,
      "数据集已归档或来源已注销，不能查看生命周期影响",
    );
    const data = (await read(
      `/dataset-sources/${source.id}/lifecycle-impact`,
    )) as SourceLifecycleImpact;
    check(
      data?.source_id === source.id && data.expected_revision === source.config_revision,
      "来源或配置修订已变化，请刷新",
    );
    return details(
      facts("来源影响", {
        来源ID: source.id,
        来源修订: data.expected_revision,
        观测时间: data.measured_at,
        样本: count(data.item_count),
        项目: count(data.project_count),
        任务: count(data.task_count),
        标注记录: count(data.annotation_count),
        活动尝试: count(data.active_attempt_count),
        已存预览: count(data.preview_count),
        预览体量: bytes(data.preview_bytes),
        停用或注销:
          "终止活动尝试，原地引用停止新读和标注，托管原件保留；样本、任务、标注和外部文件不删除。仅停用可恢复。",
      }),
      { summary: `${safe(source.name)} · 只读影响统计` },
    );
  });
}

export function capabilities(datasetId: string): Route {
  return {
    title: "来源格式与接入能力",
    async load(read, _cursor, actor) {
      const dataset = await managedDataset(read, actor, datasetId, "sources");
      check(!dataset.archived_at, "数据集已归档，不能查看接入配置");
      const data = (await read("/dataset-sources/capabilities")) as DatasetSourceCapabilitiesOut;
      check(Array.isArray(data?.modalities));
      const modality = data.modalities.find((item) => item.data_type === dataset.data_type);
      check(modality, "服务端未提供此数据类型的接入能力");
      const rows = [
        section(
          "modality",
          "接入能力",
          safe(modality.data_type),
          facts("能力", {
            支持挂载: modality.mount_supported,
            支持时序挂载: modality.supports_temporal_mount,
            支持扫描: modality.scan_candidate,
            支持内容核验: modality.content_verified,
            可登记原地引用: modality.registrable.reference,
            可登记托管复制: modality.registrable.managed_copy,
            可渲染原地引用: modality.renderable.reference,
            可渲染托管复制: modality.renderable.managed_copy,
            单项上限: bytes(modality.max_bytes),
            说明: modality.notes,
          }),
        ),
      ];
      for (const format of modality.formats)
        rows.push(
          section(
            `format:${safe(format.id)}`,
            safe(format.label),
            format.extensions.map(safe).join("、"),
            [
              ...facts("预设", {
                标识: format.id,
                文件类型: format.file_kind,
                扩展名: format.extensions.map(safe).join("、"),
                默认选中: format.default_selected,
                需指定布局: format.requires_explicit_layout,
              }),
              { group: "预设", label: "匹配规则", value: format.globs.map(storedPath).join("、") },
            ],
          ),
        );
      if (modality.formats.some((format) => format.requires_explicit_layout)) {
        for (const layout of data.bin_point_layouts)
          rows.push(
            section(
              `layout:${safe(layout.id)}`,
              "BIN 点布局",
              safe(layout.id),
              facts("布局", {
                标识: layout.id,
                字段: layout.fields.map(safe).join("、"),
                步长: bytes(layout.stride_bytes),
              }),
            ),
          );
      }
      return sections(rows, `${safe(dataset.name)} · 接入能力不代表已核验或登记`);
    },
  };
}
