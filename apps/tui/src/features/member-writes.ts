import type {
  ProjectMemberOut,
  ProjectMemberRoleChangeRequest,
  ProjectMemberRolePreviewOut,
} from "@yoao/api-types";
import { HttpFailure, plain, type Identity } from "../runtime/session.ts";
import type { ActionMenu, Review, Sheet } from "./commands.ts";
import { check, safe, uuid, type DeskAction } from "./desk.ts";
import type { Access, DataRow, Fact } from "./model.ts";
import { projectAccess, type Request } from "./projects.ts";

const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/;
const ROLE_LABELS = {
  annotator: "标注员",
  reviewer: "审核员",
  viewer: "观察者",
} as const;
type TargetRole = keyof typeof ROLE_LABELS;

function writeSheet(title: string, summary: string, rows: Fact[]): Sheet {
  const items: DataRow[] = rows.map((fact, index) => ({
    id: `${fact.group ?? ""}:${fact.label}:${index}`,
    values: { group: fact.group ?? "", label: fact.label, value: fact.value },
    facts: [fact],
  }));
  return {
    title,
    summary,
    columns: [
      ["group", "分组"],
      ["label", "项目"],
      ["value", "内容"],
    ],
    items,
  };
}

export function validateRoleChangeReason(raw: string): string {
  const reason = raw.trim();
  if (!reason) throw new Error("请输入角色变更原因（1–500 个字符）");
  if (reason.length > 500) throw new Error("角色变更原因不能超过 500 个字符");
  if (CONTROL_CHARS.test(reason)) throw new Error("角色变更原因不能包含控制字符");
  return reason;
}

export function canManageMembers(access: Access): boolean {
  return !access.isPersonal && access.isManager && access.capabilities.includes("member.manage");
}

function readPreview(
  raw: unknown,
  member: ProjectMemberOut,
  targetRole: TargetRole,
): ProjectMemberRolePreviewOut {
  const p = raw as ProjectMemberRolePreviewOut;
  check(
    p &&
      typeof p === "object" &&
      p.member_id === member.id &&
      p.user_id === member.user_id &&
      p.target_role === targetRole &&
      Number.isSafeInteger(p.current_version) &&
      p.current_version >= 1 &&
      typeof p.preview_token === "string" &&
      p.preview_token.length > 0 &&
      typeof p.requires_handoff === "boolean" &&
      Array.isArray(p.blockers),
    "服务器返回的角色变更预览格式不正确，请刷新成员列表后重试",
  );
  return p;
}

export async function previewMemberRoleChange(
  read: Request,
  projectId: string,
  member: ProjectMemberOut,
  targetRole: TargetRole,
  rawReason: string,
  actor: Identity,
): Promise<Extract<Review, { kind: "mutation" }>> {
  const pid = uuid(projectId);
  const memberId = uuid(member.id);
  const reason = validateRoleChangeReason(rawReason);
  const path = `/projects/${encodeURIComponent(pid)}/members/${encodeURIComponent(memberId)}/role`;
  const preview = readPreview(
    await read(`${path}/preview`, { project_role: targetRole }),
    member,
    targetRole,
  );
  const beforeLabel = ROLE_LABELS[member.role as TargetRole] ?? safe(member.role);
  const afterLabel = ROLE_LABELS[targetRole];
  const blockerLines = (preview.blockers ?? []).map((b) => safe(b));
  const blocked = blockerLines.length
    ? `服务端预览存在阻断项，无法提交：${blockerLines.join("；")}`
    : preview.requires_handoff
      ? "此角色变更涉及在途批次/任务工作交接，请在 Web 端指定接替人后再执行。"
      : undefined;

  const facts: Fact[] = [
    {
      group: "服务端实时预览",
      label: "预览来源",
      value: `服务端实时预览（expected_version=${preview.current_version}，含 preview_token）`,
    },
    { group: "服务端实时预览", label: "执行身份", value: plain(actor.name) },
    {
      group: "目标成员",
      label: "成员",
      value: `${safe(member.user_name)} · ${safe(member.user_email)}`,
    },
    { group: "目标成员", label: "成员记录 ID", value: memberId },
    { group: "变更内容", label: "项目职责", value: `${beforeLabel} → ${afterLabel}` },
    { group: "变更内容", label: "变更原因", value: reason },
    {
      group: "交接与阻断",
      label: "是否需工作交接",
      value: preview.requires_handoff ? "是（当前终端不代选接替人，已阻断）" : "否",
    },
    {
      group: "交接与阻断",
      label: "阻断项",
      value: blockerLines.length ? blockerLines.join("；") : "无",
    },
    { group: "风险与撤销", label: "可否撤销", value: "高影响权限变更；后续可再次走预览流程调整" },
  ];

  return {
    kind: "mutation",
    actionLabel: "确认变更角色",
    busyLabel: "正在提交成员角色变更",
    uncertainMessage: "角色变更结果待核对，未自动重发。请按 r 刷新成员列表核实职责，勿直接重复提交",
    blocked,
    sheet: writeSheet(
      "确认成员角色变更",
      `${safe(member.user_name)} · ${beforeLabel} → ${afterLabel} · 服务端预览`,
      facts,
    ),
    verify: async (reader, currentActor) => {
      const access = await projectAccess(reader, pid, currentActor);
      if (!canManageMembers(access)) {
        throw new HttpFailure(403, "成员管理权限已变化，未提交角色变更");
      }
    },
    execute: async (send) => {
      const payload: ProjectMemberRoleChangeRequest = {
        project_role: targetRole,
        expected_version: preview.current_version,
        preview_token: preview.preview_token,
        reason,
      };
      const updated = (await send(path, payload, 200, undefined, "PATCH")) as ProjectMemberOut;
      check(
        updated?.id === memberId && updated.role === targetRole,
        "服务器返回的成员角色回执与本次请求不符，请按 r 刷新核对",
      );
      const baseFacts: Fact[] = [
        { group: "写入回执", label: "操作", value: "变更成员项目角色" },
        { group: "写入回执", label: "成员", value: safe(updated.user_name) },
        { group: "写入回执", label: "职责变更", value: `${beforeLabel} → ${afterLabel}` },
        { group: "写入回执", label: "新版本号", value: String(updated.version ?? "—") },
      ];
      return {
        receipt: writeSheet("成员角色已变更", `${safe(updated.user_name)} · 等待回读`, baseFacts),
        readBack: async (reader) => {
          const list = (await reader(
            `/projects/${encodeURIComponent(pid)}/members`,
          )) as ProjectMemberOut[];
          check(Array.isArray(list));
          const found = list.find((item) => item.id === memberId && item.role === targetRole);
          if (!found) {
            throw new Error("服务端回读未确认成员新职责，请按 r 刷新成员列表核对");
          }
          return {
            receipt: writeSheet(
              "成员角色已变更并核验",
              `${safe(found.user_name)} · ${afterLabel}`,
              [
                ...baseFacts,
                {
                  group: "回读核验",
                  label: "核验结果",
                  value: `已确认成员职责为「${afterLabel}」`,
                },
              ],
            ),
            refresh: { kind: "desk", direction: "refresh" },
          };
        },
      };
    },
  };
}

export function removeMemberReview(
  projectId: string,
  member: ProjectMemberOut,
  actor: Identity,
  typedConfirm: string,
): Extract<Review, { kind: "mutation" }> {
  const pid = uuid(projectId);
  const memberId = uuid(member.id);
  const input = typedConfirm.trim();
  if (!input || (input !== member.user_name && input !== member.user_email)) {
    throw new Error(
      `输入不匹配：请准确输入成员姓名「${member.user_name}」或邮箱「${member.user_email}」以确认移出`,
    );
  }
  const memberPath = `/projects/${encodeURIComponent(pid)}/members/${encodeURIComponent(memberId)}`;
  return {
    kind: "mutation",
    actionLabel: "确认移出成员",
    busyLabel: "正在移出项目成员",
    uncertainMessage: "移出成员结果待核对，未自动重发。请按 r 刷新成员列表核实",
    sheet: writeSheet("确认移出项目成员", `${safe(member.user_name)} · 不可撤销 · 本地参数摘要`, [
      { group: "本地参数摘要", label: "预览说明", value: "本地参数摘要（服务端无预览接口）" },
      { group: "本地参数摘要", label: "操作", value: "从当前项目移出成员" },
      { group: "本地参数摘要", label: "执行身份", value: plain(actor.name) },
      {
        group: "目标成员",
        label: "成员",
        value: `${safe(member.user_name)} · ${safe(member.user_email)}`,
      },
      {
        group: "目标成员",
        label: "当前职责",
        value: ROLE_LABELS[member.role as TargetRole] ?? safe(member.role),
      },
      { group: "目标成员", label: "成员记录 ID", value: memberId },
      { group: "并发保护", label: "当前版本", value: String(member.version ?? 1) },
      {
        group: "风险与撤销",
        label: "可否撤销",
        value: "不可撤销（移出后该成员失去项目访问权，需重新添加才可恢复）",
      },
    ]),
    verify: async (read, currentActor) => {
      const access = await projectAccess(read, pid, currentActor);
      if (!canManageMembers(access)) {
        throw new HttpFailure(403, "成员管理权限已变化，未移出成员");
      }
      const list = (await read(
        `/projects/${encodeURIComponent(pid)}/members`,
      )) as ProjectMemberOut[];
      check(Array.isArray(list));
      const latest = list.find((item) => item.id === memberId);
      if (!latest) throw new Error("该成员已不在项目成员列表中，请刷新核对");
      if (member.version != null && latest.version != null && latest.version !== member.version) {
        throw new Error("成员记录在确认前已被修改（状态已过期），请刷新后核对");
      }
    },
    execute: async (send) => {
      await send(memberPath, undefined, 204, undefined, "DELETE");
      const baseFacts: Fact[] = [
        { group: "写入回执", label: "操作", value: "移出项目成员" },
        { group: "写入回执", label: "已移出成员", value: safe(member.user_name) },
        { group: "写入回执", label: "成员记录 ID", value: memberId },
      ];
      return {
        receipt: writeSheet("成员已移出", `${safe(member.user_name)} · 等待回读`, baseFacts),
        readBack: async (read) => {
          const list = (await read(
            `/projects/${encodeURIComponent(pid)}/members`,
          )) as ProjectMemberOut[];
          check(Array.isArray(list));
          if (list.some((item) => item.id === memberId)) {
            throw new Error("服务端回读仍存在该成员记录，请按 r 刷新核对");
          }
          return {
            receipt: writeSheet("成员已移出并核验", `${safe(member.user_name)} · 已从项目移除`, [
              ...baseFacts,
              { group: "回读核验", label: "核验结果", value: "已确认该成员从项目成员列表移除" },
            ]),
            refresh: { kind: "desk", direction: "refresh" },
          };
        },
      };
    },
  };
}

export function memberActions(
  projectId: string,
  member: ProjectMemberOut,
  actor: Identity,
  access: Access,
): DeskAction[] {
  if (!canManageMembers(access)) return [];
  const actions: DeskAction[] = [
    {
      label: "更改成员项目角色",
      hint: `当前：${ROLE_LABELS[member.role as TargetRole] ?? safe(member.role)} · 先取服务端预览`,
      select: (): ActionMenu => ({
        title: `为 ${safe(member.user_name)} 选择新职责`,
        items: (Object.keys(ROLE_LABELS) as TargetRole[])
          .filter((role) => role !== member.role)
          .map((role) => ({
            label: `变更为「${ROLE_LABELS[role]}」`,
            hint: "将先请求服务端角色变更预览并校验阻断项",
            select: () => ({
              title: `角色变更原因 · ${safe(member.user_name)} → ${ROLE_LABELS[role]}`,
              initial: "",
              hint: "输入变更原因（1–500 个字符），提交后获取服务端实时预览",
              submit: (reason: string, read: Request) =>
                previewMemberRoleChange(read, projectId, member, role, reason, actor),
            }),
          })),
      }),
    },
    {
      label: "移出此项目成员（不可撤销）",
      hint: `${safe(member.user_name)} · 需输入姓名或邮箱确认`,
      select: () => ({
        title: `确认移出成员 · ${safe(member.user_name)}`,
        initial: "",
        hint: `输入成员姓名「${member.user_name}」或邮箱「${member.user_email}」以继续`,
        submit: (value: string) => removeMemberReview(projectId, member, actor, value),
      }),
    },
  ];
  return actions;
}
