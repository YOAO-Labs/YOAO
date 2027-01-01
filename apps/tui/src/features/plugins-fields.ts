import type { ManageablePluginInstanceOut, PublicPluginCatalogStatusItem } from "@yoao/api-types";
import { check, facts, safe, type Choice, type Route } from "./desk.ts";
import { text as publicText } from "./market-fields.ts";

export const extensions = {
  inference: "推理服务",
  trainer: "训练器",
  format_adapter: "格式适配器",
  notification_channel: "通知渠道",
  workbench: "工作台插件",
};
export const tiers = { builtin: "内置", official: "官方", third_party: "第三方" };
export const modes = {
  direct: "HTTP 直连",
  container: "受管容器",
  uv_venv: "独立 uv 环境",
  local_process: "本地隔离进程",
  stdio: "受限子进程 (stdio)",
  builtin: "进程内内置",
  builtin_org: "组织内置",
  builtin_personal: "个人免部署",
  retired_legacy: "旧版通道",
  sandbox: "工作台沙箱",
};
export const states = {
  active: "已启用",
  enabled: "已启用",
  prepared: "已预留",
  registered: "待资格核验",
  qualified: "已核验待启用",
  needs_reauth: "需重授权",
  disabled: "已停用",
  retired: "已退役",
};
export type Extension = keyof typeof extensions;
export type Status = keyof typeof states;

export function label(labels: Record<string, string>, key: unknown): string {
  if (key == null) return "—";
  check(typeof key === "string" && Object.hasOwn(labels, key));
  return labels[key];
}

export function flag(value: unknown) {
  check(value == null || typeof value === "boolean");
  return safe(value);
}

export function text(value: unknown): string {
  check(value == null || typeof value === "string");
  if (!value) return "—";
  const command =
    /\b(?:curl|wget|sudo|bash|sh|pip|npm|docker|python\d*|uv|yoao)\s+(?:[-./]|run\b|install\b|plugins\b|exec\b)|^\s*(?:curl|wget|sudo|echo|bash|sh|cat)\s|\$\(|`/i;
  const sensitive =
    /\\|\/(?!v\d+\b)|\b(?:traceback|authorization|cookie|bearer|password|secret|credential|token|api[_ -]?key|x-[\w-]+\s*:|ak_|yoao_cap_)|(?:token|secret|passw|private[_ -]?key|header|logs?|command|argv)\w*\s*[:=]|-----BEGIN/i;
  if (command.test(value) || sensitive.test(value)) return "[已隐藏]";
  return publicText(value);
}

export function identifier(value: unknown) {
  check(
    typeof value === "string" &&
      /^[\w][\w.-]{0,127}$/.test(value) &&
      !value.includes("..") &&
      text(value) === value,
    "插件标识无效，请刷新后重试",
  );
  return value;
}

export function array<T>(items: T[] | undefined): T[] {
  check(Array.isArray(items));
  return items;
}

export function names(items: string[] | null | undefined) {
  return items == null ? "—" : array(items).map(text).join("、") || "无";
}

export function digest(value: string | null | undefined) {
  return value && /^(?:sha256:)?[a-f0-9]{7,64}$/i.test(value) ? value : "—";
}

export function dependencies(
  item: Pick<
    PublicPluginCatalogStatusItem,
    "required_by" | "disable_blocker_reason" | "can_disable"
  >,
) {
  return facts("停用影响", {
    依赖方: names(item.required_by),
    允许停用: flag(item.can_disable),
    停用受限原因: text(item.disable_blocker_reason),
  });
}

export function eligibility(item: ManageablePluginInstanceOut) {
  check(typeof item.can_start === "boolean");
  return facts("启动资格", {
    允许启动: item.can_start,
    启动受限原因: text(item.start_blocker_reason),
    需要宿主机部署器: flag(item.requires_host_runner),
    部署器在线且已纳管:
      item.requires_host_runner === false ? "不适用" : flag(item.runner_available),
  });
}

export function matching(q: string, fields: string[]) {
  return !q || fields.join(" ").toLowerCase().includes(q.toLowerCase());
}

export function options(
  all: string,
  labels: Record<string, string>,
  select: (key?: string) => Route,
): Choice[] {
  return [
    { label: all, link: select() },
    ...Object.entries(labels).map(([key, label]) => ({ label, link: select(key) })),
  ];
}
