import { check, safe } from "./desk.ts";

export function label(value: unknown) {
  check(typeof value === "string" && value.trim());
  const text = safe(value);
  if (
    text !== value ||
    !/^[\p{L}\p{N}_.@+()（）· -]{1,255}(?::\d{1,2})?$/u.test(text) ||
    /\b(?:curl|docker|bash|powershell|authorization|cookie|bearer|password|token|secret|api[_ -]?key)\b|\s--|\b(?:\d{1,3}\.){3}\d{1,3}\b/i.test(
      text,
    )
  )
    return "[已隐藏]";
  return text;
}

export function code(value: unknown) {
  if (value == null || value === "") return "—";
  check(typeof value === "string");
  return /^[a-z0-9_]{1,96}$/.test(value) ? safe(value) : "[说明已隐藏]";
}

export function stamp(value: unknown) {
  if (value == null) return "未上报";
  check(
    typeof value === "string" &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?$/.test(value) &&
      Number.isFinite(Date.parse(value)),
  );
  return value;
}

export function metric(value: unknown, unit = "") {
  if (value == null) return "未上报";
  check(typeof value === "number" && Number.isFinite(value));
  return `${value}${unit}`;
}

export function rate(value: unknown) {
  if (value == null) return "未上报";
  check(typeof value === "number" && value >= 0 && value <= 1);
  return `${Number((value * 100).toFixed(6))}%`;
}

export function flag(value: unknown) {
  check(value == null || typeof value === "boolean");
  return value == null ? "未知" : safe(value);
}

export function state(value: string) {
  check(typeof value === "string");
  switch (value) {
    case "connected":
      return "已连接";
    case "disconnected":
      return "未连接";
    case "error":
      return "离线";
    default:
      return "状态未知";
  }
}

export function mode(value: string) {
  check(value === "off" || value === "observe" || value === "enforce");
  return { off: "关闭", observe: "观测", enforce: "强制" }[value];
}
