import type { DatasetOut, DatasetScanOut, DatasetSourceOut } from "@yoao/api-types";
import { HttpFailure, plain, type Identity } from "../runtime/session.ts";
import type { ActionMenu, Review, Sheet } from "./commands.ts";
import { bytes, managesDataset, readDataset } from "./data-chain.ts";
import { check, safe, uuid, type DeskAction } from "./desk.ts";
import type { DataRow, Fact } from "./model.ts";

const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/;

const axisOptions: [NonNullable<DatasetOut["axis_convention"]>, string][] = [
  ["iso_8855", "ISO 8855 (+X 前 / +Y 左 / +Z 上)"],
  ["ros_rep103", "ROS REP-103 (+X 前 / +Y 左 / +Z 上)"],
  ["kitti_camera", "KITTI camera (+X 右 / +Y 下 / +Z 前)"],
  ["opencv_camera", "OpenCV camera (+X 右 / +Y 下 / +Z 前)"],
  ["apollo", "Apollo (+X 右 / +Y 前 / +Z 上)"],
  ["y_forward", "Y-forward (+X 右 / +Y 前 / +Z 上)"],
  ["sustechpoints_demo", "SUSTechPOINTS demo (+X 左 / +Y 后 / +Z 上)"],
  ["raw", "Raw（不归一化）"],
];

function writeSheet(title: string, summary: string, rows: Fact[]): Sheet {
  const items: DataRow[] = rows.map((fact, index) => ({
    id: `${fact.group ?? ""}:${fact.label}:${index}`,
    values: { group: fact.group ?? "", label: fact.label, value: fact.value },
    facts: [fact],
  }));
  return {
    title,
    summary,
    columns: [
      ["group", "分组"],
      ["label", "项目"],
      ["value", "内容"],
    ],
    items,
  };
}

export function validateDatasetName(raw: string): string {
  const name = raw.trim();
  if (!name) throw new Error("请输入数据集名称（1–255 个字符）");
  if (name.length > 255) throw new Error("数据集名称不能超过 255 个字符");
  if (CONTROL_CHARS.test(name)) throw new Error("数据集名称不能包含控制字符");
  return name;
}

export function validateDatasetDescription(raw: string): string {
  const desc = raw.trim();
  if (desc.length > 2000) throw new Error("数据集说明不能超过 2000 个字符");
  if (CONTROL_CHARS.test(desc)) throw new Error("数据集说明不能包含控制字符");
  return desc;
}

export function updateDatasetReview(
  dataset: DatasetOut,
  actor: Identity,
  change: {
    label: string;
    before: string;
    after: string;
    payload: Record<string, unknown>;
    checkMatch: (latest: DatasetOut) => boolean;
  },
): Extract<Review, { kind: "mutation" }> {
  if (!managesDataset(actor, dataset)) {
    throw new HttpFailure(403, "当前账号没有修改此数据集的权限");
  }
  if (dataset.archived_at) {
    throw new Error("已归档数据集为只读，无法修改资料");
  }
  const datasetId = uuid(dataset.id);
  const idempotencyKey = crypto.randomUUID();
  return {
    kind: "mutation",
    actionLabel: "确认保存数据集",
    busyLabel: "正在更新数据集资料",
    uncertainMessage: "数据集更新结果待核对，未自动重发。请按 r 刷新数据集详情核实，勿直接重复提交",
    sheet: writeSheet(
      `确认${change.label}`,
      `${safe(dataset.display_id)} · ${change.before} → ${change.after} · 本地参数摘要`,
      [
        { group: "本地参数摘要", label: "预览说明", value: "本地参数摘要（服务端无预览接口）" },
        { group: "本地参数摘要", label: "操作", value: change.label },
        { group: "本地参数摘要", label: "执行身份", value: plain(actor.name) },
        {
          group: "目标数据集",
          label: "数据集",
          value: `${safe(dataset.name)} (${safe(dataset.display_id)})`,
        },
        { group: "目标数据集", label: "数据集 ID", value: datasetId },
        { group: "变更内容", label: "变更前", value: change.before },
        { group: "变更内容", label: "变更后", value: change.after },
        { group: "并发保护", label: "上次更新", value: safe(dataset.updated_at) },
        { group: "风险与撤销", label: "可否撤销", value: "可随时再次修改，不影响原始数据文件" },
      ],
    ),
    verify: async (read, currentActor) => {
      const latest = await readDataset(read, datasetId);
      if (!managesDataset(currentActor, latest)) {
        throw new HttpFailure(403, "数据集管理权限已变化，操作未提交");
      }
      if (latest.archived_at) {
        throw new Error("数据集在确认前已被归档，无法修改");
      }
      if (dataset.updated_at && latest.updated_at && latest.updated_at !== dataset.updated_at) {
        throw new Error("数据集资料在确认前已被其他会话修改（状态已过期），请刷新后核对");
      }
    },
    execute: async (send) => {
      const updated = (await send(
        `/datasets/${encodeURIComponent(datasetId)}`,
        change.payload,
        200,
        idempotencyKey,
        "PUT",
      )) as DatasetOut;
      check(
        updated?.id === datasetId && change.checkMatch(updated),
        "服务器返回的数据集回执与本次修改不符，请按 r 刷新核对",
      );
      const baseFacts: Fact[] = [
        { group: "写入回执", label: "操作", value: change.label },
        { group: "写入回执", label: "数据集", value: safe(updated.name) },
        { group: "写入回执", label: "变更结果", value: `${change.before} → ${change.after}` },
        { group: "写入回执", label: "更新时间", value: safe(updated.updated_at) },
      ];
      return {
        receipt: writeSheet("数据集已更新", `${safe(updated.name)} · 等待回读`, baseFacts),
        readBack: async (read) => {
          const latest = await readDataset(read, datasetId);
          check(
            latest.id === datasetId && change.checkMatch(latest),
            "服务端回读数据集与提交值不一致，请按 r 刷新核对",
          );
          return {
            receipt: writeSheet("数据集已更新并核验", `${safe(latest.name)} · 已回读确认`, [
              ...baseFacts,
              { group: "回读核验", label: "核验结果", value: "已确认服务端数据集资料一致" },
            ]),
            refresh: { kind: "desk", direction: "refresh" },
          };
        },
      };
    },
  };
}

export function datasetActions(dataset: DatasetOut, actor: Identity): DeskAction[] {
  if (!managesDataset(actor, dataset) || dataset.archived_at) return [];
  const actions: DeskAction[] = [
    {
      label: "修改数据集名称",
      hint: `当前名称：${safe(dataset.name)}`,
      select: () => ({
        title: "修改数据集名称",
        initial: dataset.name,
        hint: "输入新数据集名称（1–255 个字符）",
        submit: (raw: string) => {
          const name = validateDatasetName(raw);
          if (name === dataset.name) throw new Error("新名称与当前数据集名称相同");
          return updateDatasetReview(dataset, actor, {
            label: "修改数据集名称",
            before: safe(dataset.name),
            after: name,
            payload: { name },
            checkMatch: (latest) => latest.name === name,
          });
        },
      }),
    },
    {
      label: "修改数据集说明",
      hint: dataset.description ? "编辑现有说明，留空可清空" : "添加数据集说明",
      select: () => ({
        title: "修改数据集说明",
        initial: dataset.description ?? "",
        hint: "最多 2000 个字符；留空提交可清空说明",
        submit: (raw: string) => {
          const description = validateDatasetDescription(raw);
          if (description === (dataset.description ?? "")) throw new Error("数据集说明未发生变化");
          return updateDatasetReview(dataset, actor, {
            label: "修改数据集说明",
            before: dataset.description ? safe(dataset.description.slice(0, 60)) : "（空）",
            after: description ? safe(description.slice(0, 60)) : "（空）",
            payload: { description },
            checkMatch: (latest) => (latest.description ?? "") === description,
          });
        },
      }),
    },
  ];
  if (dataset.data_type === "point_cloud") {
    const currentAxis = dataset.axis_convention ?? null;
    actions.push({
      label: "修改点云默认坐标系",
      hint: `当前：${currentAxis ?? "未设置（默认 ISO 8855）"}`,
      select: (): ActionMenu => ({
        title: "选择点云坐标系",
        items: axisOptions
          .filter(([key]) => key !== currentAxis)
          .map(([key, label]) => ({
            label,
            hint: key,
            select: () =>
              updateDatasetReview(dataset, actor, {
                label: "修改点云坐标系",
                before: currentAxis ?? "未设置",
                after: label,
                payload: { axis_convention: key },
                checkMatch: (latest) => latest.axis_convention === key,
              }),
          })),
      }),
    });
  }
  actions.push({
    label: "删除此数据集（不可撤销）",
    hint: `需输入精确名称「${safe(dataset.name)}」确认 · 若仍被项目引用将被拒绝`,
    select: () => ({
      title: `永久删除数据集 · ${safe(dataset.display_id)}`,
      initial: "",
      hint: `输入数据集精确名称「${dataset.name}」以继续（不可撤销）`,
      submit: (typed: string) => deleteDatasetReview(dataset, actor, typed),
    }),
  });
  return actions;
}

export function deleteDatasetReview(
  dataset: DatasetOut,
  actor: Identity,
  typedName: string,
): Extract<Review, { kind: "mutation" }> {
  if (!managesDataset(actor, dataset)) {
    throw new HttpFailure(403, "当前账号没有删除此数据集的权限");
  }
  if (typedName.trim() !== dataset.name) {
    throw new Error(`输入不匹配：请准确输入数据集名称「${dataset.name}」以确认删除`);
  }
  const datasetId = uuid(dataset.id);
  const idempotencyKey = crypto.randomUUID();
  return {
    kind: "mutation",
    actionLabel: "确认删除数据集",
    busyLabel: "正在删除数据集",
    uncertainMessage: "删除数据集结果待核对，未自动重发。请返回数据集列表按 r 核实，勿直接重复提交",
    sheet: writeSheet(
      "确认永久删除数据集",
      `${safe(dataset.display_id)} · ${safe(dataset.name)} · 不可撤销 · 本地参数摘要`,
      [
        { group: "本地参数摘要", label: "预览说明", value: "本地参数摘要（服务端无预览接口）" },
        { group: "本地参数摘要", label: "操作", value: "删除数据集（携带 UUID 幂等键）" },
        { group: "本地参数摘要", label: "执行身份", value: plain(actor.name) },
        { group: "目标数据集", label: "名称", value: safe(dataset.name) },
        {
          group: "目标数据集",
          label: "编号 / ID",
          value: `${safe(dataset.display_id)} · ${datasetId}`,
        },
        {
          group: "影响范围",
          label: "文件数 / 大小",
          value: `${dataset.file_count} 个文件 · ${bytes(dataset.total_size)}`,
        },
        {
          group: "影响范围",
          label: "关联项目数",
          value: `${dataset.project_count ?? 0} 个（若仍被引用服务端将返回 409 并保留数据）`,
        },
        {
          group: "并发保护",
          label: "生命周期修订",
          value: String(dataset.lifecycle_revision ?? 1),
        },
        { group: "风险与撤销", label: "可否撤销", value: "不可撤销（删除后无法恢复）" },
      ],
    ),
    verify: async (read, currentActor) => {
      const latest = await readDataset(read, datasetId);
      if (!managesDataset(currentActor, latest)) {
        throw new HttpFailure(403, "数据集管理权限已变化，删除未提交");
      }
      if (
        (dataset.lifecycle_revision != null &&
          latest.lifecycle_revision !== dataset.lifecycle_revision) ||
        (dataset.updated_at && latest.updated_at && latest.updated_at !== dataset.updated_at)
      ) {
        throw new Error("数据集在确认前已被修改（状态已过期），请刷新后核对");
      }
    },
    execute: async (send) => {
      await send(
        `/datasets/${encodeURIComponent(datasetId)}`,
        undefined,
        204,
        idempotencyKey,
        "DELETE",
      );
      const baseFacts: Fact[] = [
        { group: "写入回执", label: "操作", value: "删除数据集" },
        {
          group: "写入回执",
          label: "数据集",
          value: `${safe(dataset.name)} (${safe(dataset.display_id)})`,
        },
        { group: "写入回执", label: "数据集 ID", value: datasetId },
      ];
      return {
        receipt: writeSheet("数据集已删除", `${safe(dataset.name)} · 等待回读`, baseFacts),
        readBack: async (read) => {
          let gone = false;
          try {
            await read(`/datasets/${encodeURIComponent(datasetId)}`);
          } catch (error) {
            if (error instanceof HttpFailure && error.status === 404) gone = true;
            else throw error;
          }
          if (!gone) throw new Error("服务端回读仍存在该数据集，请返回列表刷新核对");
          return {
            receipt: writeSheet("数据集已删除并核验", `${safe(dataset.name)} · 已确认移除`, [
              ...baseFacts,
              { group: "回读核验", label: "核验结果", value: "已确认服务端返回 404（已移除）" },
            ]),
            refresh: { kind: "deskParent" },
          };
        },
      };
    },
  };
}

export function startSourceScanReview(
  dataset: DatasetOut,
  source: DatasetSourceOut,
  actor: Identity,
): Extract<Review, { kind: "mutation" }> {
  if (!managesDataset(actor, dataset)) {
    throw new HttpFailure(403, "当前账号没有触发此数据源扫描的权限");
  }
  if (dataset.archived_at) throw new Error("已归档数据集不支持启动目录扫描");
  if (source.unregistered_at || !source.enabled)
    throw new Error("来源已停用或已注销，无法启动扫描");
  const datasetId = uuid(dataset.id);
  const sourceId = uuid(source.id);
  return {
    kind: "mutation",
    actionLabel: "确认启动扫描",
    busyLabel: "正在提交目录扫描",
    uncertainMessage: "扫描提交结果待核对，未自动重发。请按 r 刷新来源详情核查是否存在活动扫描",
    sheet: writeSheet(
      "确认启动目录扫描",
      `${safe(source.name)} · 仅观测不自动登记 · 本地参数摘要`,
      [
        { group: "本地参数摘要", label: "预览说明", value: "本地参数摘要（服务端无预览接口）" },
        { group: "本地参数摘要", label: "操作", value: "启动数据源目录扫描（异步 202）" },
        { group: "本地参数摘要", label: "执行身份", value: plain(actor.name) },
        { group: "目标来源", label: "数据集", value: safe(dataset.name) },
        { group: "目标来源", label: "来源名称", value: safe(source.name) },
        { group: "目标来源", label: "来源 ID", value: sourceId },
        {
          group: "影响范围",
          label: "扫描说明",
          value: "仅扫描目录生成观测记录，不会自动登记或删除已有样本；若已有活动扫描则复用原运行",
        },
        { group: "并发保护", label: "配置修订", value: String(source.config_revision) },
        { group: "风险与撤销", label: "可否撤销", value: "异步只读扫描，不改动原件与已登记样本" },
      ],
    ),
    verify: async (read, currentActor) => {
      const latestDataset = await readDataset(read, datasetId);
      if (!managesDataset(currentActor, latestDataset)) {
        throw new HttpFailure(403, "数据集管理权限已变化，扫描未提交");
      }
      if (latestDataset.archived_at) throw new Error("数据集已被归档，无法启动扫描");
      const latestSource = (await read(
        `/dataset-sources/${encodeURIComponent(sourceId)}`,
      )) as DatasetSourceOut;
      check(
        latestSource?.id === sourceId && latestSource.dataset_id === datasetId,
        "目录来源与当前数据集不符",
      );
      if (latestSource.unregistered_at || !latestSource.enabled) {
        throw new Error("来源在确认前已被停用或注销，请刷新后核对");
      }
      if (latestSource.config_revision !== source.config_revision) {
        throw new Error("来源扫描配置已被其他会话修改（状态已过期），请刷新后核对");
      }
    },
    execute: async (send) => {
      const run = (await send(
        `/dataset-sources/${encodeURIComponent(sourceId)}/scans`,
        undefined,
        202,
      )) as DatasetScanOut & { created?: boolean };
      const runId = uuid(run?.id);
      check(run?.source_id === sourceId && typeof run.status === "string", "扫描回执格式无效");
      const createdNote = run.created === false ? "复用了已有活动扫描" : "已新建异步扫描运行";
      const baseFacts: Fact[] = [
        { group: "写入回执", label: "操作", value: "启动目录扫描" },
        { group: "写入回执", label: "扫描运行 ID", value: runId },
        { group: "写入回执", label: "受理方式", value: createdNote },
        { group: "写入回执", label: "初始状态", value: safe(run.status) },
      ];
      return {
        receipt: writeSheet("目录扫描已受理", `${createdNote} · 等待回读`, baseFacts),
        readBack: async (read) => {
          const latest = (await read(
            `/dataset-scans/${encodeURIComponent(runId)}`,
          )) as DatasetScanOut;
          check(latest?.id === runId && latest.source_id === sourceId, "回读扫描运行与回执不符");
          return {
            receipt: writeSheet(
              "目录扫描已受理并核验",
              `状态：${safe(latest.status)} · 已回读确认`,
              [
                ...baseFacts,
                { group: "回读核验", label: "最新状态", value: safe(latest.status) },
                { group: "回读核验", label: "观测文件数", value: safe(latest.counts?.file_count) },
              ],
            ),
            refresh: { kind: "desk", direction: "refresh" },
          };
        },
      };
    },
  };
}

export function sourceActions(
  dataset: DatasetOut,
  source: DatasetSourceOut,
  actor: Identity,
): DeskAction[] {
  if (!managesDataset(actor, dataset) || dataset.archived_at) return [];
  if (source.unregistered_at || !source.enabled) return [];
  return [
    {
      label: "启动目录扫描",
      hint: "异步扫描来源目录 · 仅观测不自动登记样本",
      select: () => startSourceScanReview(dataset, source, actor),
    },
  ];
}
