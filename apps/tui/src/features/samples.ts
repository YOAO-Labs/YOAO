import type {
  DatasetItemOut,
  ReferenceReplicaCandidate,
  ReferenceReplicaCandidateList,
  ReferenceReplicaList,
  ReferenceReplicaOut,
} from "@yoao/api-types";
import { HttpFailure } from "../runtime/session.ts";
import { canStorage, managedDataset } from "./data-chain.ts";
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
  type Route,
  type Row,
} from "./desk.ts";
import { labelOf } from "./project-fields.ts";
import type { Request } from "./projects.ts";
import { agentState, reference, sampleRow } from "./sample-fields.ts";
import { browse } from "./sample-filters.ts";

export function samples(datasetId: string, sourceId?: string): Route {
  return browse(datasetId, { source_id: sourceId });
}

async function readItem(read: Request, datasetId: string, itemId: string) {
  const item = (await read(`/datasets/${uuid(datasetId)}/items/${uuid(itemId)}`)) as DatasetItemOut;
  check(item?.dataset_id === datasetId && item.id === itemId, "样本或所属数据集与请求不符");
  return item;
}

export function sample(datasetId: string, itemId: string): Route {
  return {
    title: "样本检查器",
    async load(read, _cursor, actor) {
      const item = await readItem(read, datasetId, itemId);
      const row = sampleRow(item, datasetId);
      const a = item.availability;
      const choices: Choice[] = [];
      if (canStorage(actor) && a) {
        if (a.source_id && a.allowed_actions?.includes("manage_source")) {
          if (reference(item)) {
            choices.push({ label: "备用来源", link: replicas(datasetId, itemId, false) });
          }
          choices.push({
            label: "查看来源",
            link: { kind: "source", datasetId, sourceId: uuid(a.source_id) },
          });
        }
        if (a.location_id && a.allowed_actions?.includes("view_location")) {
          choices.push({
            label: "查看存储位置",
            link: { kind: "location", locationId: uuid(a.location_id) },
          });
        }
      }
      choices.push(
        { label: "全部样本", link: { kind: "samples", datasetId } },
        { label: "所属数据集", link: { kind: "dataset", datasetId } },
      );
      return details(row.facts, {
        summary: "来源状态为历史观测，预览和缓存不代表原件已恢复 · f 查看关联信息",
        choices,
      });
    },
  };
}

const locationKinds = {
  agent: "跨站点 Agent",
  filesystem: "服务端目录",
  s3: "对象存储",
  sftp: "远程 SFTP",
};

function replicaRow(
  r: ReferenceReplicaOut | ReferenceReplicaCandidate,
  datasetId: string,
  primary: string,
): Row {
  const linked = "replica_item_id" in r;
  if (linked) check(r.item_id === primary, "备用来源与当前样本不符");
  const itemId = uuid(linked ? r.replica_item_id : r.item_id);
  check(itemId !== primary, "备用来源不能指向当前样本");
  const id = linked ? uuid(r.id) : itemId;
  const kind = labelOf(locationKinds, r.location_kind);
  const state = agentState(r.agent_state);
  return {
    id,
    values: {
      source: safe(r.source_name),
      location: safe(r.location_name),
      kind,
      site: safe(r.site_name),
      agent: state,
      ...(linked ? { priority: count(r.priority) } : {}),
    },
    facts: [
      ...(linked
        ? facts("已关联", { 关联ID: id, 优先级: r.priority, 关联时间: r.created_at })
        : []),
      ...facts(linked ? "备用来源" : "候选来源", {
        主样本ID: primary,
        备用样本ID: itemId,
        资产ID: uuid(linked ? r.replica_asset_id : r.asset_id),
        来源: r.source_name,
        来源ID: uuid(r.source_id),
        存储位置: r.location_name,
        位置ID: uuid(r.location_id),
        存储类型: kind,
        站点: r.site_name,
        站点ID: r.site_id == null ? null : uuid(r.site_id),
        Agent状态: state,
        AgentID: r.agent_id == null ? null : uuid(r.agent_id),
      }),
    ],
    link: { kind: "sample", datasetId, itemId },
  };
}

function replicas(datasetId: string, itemId: string, candidates: boolean): Route {
  return {
    title: candidates ? "候选备用来源" : "已关联备用来源",
    async load(read, cursor, actor) {
      const ds = await managedDataset(read, actor, datasetId, "sources");
      if (candidates && ds.archived_at)
        throw new HttpFailure(403, "数据集已归档，不能查看候选来源");
      const item = await readItem(read, datasetId, itemId);
      const a = item.availability;
      if (
        !reference(item) ||
        !a?.source_id ||
        !Array.isArray(a.allowed_actions) ||
        !a.allowed_actions.includes("manage_source")
      ) {
        throw new HttpFailure(403, "当前样本不允许查看备用来源");
      }
      uuid(a.source_id);
      const endpoint = candidates ? "reference-replica-candidates" : "reference-replicas";
      const path =
        `/dataset-items/${itemId}/${endpoint}` +
        query({ limit, cursor, include_total: cursor === null });
      const page = (await read(path)) as ReferenceReplicaList | ReferenceReplicaCandidateList;
      const paging = pageInfo(page, cursor);
      const rows = page.items.map((r) => {
        check("replica_item_id" in r !== candidates);
        return replicaRow(r, datasetId, itemId);
      });
      return collection(
        [
          ["source", "来源"],
          ...(candidates ? [] : [["priority", "优先级"] as [string, string]]),
          ["location", "位置"],
          ["kind", "类型"],
          ["site", "站点"],
          ["agent", "Agent 状态"],
        ],
        rows,
        {
          ...paging,
          summary: `${safe(item.file_name)} · ${candidates ? "同内容候选，尚未关联" : "已登记的关联，不代表实时可读"}`,
          empty: candidates ? "暂无候选备用来源" : "暂无已关联的备用来源",
          choices: ds.archived_at
            ? []
            : [
                {
                  label: candidates ? "已关联备用来源" : "候选备用来源",
                  link: replicas(datasetId, itemId, !candidates),
                },
              ],
        },
      );
    },
  };
}
