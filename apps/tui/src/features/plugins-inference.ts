import type {
  PluginAssetApprovalState,
  PluginAssetSelection,
  PluginInstallationResponse,
  PluginSelectionKey,
} from "@yoao/api-types";
import { check, collection, count, facts, uuid, type Route, type Row } from "./desk.ts";
import { governancePage } from "./governance-access.ts";
import { array, digest, flag, label, names, text } from "./plugins-fields.ts";
import { manageableProjects } from "./plugins-projects.ts";
import { section } from "./project-fields.ts";

export const installationPath = "/admin/ml-integrations/plugins/installations";

const variantKey =
  /^(lang|series|size|variant|type|precision|model|language|scale|device|backbone|version|resolution)$/;
const credentialMarker =
  /token|secret|passw|credential|bearer|cookie|authorization|signature|(?:api|access|private)[_-]?key|(?:^|[_-])(?:ak|sk|gh[pousr]|yoao_cap)[_-]/i;

function variantEntries({ variants }: PluginSelectionKey) {
  check(variants && typeof variants === "object" && !Array.isArray(variants));
  const entries = Object.entries(variants);
  check(entries.every(([, value]) => typeof value === "string" && value.length > 0));
  return entries;
}

function visibleVariant(key: string, value: string) {
  return (
    variantKey.test(key) &&
    value.length <= 64 &&
    /^[a-z0-9][a-z0-9_-]*(?:\.\d[a-z0-9_-]*)*$/i.test(value) &&
    !credentialMarker.test(value) &&
    text(value) === value
  );
}

function selection(
  item: PluginAssetSelection,
  index: number,
  approvals?: PluginSelectionKey[],
): Row {
  const assets = array(item.assets);
  const bytes = count(assets.reduce((n, a) => n + count(a.size_bytes), 0));
  const model = text(item.model_id);
  const entries = variantEntries(item);
  const approved = approvals?.some(
    (a) =>
      a.model_id === item.model_id &&
      Object.keys(a.variants).length === entries.length &&
      entries.every(([k, v]) => a.variants[k] === v),
  );
  const variants = entries
    .filter(([key, value]) => visibleVariant(key, value))
    .map(([key, value]) => `${key}=${value}`);
  if (variants.length !== entries.length) variants.push("其他参数已隐藏");
  const variant = variants.join("、") || "默认";
  const state = approved == null ? "计划" : approved ? "已批准" : "未批准";
  return {
    id: `selection:${index}`,
    values: { model, state, variant, bytes },
    facts: [
      ...facts("模型组合", {
        模型: model,
        变体: variant,
        状态: state,
        无需资产: flag(item.asset_free),
        资产数: assets.length,
        "合计（字节）": bytes,
      }),
      ...assets.flatMap((a) =>
        facts("组合资产", { SHA256: digest(a.sha256), "大小（字节）": a.size_bytes }),
      ),
    ],
  };
}

function approval(id: string, plugin: string, version: string, hash: string): Route {
  return governancePage("权重资产审批", "root", async (read) => {
    const result = (await read(`${installationPath}/${id}/assets`)) as PluginAssetApprovalState;
    const revision = count(result?.revision);
    const decision = result.decision;
    check(decision !== undefined);
    const rows: Row[] = [];
    if (decision) {
      const descriptor = decision.descriptor;
      check(
        descriptor?.plugin_id === plugin &&
          descriptor.plugin_version === version &&
          descriptor.asset_manifest_sha256 === hash,
        "资产清单与当前插件或版本不符，请返回刷新实例",
      );
      const approved = array(decision.approved);
      for (const key of approved) variantEntries(key);
      for (const [i, item] of array(descriptor.selections).entries())
        rows.push(selection(item, i, approved));
    }
    return collection(
      [
        ["model", "模型"],
        ["state", "审批状态"],
        ["variant", "变体"],
        ["bytes", "大小（字节）"],
      ],
      rows,
      {
        summary: `${plugin} · 资产修订 ${revision}${decision ? ` · 对应安装修订 ${count(decision.expected_installation_revision)} · 已批准 ${decision.approved.length} 组` : ""}`,
        empty: "当前安装尚未上报审批清单",
      },
    );
  });
}

export function inferenceRows(item: PluginInstallationResponse): Row[] {
  const { installation: inst, summary } = item;
  const manifest = inst.manifest;
  const registry = uuid(item.registry_id);
  const device = text(inst.resource?.logical_device);
  const info = facts("部署与资源", {
    "注册实例 ID": registry,
    "归属节点 ID": inst.owner_node_id == null ? null : uuid(inst.owner_node_id),
    期望状态: label({ running: "运行", stopped: "停止" }, inst.desired_state),
    意图修订: inst.intent_revision == null ? null : count(inst.intent_revision),
    逻辑设备: device,
    设备类型: text(manifest.resource.device),
    本机仲裁: flag(summary?.locally_arbitrated_gpu),
    "物理 GPU": text(inst.resource.physical_gpu_uuid),
    "GPU 资源 ID": text(inst.resource.gpu_resource_id),
    "显存要求（MB）":
      manifest.resource.gpu_memory_mb == null ? null : count(manifest.resource.gpu_memory_mb),
    "内存要求（MB）":
      manifest.resource.memory_mb == null ? null : count(manifest.resource.memory_mb),
    "SDK 兼容性": text(manifest.sdk_compatibility),
  });
  const rows = [
    section(
      "device",
      "部署与资源",
      device,
      info,
      inst.status === "retired" ? undefined : { kind: "instance", id: registry },
    ),
  ];
  if (inst.status !== "retired")
    rows.push(
      section(
        "impact",
        "项目兼容性与启用情况",
        "按注册实例查询",
        info,
        manageableProjects({ registry_id: registry }),
      ),
    );
  const hash = manifest.asset_manifest_sha256;
  if (hash) {
    check(/^[a-f\d]{64}$/i.test(hash));
    const version = text(manifest.version);
    check(version === manifest.version);
    rows.push(
      section(
        "approval",
        "权重资产审批",
        "查看已上报的模型组合",
        facts("权重资产", { "资产清单 SHA256": hash }),
        approval(inst.installation_id, manifest.plugin_id, version, hash),
      ),
    );
  }
  if (manifest.weight_plan) {
    const plan = manifest.weight_plan;
    for (const [i, w] of array(plan.weights).entries())
      rows.push(
        section(
          `weight:${i}`,
          "按需权重",
          text(w.id),
          facts("权重计划", {
            "权重 ID": text(w.id),
            "大小（字节）": count(w.size_bytes),
            SHA256: digest(w.sha256),
            许可: text(w.license),
            允许再分发: flag(w.redistributable),
          }),
        ),
      );
    for (const [i, s] of array(plan.selections).entries()) {
      const row = selection(s, i);
      const { model, variant } = row.values;
      rows.push(section(row.id, "计划模型组合", `${model} · ${variant}`, row.facts));
    }
  }
  for (const [i, model] of manifest.models.entries())
    rows.push(
      section(
        `model:${i}`,
        text(model.id),
        text(model.task),
        facts("声明模型", {
          模型: text(model.id),
          任务: text(model.task),
          交互式: flag(model.is_interactive),
          输入: names(model.supported_inputs),
          提示: names(model.supported_prompts),
          几何输出: names(model.supported_geometric_outputs),
        }),
      ),
    );
  for (const [i, m] of (manifest.managed_model_compatibility ?? []).entries())
    rows.push(
      section(
        `compat:${i}`,
        "受控回流",
        text(m.framework),
        facts("兼容性", {
          框架: text(m.framework),
          格式: m.format === null ? "原生检查点" : text(m.format),
          运行设备: text(m.runtime_device),
        }),
      ),
    );
  if (manifest.ui) {
    for (const [i, panel] of array(manifest.ui.panels).entries())
      rows.push(
        section(
          `panel:${i}`,
          "面板声明",
          text(panel.title),
          facts("声明不代表已授权", {
            "面板 ID": text(panel.id),
            标题: text(panel.title),
            说明: text(panel.description),
            位置: text(panel.slot),
            场景: names(panel.contexts),
            视图协议: text(panel.view_protocol),
            初始方法: text(panel.initial_method),
            方法: names(panel.methods),
            提案方法: names(panel.proposal_methods),
          }),
        ),
      );
    for (const [i, method] of array(manifest.ui.rpc_methods).entries())
      rows.push(
        section(
          `method:${i}`,
          "方法声明",
          text(method.name),
          facts("方法声明", {
            方法: text(method.name),
            说明: text(method.description),
            只读: flag(method.read_only),
            输出: text(method.output_kind),
            "超时（毫秒）": method.timeout_ms == null ? null : count(method.timeout_ms),
            提案协议: text(method.proposal_protocol),
          }),
        ),
      );
  }
  return rows;
}
