import { HttpFailure, type Identity } from "../runtime/session.ts";
import { safe, uuid, type Route } from "./desk.ts";
import type { Access, Fact } from "./model.ts";

export function canManageAI(actor: Identity) {
  return actor.role === "super_admin" || actor.role === "project_admin";
}

export function requireAI(actor: Identity, superOnly = false) {
  if (superOnly ? actor.role !== "super_admin" : !canManageAI(actor)) {
    throw new HttpFailure(403, superOnly ? "仅超级管理员可查看此项" : "无权管理模型与学习");
  }
}

export function requireLearning(actor: Identity, access: Access | undefined, projectId: string) {
  if (
    !canManageAI(actor) ||
    access?.projectId !== uuid(projectId) ||
    !access.isManager ||
    !access.capabilities.includes("project.manage")
  ) {
    throw new HttpFailure(403, "没有此项目的管理权限，请重新选择项目");
  }
}

export function aiPage(title: string, load: Route["load"], superOnly = false): Route {
  return {
    title,
    async load(read, cursor, actor, access) {
      requireAI(actor, superOnly);
      try {
        return await load(read, cursor, actor, access);
      } catch (error) {
        if (error instanceof HttpFailure && error.status === 503)
          throw new HttpFailure(503, `${title}暂不可用（HTTP 503），请检查平台服务状态`);
        throw error;
      }
    },
  };
}

export function learningPage(projectId: string, title: string, load: Route["load"]): Route {
  return {
    projectId: uuid(projectId),
    title,
    async load(read, cursor, actor, access) {
      requireLearning(actor, access, projectId);
      return load(read, cursor, actor, access);
    },
  };
}

const privateKey =
  /token|secret|passw|credential|signature|authorization|cookie|api[_-]?key|access[_-]?key|private[_-]?key|headers?|(?:^|[_-])(?:url|uri|endpoint|path|bucket|dsn|env|argv|command|storage_key|object_key|logs?)(?:$|[_-])/i;
export function parameters(group: string, values: unknown): Fact[] {
  const rows: Fact[] = [];
  function visit(prefix: string, value: unknown, depth: number) {
    if (depth > 8 || rows.length >= 500) throw new Error("参数层级或数量超过显示限制");
    if (value !== null && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        if (privateKey.test(key)) continue;
        const label = Array.isArray(value)
          ? `${prefix}[${key}]`
          : prefix
            ? `${prefix}.${safe(key)}`
            : safe(key);
        visit(label, child, depth + 1);
      }
    } else if (prefix) {
      const hidden =
        typeof value === "string" &&
        /^(?:\s*[{[]|\/|[a-z]:[\\/]|-----BEGIN )|\S+:\S+@/i.test(value);
      rows.push({ group, label: prefix, value: hidden ? "[已隐藏]" : safe(value) });
    }
  }
  visit("", values, 0);
  return rows;
}
