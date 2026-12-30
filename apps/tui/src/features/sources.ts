import type { DatasetSourceList, DatasetSourceOut, StorageLocationOut } from "@yoao/api-types";
import { managedDataset, storedPath } from "./data-chain.ts";
import {
  check,
  collection,
  count,
  facts,
  pageInfo,
  safe,
  uuid,
  type Route,
  type Row,
} from "./desk.ts";
import { sourceActions } from "./dataset-writes.ts";
import { labelOf, section, sections } from "./project-fields.ts";
import { cacheLabels, ownershipLabels, pageQuery, readSource } from "./source-context.ts";
import { revisions } from "./source-revisions.ts";
import { scanSections } from "./source-scans.ts";
import { capabilities, impact, schedule } from "./source-settings.ts";

const agentStates = {
  online: "在线",
  offline: "离线",
  revoked: "授权已撤销",
  pending: "待配对",
  expired: "凭据已过期",
  degraded: "受限",
  unavailable: "不可用",
};
const methods = {
  external_backup: "外部备份恢复",
  reacquire: "上游重新获取",
  unrecoverable: "无恢复方案",
  unknown: "尚未确认",
};

function sourceSummary(source: DatasetSourceOut, pathLabel: string) {
  check(
    typeof source.name === "string" &&
      typeof source.enabled === "boolean" &&
      typeof source.relative_path === "string",
  );
  const status = source.unregistered_at
    ? "已注销（保留历史）"
    : source.enabled
      ? "已启用"
      : "已停用";
  const ownership = labelOf(ownershipLabels, source.ownership_mode);
  const cache = labelOf(cacheLabels, source.effective_cache_policy);
  const path = source.relative_path === "" ? "位置根目录" : storedPath(source.relative_path);
  const agent = source.agent_status;
  const fields = [
    ...facts("来源", {
      来源名: source.name,
      来源ID: uuid(source.id),
      数据集ID: source.dataset_id,
      位置ID: uuid(source.location_id),
      状态: status,
      注销时间: source.unregistered_at,
      登记方式: ownership,
      生效缓存: cache,
      配置修订: count(source.config_revision),
      策略修订: count(source.policy_revision),
    }),
    { label: pathLabel, group: "来源", value: path },
  ];
  if (agent)
    fields.push(
      ...facts("站点 Agent", {
        站点: agent.site_name,
        名称: agent.agent_name,
        状态: labelOf(agentStates, agent.state),
        原因码: agent.reason_code,
        最后心跳: agent.last_seen,
        观测时间: agent.measured_at,
        说明: "连接状态不能证明原件已核验或当前可读",
      }),
    );
  return { values: { name: safe(source.name), status, ownership, cache, path }, fields };
}

export function sources(datasetId: string): Route {
  return {
    title: "目录来源",
    async load(read, cursor, actor) {
      const dataset = await managedDataset(read, actor, datasetId, "sources");
      const page = (await read(
        `/dataset-sources${pageQuery(cursor, { dataset_id: datasetId })}`,
      )) as DatasetSourceList;
      const info = pageInfo(page, cursor);
      const pathLabel = "服务端相对路径 / 远程对象前缀";
      const rows = page.items.map((item): Row => {
        check(item?.dataset_id === datasetId, "来源不属于当前数据集");
        const { values, fields } = sourceSummary(item, pathLabel);
        return {
          id: item.id,
          values,
          facts: fields,
          link: { kind: "source", datasetId, sourceId: item.id },
        };
      });
      return collection(
        [
          ["name", "来源"],
          ["status", "状态"],
          ["ownership", "登记方式"],
          ["cache", "生效缓存"],
          ["path", pathLabel],
        ],
        rows,
        {
          ...info,
          summary: `${safe(dataset.name)} · ${dataset.archived_at ? "已归档，历史只读" : "目录扫描不自动登记样本"}`,
          empty: "此数据集没有目录来源",
          choices: dataset.archived_at
            ? undefined
            : [{ label: "来源格式与接入能力", link: capabilities(datasetId) }],
        },
      );
    },
  };
}

export function source(datasetId: string, sourceId: string): Route {
  return {
    title: "目录来源详情",
    async load(read, _cursor, actor) {
      const { dataset, source } = await readSource(read, actor, datasetId, sourceId);
      const locationId = uuid(source.location_id);
      const location = (await read(`/storage-locations/${locationId}`)) as StorageLocationOut;
      check(
        location?.id === locationId && typeof location.kind === "string",
        "返回的存储位置与来源不符",
      );
      const object = location.kind === "s3";
      const pathLabel = object
        ? "远程相对对象键"
        : location.kind === "sftp"
          ? "远程相对路径"
          : "服务端受控相对路径";
      const ref = { datasetId, sourceId, locationId, pathLabel };
      const { values, fields } = sourceSummary(source, object ? "远程对象前缀" : pathLabel);
      const rows = [
        section(
          "source",
          "来源与连接状态",
          `${values.status} · ${values.ownership} · ${values.cache}`,
          fields,
        ),
        ...(await scanSections(read, ref, source)),
        section(
          "revisions",
          "已接纳修订",
          "按路径查看内容、重新核验与重定位",
          facts("修订历史", { 来源ID: sourceId, 范围: "已接纳记录，不含未登记的扫描观测" }),
          revisions(ref),
        ),
        section(
          "samples",
          "来源样本",
          "查看此来源关联的数据集样本",
          facts("样本", { 数据集ID: datasetId, 来源ID: sourceId }),
          { kind: "samples", datasetId, sourceId },
        ),
      ];
      if (!dataset.archived_at && source.enabled && !source.unregistered_at)
        rows.push(
          section(
            "schedule",
            "周期同步计划",
            "接纳策略、执行状态与关联扫描",
            facts("同步", { 来源ID: sourceId }),
            schedule(ref),
          ),
        );
      check(Array.isArray(source.include_globs) && Array.isArray(source.exclude_globs ?? []));
      const excluded = source.exclude_globs ?? [];
      rows.push(
        section(
          "rules",
          "规则与缓存策略",
          `配置修订 ${source.config_revision} · 策略修订 ${source.policy_revision}`,
          [
            ...facts("扫描规则", {
              扫描方式: source.mode === "inventory" ? "仅目录观测" : source.mode,
              扫描节点: source.node_id,
              递归扫描: source.recursive,
              BIN点布局: source.bin_layout,
            }),
            {
              group: "扫描规则",
              label: "包含",
              value: source.include_globs.length
                ? source.include_globs.map(storedPath).join("、")
                : "未设置",
            },
            {
              group: "扫描规则",
              label: "排除",
              value: excluded.length ? excluded.map(storedPath).join("、") : "未设置",
            },
            ...facts("缓存策略", {
              来源请求: labelOf(cacheLabels, source.cache_policy),
              位置上限: labelOf(cacheLabels, source.location_cache_policy),
              生效策略: values.cache,
              配置修订: source.config_revision,
              策略修订: source.policy_revision,
            }),
          ],
        ),
      );
      const protection = source.external_protection;
      rows.push(
        section(
          "protection",
          "原件保护责任",
          protection ? safe(protection.responsible_party) : "尚未登记",
          facts("责任声明", {
            责任方: protection?.responsible_party,
            恢复方式: protection ? labelOf(methods, protection.recovery_method) : null,
            内部编号: protection?.recovery_reference,
            登记时间: protection?.recorded_at,
            登记人ID: protection?.recorded_by_id,
            修订: protection?.revision,
            说明: "责任声明、引用索引和缓存均不能证明原件已备份或可恢复",
          }),
        ),
      );
      if (!dataset.archived_at && !source.unregistered_at)
        rows.push(
          section(
            "impact",
            "生命周期影响",
            "关联样本、项目、任务、标注与活动尝试",
            facts("来源", { 来源ID: sourceId }),
            impact(ref),
          ),
        );
      rows.push(
        section(
          "location",
          "存储位置",
          safe(location.name),
          facts("存储位置", {
            位置ID: locationId,
            名称: location.name,
            类型: location.kind,
            已启用: location.enabled,
          }),
          { kind: "location", locationId },
        ),
        section(
          "dataset",
          "所属数据集",
          safe(dataset.name),
          facts("数据集", {
            数据集ID: datasetId,
            名称: dataset.name,
            归档时间: dataset.archived_at,
          }),
          { kind: "dataset", datasetId },
        ),
      );
      const actions = sourceActions(dataset, source, actor);
      return {
        ...sections(
          rows,
          `${values.name} · ${dataset.archived_at ? "数据集已归档，历史只读" : values.status} · ${pathLabel}：${values.path}`,
        ),
        ...(actions.length ? { actions } : {}),
      };
    },
  };
}
