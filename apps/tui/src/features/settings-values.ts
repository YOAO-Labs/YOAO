import { check, safe, type Route } from "./desk.ts";

export function label(value: string) {
  check(typeof value === "string" && value.trim() !== "");
  const text = safe(value);
  return /[\\/:=?&;`$|]|\s--?\w|ak_|\b(?:authorization|bearer|cookie|password|token|secret|credential)\b/i.test(
    text,
  )
    ? "[已隐藏]"
    : text;
}

export function timestamp(value: string) {
  check(
    typeof value === "string" &&
      /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?$/.test(value) &&
      Number.isFinite(Date.parse(value)),
    "服务器返回的时间无效，请刷新后重试",
  );
  return value;
}

export function timeOrDash(value?: string | null) {
  return value == null ? "—" : timestamp(value);
}

export function toggle(value?: boolean) {
  check(value === undefined || typeof value === "boolean");
  return value === undefined ? "未返回" : value ? "已开启" : "已关闭";
}

export function searchable(
  route: Route,
  name: string,
  value: string,
  apply: (query: string) => Route,
): Route {
  route.search = {
    label: name,
    value,
    apply(text) {
      const query = text.trim();
      return apply(query ? label(query) : "");
    },
  };
  return route;
}
