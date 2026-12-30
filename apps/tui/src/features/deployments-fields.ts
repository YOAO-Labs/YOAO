import { check, count, safe, uuid } from "./desk.ts";

export const base = "/admin/plugin-deployments";

export function list<T>(items: T[] | undefined): T[] {
  check(Array.isArray(items));
  return items;
}

export function label(labels: Record<string, string>, key: unknown) {
  check(typeof key === "string" && Object.hasOwn(labels, key));
  return labels[key]!;
}

export function flag(value: unknown) {
  check(value == null || typeof value === "boolean");
  return value;
}

export function numberOf(value: unknown) {
  return value == null ? undefined : count(value);
}

export function idOf(value: unknown) {
  return value == null ? undefined : uuid(value);
}

export function nodeKey(value: unknown) {
  check(
    typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value) && safe(value) === value,
    "节点标识无效",
  );
  return value;
}

export function stamp(value: unknown) {
  if (value == null || value === "") return "—";
  check(
    typeof value === "string" &&
      /^\d{4}-\d\d-\d\d[T ][\d:.]+(?:Z|[+-]\d\d:\d\d)?$/.test(value) &&
      Number.isFinite(Date.parse(value)),
  );
  return value;
}

export function name(value: unknown) {
  if (value == null || value === "") return "—";
  if (
    typeof value !== "string" ||
    !/^[\p{L}\p{N}][\p{L}\p{N} _()+.·（）-]{0,159}$/u.test(value) ||
    safe(value) !== value ||
    /\.[a-z]{2,}\b|\d+\.\d+\.\d+\.\d+|\b(?:ssh|curl|docker|bash|sh|sudo|python\d*|wget|token|password|cookie|secret|authorization)\s| --/i.test(
      value,
    )
  )
    return "[已隐藏]";
  return value;
}

export function code(value: unknown) {
  if (value == null || value === "") return "—";
  if (
    typeof value !== "string" ||
    !/^[a-z0-9][a-z0-9_.+-]{0,159}$/i.test(value) ||
    safe(value) !== value
  )
    return "[已隐藏]";
  if (/^yoao\.[a-z0-9_.-]+$/i.test(value)) return value;
  return name(value);
}

export function codes(values?: unknown[]) {
  return values == null ? "—" : list(values).map(code).join("、") || "无";
}

export function digest(value: unknown) {
  return typeof value === "string" && /^(?:sha256:)?[a-f0-9]{7,64}$/i.test(value)
    ? value
    : undefined;
}

export function size(values?: unknown[]) {
  return values == null ? undefined : list(values).length;
}

export function diagnostic(value: unknown) {
  return value ? "有异常（原始诊断已隐藏）" : "—";
}

export function matches(search: string, ...fields: string[]) {
  return !search || fields.some((field) => field.toLowerCase().includes(search.toLowerCase()));
}
