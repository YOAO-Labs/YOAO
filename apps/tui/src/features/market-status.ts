import type {
  InferenceReadinessResponse,
  ManagerStatus,
  PluginInstallationResponse,
} from "@yoao/api-types";
import { aiPage } from "./ai-access.ts";
import { check, collection, facts, safe, uuid, type Route, type Row } from "./desk.ts";
import { names, text } from "./market-fields.ts";
import { labelOf } from "./project-fields.ts";

const checks = { ok: "通过", warn: "提示", action_required: "需处理" };
export function readiness(registryId?: string): Route {
  return aiPage(
    "推理就绪检查",
    async (read) => {
      const data = (await read(
        "/admin/ml-integrations/inference-readiness",
      )) as InferenceReadinessResponse;
      check(Array.isArray(data?.items));
      const selected = registryId
        ? data.items.filter((b) => b.registry_id === registryId)
        : data.items;
      const rows = selected.map((b): Row => {
        const id = uuid(b.registry_id);
        check(typeof b.ready === "boolean" && Array.isArray(b.checks));
        return {
          id,
          values: {
            name: text(b.name),
            status: b.ready ? "就绪" : "未就绪",
            summary: text(b.summary),
          },
          facts: [
            ...facts("推理就绪", {
              "实例 ID": id,
              名称: text(b.name),
              "插件 ID": text(b.plugin_id),
              就绪: b.ready,
              结论: text(b.summary),
              "GPU 资源 ID": text(b.gpu_resource_id),
              调度模式: text(b.gpu_arbiter_mode),
              仲裁就绪: b.gpu_arbiter_ready,
              生命周期模式: text(b.lifecycle_gate),
            }),
            ...b.checks.flatMap((item) =>
              facts(text(item.label), {
                状态: labelOf(checks, item.status),
                ...(item.key === "storage_inputs" || item.key === "container_health"
                  ? {}
                  : { 说明: text(item.message) }),
              }),
            ),
          ],
          link: { kind: "instance", id },
        };
      });
      return collection(
        [
          ["name", "实例"],
          ["status", "推理状态"],
          ["summary", "检查结论"],
        ],
        rows,
        {
          summary: `GPU 仲裁 ${text(data.gpu_arbiter_global_mode)} · 启用切换 ${safe(data.gpu_arbiter_rollout_enabled)} · 连通性来自注册记录`,
          empty: registryId ? "该实例没有就绪记录，请返回刷新实例" : "暂无就绪检查记录",
        },
      );
    },
    true,
  );
}

const installationStates = {
  prepared: "已准备",
  active: "已启用",
  disabled: "已停用",
  needs_reauth: "需重新认证",
  retired: "已退役",
};
export function installations(): Route {
  return aiPage(
    "推理安装记录",
    async (read) => {
      const data = (await read(
        "/admin/ml-integrations/plugins/installations",
      )) as PluginInstallationResponse[];
      check(Array.isArray(data));
      const rows = data.map(({ installation: i, registry_id, summary: s }): Row => {
        const id = uuid(i.installation_id);
        const registryId = uuid(registry_id);
        const status = labelOf(installationStates, i.status);
        const name = text(s?.display_name ?? i.manifest.display_name ?? i.manifest.plugin_id);
        const mode = text(i.execution_mode ?? s?.execution_mode);
        return {
          id,
          values: { name, status, mode, version: text(i.manifest.version) },
          facts: facts("安装记录", {
            "安装 ID": id,
            "实例 ID": registryId,
            名称: name,
            "插件 ID": text(i.manifest.plugin_id),
            版本: text(i.manifest.version),
            安装状态: status,
            修订: i.revision,
            期望运行状态: i.desired_state,
            意图修订: i.intent_revision,
            接入方式: mode,
            来源: i.source_tier ?? s?.source_tier,
            声明能力: names(i.manifest.capabilities),
            声明模型: names(i.manifest.models.map((m) => m.id)),
            设备: text(s?.device ?? i.manifest.resource.device),
            逻辑设备: text(i.resource.logical_device),
            本地仲裁: s?.locally_arbitrated_gpu,
            "GPU 资源 ID": text(i.resource.gpu_resource_id),
          }),
          link: i.status === "retired" ? undefined : { kind: "instance", id: registryId },
        };
      });
      return collection(
        [
          ["name", "推理服务"],
          ["status", "安装状态"],
          ["mode", "接入方式"],
          ["version", "版本"],
        ],
        rows,
        {
          summary: "安装状态不代表模型已加载或项目可用",
          empty: "暂无推理安装记录",
        },
      );
    },
    true,
  );
}

export function operations(): Route {
  return aiPage(
    "模型服务维护状态",
    async (read) => {
      const data = (await read("/admin/ml-backend-operations/status")) as ManagerStatus;
      check(
        typeof data?.available === "boolean" &&
          Array.isArray(data.services) &&
          Array.isArray(data.jobs),
      );
      const rows: Row[] = [
        {
          id: "manager",
          values: {
            name: "维护程序",
            status: data.available ? "可用" : "不可用",
            note: text(data.reason),
          },
          facts: facts("维护程序", { 可用: data.available, 原因: text(data.reason) }),
        },
      ];
      for (const s of data.services)
        rows.push({
          id: `service:${text(s.provider)}`,
          values: {
            name: text(s.provider),
            status: s.can_maintain ? "可维护" : "不可维护",
            note: text(s.reason),
          },
          facts: facts("模型服务", {
            服务: text(s.provider),
            可维护: s.can_maintain,
            原因: text(s.reason),
          }),
        });
      for (const j of data.jobs)
        rows.push({
          id: uuid(j.id),
          values: {
            name: `${text(j.provider)} · 维护作业`,
            status: text(j.status),
            note: text(j.phase),
            updated: text(j.updated_at),
          },
          facts: facts("维护作业", {
            "维护作业 ID": j.id,
            服务: text(j.provider),
            状态: text(j.status),
            阶段: text(j.phase),
            创建时间: text(j.created_at),
            更新时间: text(j.updated_at),
            有错误记录: !!j.error,
          }),
        });
      return collection(
        [
          ["name", "对象"],
          ["status", "维护状态"],
          ["note", "原因 / 阶段"],
          ["updated", "更新时间"],
        ],
        rows,
        {
          summary: "仅显示维护程序、服务和近期作业状态，不显示日志",
        },
      );
    },
    true,
  );
}
