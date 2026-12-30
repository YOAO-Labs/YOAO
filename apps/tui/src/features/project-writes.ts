import type { BatchOut, ProjectOut } from "@yoao/api-types";
import { HttpFailure, plain, type Identity } from "../runtime/session.ts";
import type { ActionMenu, Review, Sheet } from "./commands.ts";
import { check, safe, uuid, type DeskAction } from "./desk.ts";
import type { DataRow, Fact } from "./model.ts";
import { projectAccess, type Request } from "./projects.ts";

const projectStatuses: Record<string, string> = {
  in_progress: "进行中",
  completed: "已完成",
  archived: "已归档",
};

const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/;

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

export function validateProjectName(raw: string): string {
  const name = raw.trim();
  if (!name) throw new Error("请输入项目名称（1–200 个字符）");
  if (name.length > 200) throw new Error("项目名称不能超过 200 个字符");
  if (CONTROL_CHARS.test(name)) throw new Error("项目名称不能包含控制字符");
  return name;
}

export function validateDueDate(raw: string): string | null {
  const text = raw.trim();
  if (!text) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || text.startsWith("0000"))
    throw new Error("截止日期格式须为 YYYY-MM-DD，留空可清除截止日期");
  const parsed = Date.parse(text);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== text)
    throw new Error("请输入有效的公历日期（YYYY-MM-DD）");
  return text;
}

export function validateLockReason(raw: string): string {
  const reason = raw.trim();
  if (!reason) throw new Error("请输入管理员锁定原因（1–500 个字符）");
  if (reason.length > 500) throw new Error("锁定原因不能超过 500 个字符");
  if (CONTROL_CHARS.test(reason)) throw new Error("锁定原因不能包含控制字符");
  return reason;
}

async function verifyProjectOwner(
  read: Request,
  snapshot: ProjectOut,
  actor: Identity,
): Promise<ProjectOut> {
  const access = await projectAccess(read, snapshot.id, actor);
  if (!access.isManager || !access.capabilities.includes("project.manage")) {
    throw new HttpFailure(403, "当前账号没有修改此项目配置的权限");
  }
  const latest = (await read(`/projects/${encodeURIComponent(snapshot.id)}`)) as ProjectOut;
  check(latest?.id === snapshot.id, "项目数据与请求不符，请刷新后重试");
  if (actor.role !== "super_admin" && latest.owner_id !== actor.id) {
    throw new HttpFailure(403, "仅项目负责人或超级管理员可修改项目配置");
  }
  if (snapshot.updated_at && latest.updated_at && latest.updated_at !== snapshot.updated_at) {
    throw new Error("项目配置在确认前已被其他会话修改（状态已过期），请刷新后核对");
  }
  return latest;
}

export function updateProjectReview(
  project: ProjectOut,
  actor: Identity,
  change: {
    label: string;
    before: string;
    after: string;
    payload: Record<string, unknown>;
    reversibility: string;
    checkMatch: (latest: ProjectOut) => boolean;
  },
): Extract<Review, { kind: "mutation" }> {
  const projectId = uuid(project.id);
  return {
    kind: "mutation",
    actionLabel: "确认更新项目",
    busyLabel: "正在更新项目配置",
    uncertainMessage: "项目配置更新结果待核对，未自动重发。请按 r 刷新项目信息核实，勿直接重复提交",
    sheet: writeSheet(
      `确认${change.label}`,
      `${safe(project.display_id)} · ${change.before} → ${change.after} · 本地参数摘要`,
      [
        { group: "本地参数摘要", label: "预览说明", value: "本地参数摘要（服务端无预览接口）" },
        { group: "本地参数摘要", label: "操作", value: change.label },
        { group: "本地参数摘要", label: "执行身份", value: plain(actor.name) },
        {
          group: "目标项目",
          label: "项目",
          value: `${safe(project.name)} (${safe(project.display_id)})`,
        },
        { group: "目标项目", label: "项目 ID", value: projectId },
        { group: "变更内容", label: "变更前", value: change.before },
        { group: "变更内容", label: "变更后", value: change.after },
        { group: "并发保护", label: "上次更新", value: safe(project.updated_at) },
        { group: "风险与撤销", label: "可否撤销", value: change.reversibility },
      ],
    ),
    verify: async (read, currentActor) => {
      await verifyProjectOwner(read, project, currentActor);
    },
    execute: async (send) => {
      const updated = (await send(
        `/projects/${encodeURIComponent(projectId)}`,
        change.payload,
        200,
        undefined,
        "PATCH",
      )) as ProjectOut;
      check(
        updated?.id === projectId && change.checkMatch(updated),
        "服务器返回的项目回执与本次修改不符，请按 r 刷新项目信息核对",
      );
      const baseFacts: Fact[] = [
        { group: "写入回执", label: "操作", value: change.label },
        { group: "写入回执", label: "项目", value: safe(updated.name) },
        { group: "写入回执", label: "变更结果", value: `${change.before} → ${change.after}` },
        { group: "写入回执", label: "更新时间", value: safe(updated.updated_at) },
      ];
      return {
        receipt: writeSheet("项目配置已更新", `${safe(updated.name)} · 等待回读`, baseFacts),
        readBack: async (read) => {
          const latest = (await read(`/projects/${encodeURIComponent(projectId)}`)) as ProjectOut;
          check(
            latest?.id === projectId && change.checkMatch(latest),
            "服务端回读项目配置与提交值不一致，请按 r 刷新核对",
          );
          return {
            receipt: writeSheet("项目配置已更新并核验", `${safe(latest.name)} · 已回读确认`, [
              ...baseFacts,
              { group: "回读核验", label: "核验结果", value: "已确认服务端项目配置一致" },
            ]),
            refresh: { kind: "desk", direction: "refresh" },
          };
        },
      };
    },
  };
}

export function projectActions(project: ProjectOut, actor: Identity): DeskAction[] {
  const currentStatus = projectStatuses[project.status] ?? safe(project.status);
  const actions: DeskAction[] = [
    {
      label: "修改项目名称",
      hint: `当前名称：${safe(project.name)}`,
      select: () => ({
        title: "修改项目名称",
        initial: project.name,
        hint: "输入新项目名称（1–200 个字符）",
        submit: (raw: string) => {
          const name = validateProjectName(raw);
          if (name === project.name) throw new Error("新名称与当前项目名称相同");
          return updateProjectReview(project, actor, {
            label: "修改项目名称",
            before: safe(project.name),
            after: name,
            payload: { name },
            reversibility: "可随时再次修改名称",
            checkMatch: (latest) => latest.name === name,
          });
        },
      }),
    },
    {
      label: "更改项目状态",
      hint: `当前状态：${currentStatus}`,
      select: (): ActionMenu => ({
        title: `更改项目状态 · 当前：${currentStatus}`,
        items: Object.entries(projectStatuses)
          .filter(([key]) => key !== project.status)
          .map(([key, label]) => ({
            label: `切换为「${label}」`,
            hint: key === "archived" ? "归档后项目将移出进行中列表，可重新切回" : `变更为 ${label}`,
            select: () =>
              updateProjectReview(project, actor, {
                label: "更改项目状态",
                before: currentStatus,
                after: label,
                payload: { status: key },
                reversibility: "可随时重新切换项目状态",
                checkMatch: (latest) => latest.status === key,
              }),
          })),
      }),
    },
    {
      label: "设置或清除截止日期",
      hint: `当前：${safe(project.due_date)}`,
      select: () => ({
        title: "项目截止日期",
        initial: project.due_date ?? "",
        hint: "格式 YYYY-MM-DD；留空提交可清除截止日期",
        submit: (raw: string) => {
          const due = validateDueDate(raw);
          if ((project.due_date ?? null) === due) throw new Error("截止日期未发生变化");
          return updateProjectReview(project, actor, {
            label: due ? "修改截止日期" : "清除截止日期",
            before: safe(project.due_date),
            after: due ?? "未设置",
            payload: { due_date: due },
            reversibility: "可随时修改或清除",
            checkMatch: (latest) => (latest.due_date ?? null) === due,
          });
        },
      }),
    },
  ];
  if (project.ai_enabled) {
    const before = project.ai_interactive_enabled !== false;
    const after = !before;
    actions.push({
      label: `${after ? "开启" : "关闭"}交互式 AI 辅助`,
      hint: `当前：${before ? "已开启" : "已关闭"}`,
      select: () =>
        updateProjectReview(project, actor, {
          label: `${after ? "开启" : "关闭"}交互式 AI 辅助`,
          before: before ? "已开启" : "已关闭",
          after: after ? "已开启" : "已关闭",
          payload: { ai_interactive_enabled: after },
          reversibility: "可随时切换恢复",
          checkMatch: (latest) => latest.ai_interactive_enabled === after,
        }),
    });
  }
  return actions;
}

export function batchLockReview(
  projectId: string,
  batch: BatchOut,
  actor: Identity,
  lock: boolean,
  rawReason?: string,
): Extract<Review, { kind: "mutation" }> {
  const validProjectId = uuid(projectId);
  const batchId = uuid(batch.id);
  if (batch.status === "archived") {
    throw new Error("已归档批次不支持锁定或解锁操作");
  }
  if (lock && batch.admin_locked) {
    throw new Error("该批次当前已处于管理员锁定状态");
  }
  if (!lock && !batch.admin_locked) {
    throw new Error("该批次当前未被管理员锁定");
  }
  const reason = lock ? validateLockReason(rawReason ?? "") : undefined;
  const label = lock ? "管理员锁定批次" : "解除批次管理员锁定";
  const path = `/projects/${encodeURIComponent(validProjectId)}/batches/${encodeURIComponent(batchId)}`;
  return {
    kind: "mutation",
    actionLabel: lock ? "确认锁定" : "确认解锁",
    busyLabel: lock ? "正在锁定批次" : "正在解锁批次",
    uncertainMessage: `${label}结果待核对，未自动重发。请按 r 刷新批次状态核实，勿直接重复提交`,
    sheet: writeSheet(
      `确认${label}`,
      `${safe(batch.display_id)} · ${safe(batch.name)} · 本地参数摘要`,
      [
        { group: "本地参数摘要", label: "预览说明", value: "本地参数摘要（服务端无预览接口）" },
        { group: "本地参数摘要", label: "操作", value: label },
        { group: "本地参数摘要", label: "执行身份", value: plain(actor.name) },
        {
          group: "目标批次",
          label: "批次",
          value: `${safe(batch.name)} (${safe(batch.display_id)})`,
        },
        { group: "目标批次", label: "批次 ID", value: batchId },
        {
          group: "变更内容",
          label: "锁定状态",
          value: lock ? "未锁定 → 管理员锁定" : "管理员锁定 → 解除锁定",
        },
        ...(reason ? [{ group: "变更内容", label: "锁定原因", value: reason }] : []),
        {
          group: "影响范围",
          label: "影响说明",
          value: lock
            ? "锁定后将阻止对该批次任务的分派、标注与审核提交，并通知相关成员"
            : "解锁后将恢复该批次任务的正常分派与流转，并通知相关成员",
        },
        {
          group: "风险与撤销",
          label: "可否撤销",
          value: lock ? "可随时解除管理员锁定" : "可随时重新锁定",
        },
      ],
    ),
    verify: async (read, currentActor) => {
      const access = await projectAccess(read, validProjectId, currentActor);
      if (!access.isManager || !access.capabilities.includes("project.manage")) {
        throw new HttpFailure(403, "当前账号没有管理项目批次的权限");
      }
      const latest = (await read(path)) as BatchOut;
      check(latest?.id === batchId && latest.project_id === validProjectId, "批次数据与请求不符");
      if (latest.status === "archived") {
        throw new Error("批次在确认前已被归档，无法变更锁定状态");
      }
      if (latest.admin_locked !== batch.admin_locked) {
        throw new Error("批次锁定状态已被其他会话修改（状态已过期），请刷新后核对");
      }
    },
    execute: async (send) => {
      const updated = (await send(
        `${path}/${lock ? "admin-lock" : "admin-unlock"}`,
        lock ? { reason } : undefined,
        200,
      )) as BatchOut;
      check(
        updated?.id === batchId && updated.admin_locked === lock,
        "服务器返回的批次状态与本次操作不符，请按 r 刷新核对",
      );
      const baseFacts: Fact[] = [
        { group: "写入回执", label: "操作", value: label },
        {
          group: "写入回执",
          label: "批次",
          value: `${safe(updated.name)} (${safe(updated.display_id)})`,
        },
        { group: "写入回执", label: "管理员锁定", value: updated.admin_locked ? "是" : "否" },
      ];
      return {
        receipt: writeSheet(
          lock ? "批次已锁定" : "批次已解锁",
          `${safe(updated.display_id)} · 等待回读`,
          baseFacts,
        ),
        readBack: async (read) => {
          const latest = (await read(path)) as BatchOut;
          check(
            latest?.id === batchId && latest.admin_locked === lock,
            "服务端回读批次锁定状态与提交结果不一致，请按 r 刷新核对",
          );
          return {
            receipt: writeSheet(
              lock ? "批次已锁定并核验" : "批次已解锁并核验",
              `${safe(latest.display_id)} · 已回读确认`,
              [
                ...baseFacts,
                { group: "回读核验", label: "核验结果", value: "已确认服务端批次锁定状态一致" },
              ],
            ),
            refresh: { kind: "desk", direction: "refresh" },
          };
        },
      };
    },
  };
}

export function batchActions(projectId: string, batch: BatchOut, actor: Identity): DeskAction[] {
  if (batch.status === "archived") return [];
  if (batch.admin_locked) {
    return [
      {
        label: "解除批次管理员锁定",
        hint: `${safe(batch.display_id)} · 恢复正常流转`,
        select: () => batchLockReview(projectId, batch, actor, false),
      },
    ];
  }
  return [
    {
      label: "管理员锁定此批次",
      hint: `${safe(batch.display_id)} · 暂停分派与提交`,
      select: () => ({
        title: `锁定批次 · ${safe(batch.display_id)}`,
        initial: "",
        hint: "输入锁定原因（1–500 个字符），将记入审计并通知相关成员",
        submit: (reason: string) => batchLockReview(projectId, batch, actor, true, reason),
      }),
    },
  ];
}
