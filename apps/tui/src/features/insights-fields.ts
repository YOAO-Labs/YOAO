import { HttpFailure } from "../runtime/session.ts";
import { check, pageInfo, safe, type Route } from "./desk.ts";
import { governancePage } from "./governance-access.ts";

export const periods = { today: "今日", "7d": "近 7 天", "1m": "近 30 天" };
export type Period = keyof typeof periods;
export type Project = { id: string; name: string; owner: string };

export function scoped(title: string, project: Project | undefined, load: Route["load"]) {
  return governancePage(title, project ? "teamManager" : "teamRoot", (read, cursor, actor) => {
    if (actor.role === "project_admin" && project?.owner !== actor.id)
      throw new HttpFailure(403, "只能查看自己负责的项目绩效");
    return load(read, cursor, actor);
  });
}

export function label(value: unknown) {
  check(typeof value === "string");
  const text = safe(value);
  if (
    /^(?:\s*[{[]|-----BEGIN )|[\\/]|\S+:\S+@|(?:^|\s)(?:\$|sudo|curl|wget|bash|sh|python\d*|docker|kubectl)\s|\s--[\w-]+|\b[\w-]+:\s|[\r\n]/i.test(
      value,
    )
  )
    return "[已隐藏]";
  return text;
}

export function term(input: string) {
  const value = input.trim();
  check(!value || label(value) === value, "请输入名称、编号或邮箱，不要包含链接或敏感信息");
  return value;
}

export function pagination(page: Parameters<typeof pageInfo>[0], cursor: string | null) {
  const result = pageInfo(page, cursor);
  if (result.nextCursor !== null)
    check(
      safe(result.nextCursor) === result.nextCursor &&
        !/^(?:\/|[a-z]:|[{\[])|[\\\s]/i.test(result.nextCursor) &&
        page.items.length,
    );
  check(result.total === null || result.total >= page.items.length);
  return result;
}

const names: Record<string, string> = {
  super_admin: "超级管理员",
  project_admin: "项目管理员",
  employee: "员工",
  viewer: "观察者",
  annotator: "标注员",
  reviewer: "审核员",
};

export function roleLabel(role: string) {
  check(typeof role === "string");
  return Object.hasOwn(names, role) ? names[role] : label(role);
}

const reasons: Record<string, string> = {
  missing: "漏标",
  extra: "多标",
  wrong_label: "类别错误",
  wrong_geometry: "位置或尺寸不准",
};

export function reason(type: string) {
  return Object.hasOwn(reasons, type) ? reasons[type] : label(type);
}

export function change(value: unknown) {
  if (value == null) return "—";
  check(typeof value === "number" && Number.isFinite(value));
  return `${value > 0 ? "+" : ""}${value}%`;
}

export function score(value: unknown) {
  check(typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100);
  return value;
}

export function dateText(value: unknown) {
  check(
    typeof value === "string" &&
      /^\d{4}-\d\d-\d\d(?:T\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?)?$/.test(value),
  );
  const day = value.slice(0, 10);
  check(Number.isFinite(Date.parse(value)) && new Date(day).toISOString().slice(0, 10) === day);
  return value;
}
