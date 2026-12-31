import type { TrainingHubCatalog, TrainingProjectPage, TrainingQueuePage } from "@yoao/api-types";
import { aiPage } from "./ai-access.ts";
import { bytes, datasetTypes } from "./data-chain.ts";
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
  type Choice,
  type Route,
  type Row,
} from "./desk.ts";
import { jobStates } from "./jobs.ts";
import { frameworkChoices, frameworkName } from "./frameworks.ts";
import { labelOf } from "./project-fields.ts";

export function trainingProjects(search = ""): Route {
  const page = aiPage("在线学习项目", async (read, cursor) => {
    check(search.length <= 120, "项目搜索不超过 120 个字符");
    const data = (await read(
      `/training/projects${query({ limit, cursor, search, include_total: cursor === null })}`,
    )) as TrainingProjectPage;
    const pagination = pageInfo(data, cursor);
    const items = data.items.map((item): Row => {
      const id = uuid(item.id),
        name = safe(item.name),
        ready = count(item.ready_dataset_count),
        active = count(item.active_run_count);
      check(typeof item.can_prepare_dataset === "boolean");
      const status = item.can_prepare_dataset ? "可准备" : "受限";
      const dataType = labelOf(datasetTypes, item.data_type);
      return {
        id,
        values: {
          name,
          status,
          ready,
          active,
          type: dataType,
          reason: safe(item.preparation_reason),
        },
        facts: facts("项目", {
          项目: name,
          编号: item.display_id,
          "项目 ID": id,
          项目状态: item.status,
          数据类型: dataType,
          可准备训练数据: item.can_prepare_dataset,
          限制原因: item.preparation_reason,
          就绪数据版本: ready,
          活跃实验: active,
        }),
        link: { kind: "learning", projectId: id },
      };
    });
    return collection(
      [
        ["name", "项目"],
        ["status", "数据准备"],
        ["ready", "就绪版本"],
        ["active", "活跃实验"],
        ["type", "数据类型"],
        ["reason", "限制原因"],
      ],
      items,
      {
        ...pagination,
        summary: `${search ? `搜索 ${safe(search)} · ` : ""}Enter 查看项目学习记录 · i 查看准备条件`,
        empty: search ? "未匹配项目，按 / 清空搜索" : "暂无可管理的学习项目",
      },
    );
  });
  return {
    ...page,
    search: {
      label: "项目名称或编号",
      value: search,
      apply: (value) => trainingProjects(value.trim()),
    },
  };
}

const scopes = {
  active: "活跃",
  finished: "已结束",
  failed: "失败或失联",
  all: "全部状态",
} as const;
export function trainingQueue(state: keyof typeof scopes = "active", framework = ""): Route {
  return aiPage("训练队列与历史", async (read, cursor) => {
    const data = (await read(
      `/training/runs${query({ state, framework, cursor, limit, include_total: cursor === null })}`,
    )) as TrainingQueuePage;
    const pagination = pageInfo(data, cursor);
    const c = data.counts;
    const running = count(c.running),
      queued = count(c.queued);
    check(count(c.active) === running + queued);
    const aggregate = `排队 ${queued} · 执行 ${running} · 成功 ${count(c.succeeded)} · 失败 ${count(c.failed)} · 取消 ${count(c.cancelled)}`;
    const choices: Choice[] = [];
    for (const key of Object.keys(scopes) as (keyof typeof scopes)[])
      choices.push({ label: scopes[key], link: trainingQueue(key, framework) });
    choices.push(
      ...frameworkChoices(
        undefined,
        data.items.map(({ run }) => run.config.framework),
        (value) => trainingQueue(state, value),
      ),
    );
    const states = jobStates("training");
    const items = data.items.map(({ run, project_name, project_display_id }): Row => {
      const id = uuid(run.id),
        projectId = uuid(run.project_id);
      check(!framework || run.config.framework === framework, "实验与当前框架筛选不符");
      const status = Object.hasOwn(states, run.status) ? states[run.status][0] : safe(run.status);
      const name = safe(run.name),
        project = safe(project_name);
      return {
        id,
        values: {
          name,
          status,
          project,
          framework: safe(run.config.framework),
          created: safe(run.created_at),
        },
        facts: [
          ...facts("实验", {
            名称: name,
            状态: status,
            "实验 ID": id,
            项目: project,
            项目编号: project_display_id,
            "项目 ID": projectId,
            训练框架: run.config.framework,
            任务: run.task,
            "冻结版本 ID": run.dataset_id,
            "当前尝试 ID": run.current_attempt_id,
            创建时间: run.created_at,
            结束时间: run.completed_at,
            错误摘要: run.error_message,
          }),
          ...facts("当前框架 · 所有状态", {
            汇总: aggregate,
            活跃: c.active,
            统计口径: "失联仍计入活跃，也可在失败或失联中查找",
          }),
        ],
        link: { kind: "run", projectId, id },
      };
    });
    return collection(
      [
        ["name", "实验"],
        ["status", "状态"],
        ["project", "项目"],
        ["framework", "训练框架"],
        ["created", "创建时间"],
      ],
      items,
      {
        ...pagination,
        choices,
        summary: `${scopes[state]} · ${frameworkName(framework)} · 汇总不随状态筛选`,
        counts: aggregate,
        empty: "当前范围没有训练实验，按 f 切换状态或框架",
      },
    );
  });
}

function availability(enabled: boolean, online: boolean, busy: boolean) {
  if (!enabled) return "未启用";
  if (!online) return "离线";
  return busy ? "忙碌" : "空闲";
}

export function warehouses(): Route {
  return aiPage("训练仓库与执行器", async (read) => {
    const data = (await read("/training/catalog")) as TrainingHubCatalog;
    check(
      Array.isArray(data?.items) &&
        typeof data.enabled === "boolean" &&
        typeof data.online === "boolean" &&
        typeof data.busy === "boolean",
    );
    const state = availability(data.enabled, data.online, data.busy);
    const items: Row[] = [
      {
        id: "executor",
        values: {
          name: "训练执行器",
          status: state,
          summary: safe(data.resource_id ?? "未连接资源"),
        },
        facts: facts("执行器", {
          启用: data.enabled,
          在线: data.online,
          忙碌: data.busy,
          "执行器 ID": data.executor_id,
          "资源 ID": data.resource_id,
          最近心跳: data.last_seen_at,
          资源槽数: data.resource_slots?.length,
          仓库数: data.items.length,
        }),
      },
    ];
    for (const slot of data.resource_slots ?? []) {
      const status = availability(data.enabled, slot.online ?? false, slot.busy ?? false);
      items.push({
        id: `slot:${slot.resource_id}`,
        values: {
          name: safe(slot.resource_id),
          status,
          summary: `${safe(slot.device_kind)} · ${safe(slot.effective_device)}`,
        },
        facts: facts("资源槽", {
          "资源 ID": slot.resource_id,
          设备类型: slot.device_kind,
          配置设备: slot.configured_device,
          实际设备: slot.effective_device,
          可用设备: slot.available_devices?.map(safe).join("、"),
          "GPU UUID": slot.gpu_uuid,
          "统一内存 (MB)": slot.unified_memory_mb,
          "执行器 ID": slot.executor_id,
          在线: slot.online,
          忙碌: slot.busy,
          最近心跳: slot.last_seen_at,
        }),
      });
    }
    for (const item of data.items) {
      check(Array.isArray(item.base_models) && Array.isArray(item.capabilities?.tasks));
      const framework = safe(item.framework);
      items.push({
        id: `framework:${framework}`,
        values: {
          name: framework,
          status: item.compatible == null ? "未判定" : item.compatible ? "兼容" : "不兼容",
          summary: `${safe(item.version)} · ${item.base_models.length} 个基础模型`,
        },
        facts: [
          ...facts("训练仓库", {
            框架: framework,
            版本: item.version,
            插件: item.plugin_id,
            协议: item.protocol_version,
            执行方式: item.execution_mode,
            镜像摘要: item.image_digest,
            需要GPU: item.requires_gpu,
            兼容: item.compatible,
            数据合同: item.supported_dataset_contracts?.map(safe).join("、"),
            任务: item.capabilities.tasks.map(safe).join("、"),
            支持续训: item.capabilities.resume,
            支持产物下载: item.capabilities.artifact_download,
            支持模型注册: item.capabilities.model_registration,
          }),
          ...(item.parameter_schemas ?? []).flatMap((schema) =>
            facts("参数定义", {
              标识: schema.schema_id,
              任务: schema.task,
              模型族: schema.model_family,
              修订: schema.adapter_revision,
              字段数: schema.field_count,
              可编辑: schema.editable_count,
              兼容: schema.compatible,
              摘要: schema.schema_digest,
            }),
          ),
        ],
        link: baseModels(item.framework),
      });
    }
    return collection(
      [
        ["name", "执行器 / 资源 / 仓库"],
        ["status", "状态"],
        ["summary", "资源或版本"],
      ],
      items,
      {
        summary: data.items.length
          ? `${data.items.length} 个仓库 · Enter 查看基础模型 · i 查看参数定义`
          : "尚无训练仓库",
      },
    );
  });
}

function baseModels(framework: string): Route {
  return aiPage("仓库基础模型", async (read) => {
    const catalog = (await read("/training/catalog")) as TrainingHubCatalog;
    const item = catalog.items.find((x) => x.framework === framework);
    check(item, "训练仓库已变化，请返回刷新");
    const title = `${safe(item.framework)} · ${safe(item.version)}`;
    const items = item.base_models.map((model): Row => {
      const task = model.task ?? "detect",
        caps = model.capabilities;
      const registration =
        caps?.model_registration ?? (task === "detect" && item.capabilities.model_registration);
      const status = model.unavailable_reason
        ? "不可用"
        : model.compatible === false
          ? "不兼容"
          : model.compatible
            ? "兼容"
            : "未判定";
      return {
        id: safe(model.id),
        values: {
          name: safe(model.id),
          status,
          task,
          family: safe(model.model_family),
          size: bytes(model.size_bytes),
        },
        facts: facts("基础模型", {
          框架: item.framework,
          版本: item.version,
          标识: model.id,
          任务: task,
          模型族: model.model_family,
          规格: model.model_size,
          大小: bytes(model.size_bytes),
          "SHA-256": model.sha256,
          兼容: model.compatible,
          不可用原因: model.unavailable_reason,
          支持注册: registration,
          支持续训: caps?.resume,
          支持下载: caps?.artifact_download,
        }),
      };
    });
    return collection(
      [
        ["name", "基础模型"],
        ["status", "状态"],
        ["task", "任务"],
        ["family", "模型族"],
        ["size", "大小"],
      ],
      items,
      { summary: title, empty: "仓库内没有基础模型" },
    );
  });
}
