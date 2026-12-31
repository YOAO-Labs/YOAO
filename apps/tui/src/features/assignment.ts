import type {
  DataManagerTaskAssignmentApplyRequest,
  DataManagerTaskAssignmentItem,
  DataManagerTaskAssignmentRequest,
  DataManagerTaskAssignmentResponse,
  ProjectMemberOut,
} from "@yoao/api-types";
import { plain } from "../runtime/session.ts";
import type { ActionMenu, Selection, Sheet, Step } from "./commands.ts";
import type { Access, DataRow, Fact } from "./model.ts";
import type { Request } from "./projects.ts";

const roles = { annotator: "标注员", reviewer: "审核员" } as const;
type Role = keyof typeof roles;
type Targets = Omit<DataManagerTaskAssignmentRequest, "task_ids">;
type Roster = Map<string, { name: string; label: string; role: Role | null }>;
const pageSize = 20;
const keep = "保持不变";
const clear = "清除任务指定，恢复批次默认";
const stale = "分派预览已失效，请重新预览后确认。";
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export function canAssign(access: Access): boolean {
  return !access.isPersonal && access.isManager && access.capabilities.includes("project.manage");
}

function displayText(value: string): string {
  return plain(value).replace(/https?:\/\/\S+/gi, "（已隐藏链接）");
}

function rosterOf(data: unknown): Roster {
  const invalid = "服务器返回的项目成员列表格式不正确。";
  if (!Array.isArray(data)) throw new Error(invalid);
  const roster: Roster = new Map();
  for (const person of data as ProjectMemberOut[]) {
    if (
      !person ||
      typeof person.user_id !== "string" ||
      !uuid.test(person.user_id) ||
      roster.has(person.user_id) ||
      typeof person.user_name !== "string" ||
      typeof person.user_email !== "string" ||
      typeof person.role !== "string" ||
      typeof person.platform_role !== "string"
    )
      throw new Error(invalid);
    const { user_id, role, platform_role } = person;
    const name = displayText(person.user_name).trim();
    const email = displayText(person.user_email).trim();
    roster.set(user_id, {
      name: name || email || user_id,
      label: name && email ? `${name} · ${email}` : name || email || user_id,
      role:
        platform_role === "employee" && (role === "annotator" || role === "reviewer") ? role : null,
    });
  }
  return roster;
}

function candidateMenu(
  roster: Roster,
  role: Role,
  choose: (id?: string | null) => ActionMenu,
  filter?: string,
): ActionMenu {
  const title = roles[role];
  const query = filter?.toLowerCase();
  const ids: string[] = [];
  for (const [id, member] of roster) {
    if (member.role !== role) continue;
    if (!query || member.label.toLowerCase().includes(query) || id.includes(query)) ids.push(id);
  }
  function page(start: number, replace: boolean): ActionMenu {
    const items: ActionMenu["items"] = [
      { label: keep, select: () => choose() },
      {
        label: clear,
        hint: `没有批次默认${title}时，将清空${title}。`,
        select: () => choose(null),
      },
      {
        label: filter ? `筛选成员 · ${filter}` : "筛选成员",
        hint: "可按姓名、邮箱或用户 ID 筛选。预览时校验账号是否可用。",
        select: () => ({
          title: `筛选${title}`,
          hint: "输入姓名、邮箱或用户 ID，留空显示全部。",
          initial: filter ?? "",
          submit: (value: string) => candidateMenu(roster, role, choose, plain(value).trim()),
        }),
      },
    ];
    if (start > 0) items.push({ label: "上一页", select: () => page(start - pageSize, true) });
    const end = Math.min(start + pageSize, ids.length);
    for (let i = start; i < end; i++) {
      const id = ids[i];
      items.push({
        label: roster.get(id)!.label,
        hint: `用户 ID · ${id}`,
        select: () => choose(id),
      });
    }
    if (end < ids.length) items.push({ label: "下一页", select: () => page(end, true) });
    const range = ids.length
      ? `${start + 1}–${end} / ${ids.length}`
      : filter
        ? "没有匹配的成员"
        : "没有可选成员";
    return { title: `选择${title} · ${range}`, items, replace: replace ? "current" : undefined };
  }
  return page(0, filter !== undefined);
}

const reasons: Record<string, string> = {
  assignment_unchanged: "分派未变化",
  task_not_found_or_outside_project: "任务不存在或不在当前项目",
  batch_admin_locked: "批次已锁定",
  batch_archived: "批次已归档",
  task_locked: "任务正在被编辑",
  task_status_not_assignable: "当前状态不可分派",
  reviewer_assignment_requires_review: "仅待审核任务可指定审核员",
};

function invalid(): never {
  throw new Error("服务器返回的分派结果与本次请求不符，请刷新任务核对。");
}

function target(roster: Roster, id: string | null | undefined, full = false): string {
  if (id === undefined) return keep;
  if (id === null) return clear;
  const label = roster.get(id)!.label;
  return full ? `${label} · ${id}` : label;
}

function assignmentRow(
  item: DataManagerTaskAssignmentItem,
  body: DataManagerTaskAssignmentRequest,
  roster: Roster,
  result: string,
): DataRow {
  const id = item.task_id;
  if (item.task_display_id != null && typeof item.task_display_id !== "string") invalid();
  const display = item.task_display_id ? displayText(item.task_display_id) : id;
  const reason = !item.reason
    ? "—"
    : Object.hasOwn(reasons, item.reason)
      ? reasons[item.reason]
      : "未知原因";
  const values: DataRow["values"] = { display_id: display, status: result, reason };
  const facts: Fact[] = [
    { label: "任务编号", value: display },
    { label: "任务 ID", value: id },
    { label: "分派结果", value: result },
    { label: "原因", value: reason },
  ];
  if (item.batch_id != null) {
    if (typeof item.batch_id !== "string" || !uuid.test(item.batch_id)) invalid();
    facts.push({ label: "批次 ID", value: item.batch_id });
  }
  function person(user: string | null, empty: string, full: boolean) {
    if (user === null) return empty;
    const member = roster.get(user);
    if (!member) return full ? user : user.slice(0, 8);
    return full ? `${member.name} · ${user}` : member.name;
  }
  for (const role of ["annotator", "reviewer"] as const) {
    const group = roles[role];
    const change = body[`${role}_id`];
    facts.push({ group, label: "分派目标", value: target(roster, change, true) });
    if (item.reason === "task_not_found_or_outside_project") continue;
    const before = item[`before_${role}_id`];
    const after = item[`after_${role}_id`];
    const effectiveBefore = item[`effective_before_${role}_id`];
    const effectiveAfter = item[`effective_after_${role}_id`];
    if (
      before === undefined ||
      after === undefined ||
      effectiveBefore === undefined ||
      effectiveAfter === undefined ||
      after !== (change === undefined ? before : change) ||
      (change === undefined
        ? effectiveAfter !== effectiveBefore
        : change !== null && change !== effectiveAfter)
    )
      invalid();
    for (const [key, label, empty, from, to] of [
      [role, "生效", "未分派", effectiveBefore, effectiveAfter],
      [`task_${role}`, "任务指定", "无指定", before, after],
    ] as const) {
      for (const value of [from, to])
        if (value !== null && (typeof value !== "string" || !uuid.test(value))) invalid();
      const current = person(from, empty, false);
      values[key] =
        !item.will_change || from === to ? current : `${current} → ${person(to, empty, false)}`;
      facts.push(
        { group, label: `${label} · 变更前`, value: person(from, empty, true) },
        {
          group,
          label: `${label} · ${item.will_change ? "变更后" : "原计划（未执行）"}`,
          value: person(to, empty, true),
        },
      );
    }
  }
  return { id, values, facts };
}

function readResult(
  data: unknown,
  body: DataManagerTaskAssignmentRequest,
  roster: Roster,
  preview?: { version: string; eligible: Set<string> },
) {
  const response = data as DataManagerTaskAssignmentResponse;
  if (
    !response ||
    !Array.isArray(response.task_ids) ||
    !Array.isArray(response.items) ||
    typeof response.preview_version !== "string" ||
    response.preview_version.length !== 64 ||
    (preview && response.preview_version !== preview.version)
  )
    invalid();
  const succeeded = response.succeeded ?? (preview ? invalid() : []);
  if (!Array.isArray(succeeded) || (!preview && succeeded.length)) invalid();
  const pending = new Set(response.task_ids);
  if (
    pending.size !== response.task_ids.length ||
    pending.size !== body.task_ids.length ||
    !body.task_ids.every((id) => pending.has(id))
  )
    invalid();
  const eligible = new Set<string>();
  let skipped = 0,
    failed = 0;
  const items = response.items.map((item) => {
    if (!item || !pending.delete(item.task_id) || typeof item.will_change !== "boolean") invalid();
    let result;
    if (item.will_change) {
      if (item.reason != null || (preview && !preview.eligible.has(item.task_id))) invalid();
      eligible.add(item.task_id);
      result = preview ? "成功" : "可分派";
    } else {
      if (typeof item.reason !== "string" || !item.reason) invalid();
      if (item.reason === "assignment_unchanged") {
        skipped++;
        result = "跳过";
      } else {
        failed++;
        result = "失败";
      }
    }
    return assignmentRow(item, body, roster, result);
  });
  if (
    pending.size ||
    eligible.size !== response.eligible_count ||
    skipped !== response.skipped_count ||
    failed !== response.failed_count
  )
    invalid();
  if (preview) {
    for (const id of succeeded) if (!eligible.delete(id)) invalid();
    if (eligible.size) invalid();
  }
  const sheet: Sheet = {
    title: preview ? "分派回执" : "分派预览",
    summary: `${preview ? "成功" : "可分派"} ${response.eligible_count} · 跳过 ${skipped} · 失败 ${failed}`,
    columns: [
      ["display_id", "任务编号"],
      ["status", "结果"],
      ["reason", "原因"],
      ["annotator", "生效标注员"],
      ["reviewer", "生效审核员"],
      ["task_annotator", "任务指定标注员"],
      ["task_reviewer", "任务指定审核员"],
    ],
    items,
  };
  return { sheet, succeeded, version: response.preview_version, eligible };
}

export async function assignmentMenu(read: Request, selection: Selection): Promise<ActionMenu> {
  const projectId = selection.project.id;
  const project = `/projects/${encodeURIComponent(projectId)}`;
  const path = `${project}/data-manager/tasks/assignment`;
  const task_ids = selection.ids.slice();
  Object.freeze(task_ids);
  let revision = 0;
  function assertCurrent(version: number) {
    if (!canAssign(selection.access)) throw new Error("当前账号没有分派任务的权限。");
    if (
      revision !== version ||
      selection.project.id !== projectId ||
      selection.access.projectId !== projectId ||
      selection.ids.length !== task_ids.length ||
      !task_ids.every((id, i) => selection.ids[i] === id)
    )
      throw new Error(stale);
  }
  assertCurrent(revision);
  const roster = rosterOf(await read(`${project}/members`));
  assertCurrent(revision);

  async function preview(read: Request, targets: Targets): Promise<Step> {
    const current = ++revision;
    assertCurrent(current);
    const body: DataManagerTaskAssignmentRequest = Object.freeze({ task_ids, ...targets });
    const response = await read(`${path}-preview`, body);
    assertCurrent(current);
    const plan = readResult(response, body, roster);
    const blocked = plan.eligible.size
      ? undefined
      : "没有可分派的任务，请返回修改目标或重新选择任务。";
    return {
      kind: "assignment",
      sheet: plan.sheet,
      blocked,
      apply: async (send) => {
        assertCurrent(current);
        if (blocked) throw new Error(blocked);
        revision++;
        const payload: DataManagerTaskAssignmentApplyRequest = {
          ...body,
          preview_version: plan.version,
        };
        const receipt = readResult(await send(`${path}-apply`, payload, 200), body, roster, plan);
        return { ...receipt.sheet, succeeded: receipt.succeeded };
      },
    };
  }

  function edit(targets: Targets): ActionMenu {
    const items: ActionMenu["items"] = [];
    for (const role of ["annotator", "reviewer"] as const) {
      const key = `${role}_id` as const;
      items.push({
        label: `${roles[role]} · ${target(roster, targets[key])}`,
        hint: role === "reviewer" ? "仅待审核任务可指定审核员。" : "选择项目标注员或恢复批次默认。",
        select: () =>
          candidateMenu(roster, role, (id) => {
            revision++;
            const changes = { ...targets };
            if (id === undefined) delete changes[key];
            else changes[key] = id;
            return edit(changes);
          }),
      });
    }
    if (targets.annotator_id !== undefined || targets.reviewer_id !== undefined) {
      items.push({ label: "预览分派", select: (reader) => preview(reader, targets) });
    }
    return { title: `分派已选 ${task_ids.length} 个任务`, items, replace: "root" };
  }
  return edit({});
}
