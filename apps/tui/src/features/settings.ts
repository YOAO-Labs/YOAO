import type { ApiKeyOut, UserOut } from "@yoao/api-types";
import { check, collection, details, facts, uuid, type Route, type Row } from "./desk.ts";
import { apiKeyActions } from "./governance-writes.ts";
import { governancePage } from "./governance-access.ts";
import { label, timeOrDash, timestamp } from "./settings-values.ts";

export { notificationSettings } from "./settings-notifications.ts";
export { systemSettings } from "./settings-system.ts";

const roles: Record<string, string> = {
  super_admin: "超级管理员",
  project_admin: "项目管理员",
  employee: "员工",
  viewer: "观察者",
};

export function profile(): Route {
  return governancePage("个人资料", "all", async (read, _, actor) => {
    const user = (await read("/auth/me")) as UserOut;
    check(
      uuid(user?.id) === actor.id && user.role === actor.role && user.edition === actor.edition,
      "账号、角色或版本已变化，请重新登录",
    );
    check(user.edition === "team" || user.edition === "personal");
    const reset = user.password_admin_reset_at;
    const scheduled = user.deactivation_scheduled_at;
    const avatar = user.avatar_ref;
    check(avatar == null || typeof avatar === "string");
    return details(
      [
        ...facts("基本资料", {
          姓名: label(user.name),
          邮箱: label(user.email),
          角色: roles[user.role],
          数据组: user.group_name == null ? "未分组" : label(user.group_name),
          头像:
            avatar == null
              ? "姓名首字母"
              : avatar.startsWith("preset:")
                ? "预设头像"
                : "自定义头像",
          版本: user.edition === "personal" ? "个人版" : "团队版",
          "账号 ID": user.id,
          注册时间: timestamp(user.created_at),
          邮箱验证时间: timeOrDash(user.email_verified_at),
        }),
        ...facts("密码与登录会话", {
          管理员重置时间: timeOrDash(reset),
          密码要求: "新密码至少 8 位，需包含大小写字母和数字",
          上次登录: timeOrDash(user.last_login_at),
          最近在线: timeOrDash(user.last_seen_at),
          其他设备: "退出其他设备不影响当前登录，也不会撤销 API 密钥",
        }),
        ...facts("账号注销", {
          状态: scheduled ? "注销申请已提交，生效后自动停用" : "无待生效的注销申请",
          提交时间: timeOrDash(user.deactivation_requested_at),
          生效时间: timeOrDash(scheduled),
          冷静期: "提交后 7 天内可在网页撤销；注销后保留历史标注和审计记录",
        }),
      ],
      {
        summary: reset
          ? "管理员已重置密码，请先在网页设置个人密码"
          : "当前账号 · 仅查看，不修改资料或会话",
      },
    );
  });
}

const scopes: Record<string, string> = {
  "*": "完全访问",
  "annotations:read": "读取标注",
  "annotations:write": "写入标注",
  "predictions:read": "读取预测",
  "datasets:read": "读取数据集",
  "datasets:write": "写入数据集",
  "tasks:read": "读取任务",
  "tasks:write": "写入任务",
};

function scopeName(scope: string) {
  check(typeof scope === "string");
  return Object.hasOwn(scopes, scope)
    ? `${scopes[scope]}（${scope}）`
    : "未识别的范围（内容已隐藏）";
}

export function apiKeys(): Route {
  return governancePage("API 密钥", "all", async (read, _cursor, actor) => {
    const keys = (await read("/me/api-keys")) as ApiKeyOut[];
    check(Array.isArray(keys));
    const now = Date.now();
    let revoked = 0;
    let expired = 0;
    const ids = new Set<string>();
    const rows = keys.map((key): Row => {
      const id = uuid(key?.id);
      check(!ids.has(id) && Array.isArray(key.scopes));
      ids.add(id);
      const name = label(key.name);
      const expires = key.expires_at === null ? "永不过期" : timestamp(key.expires_at);
      const used = key.last_used_at === null ? "从未使用" : timestamp(key.last_used_at);
      const revokedAt = key.revoked_at === null ? null : timestamp(key.revoked_at);
      let status = "有效";
      if (revokedAt) {
        revoked++;
        status = "已吊销";
      } else if (key.expires_at !== null && Date.parse(expires) < now) {
        expired++;
        status = "已过期";
      }
      const permissions = key.scopes.map(scopeName);
      const scope = key.scopes.includes("*")
        ? "完全访问"
        : permissions.length
          ? `${permissions.length} 项`
          : "未指定";
      const suffix =
        typeof key.key_prefix === "string" && /^ak_[\w-]{9}$/.test(key.key_prefix)
          ? `…${key.key_prefix.slice(-4)}`
          : "已隐藏";
      const actions = apiKeyActions(key, actor);
      return {
        id,
        values: { name, status, scope, expires, used },
        facts: facts("个人 API 密钥", {
          名称: name,
          "密钥 ID": id,
          前缀末四位: suffix,
          状态: status,
          权限范围: permissions.join("、") || "未指定",
          创建时间: timestamp(key.created_at),
          到期时间: expires,
          最近使用: used,
          吊销时间: revokedAt,
        }),
        ...(actions.length ? { actions } : {}),
      };
    });
    return collection(
      [
        ["name", "名称"],
        ["status", "状态"],
        ["scope", "范围"],
        ["expires", "到期时间"],
        ["used", "最近使用"],
      ],
      rows,
      {
        summary: "仅部分接口强制检查权限范围，其他接口仍按账号角色授权。只读范围不等于只读账号。",
        counts: `有效 ${rows.length - revoked - expired} · 已过期 ${expired} · 已吊销 ${revoked}`,
        empty: "尚未创建 API 密钥",
      },
    );
  });
}
