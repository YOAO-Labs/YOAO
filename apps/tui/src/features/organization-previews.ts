import type {
  OffboardingPreview,
  OffboardingProjectPreview,
  RoleImpactPreview,
} from "@yoao/api-types";
import { HttpFailure } from "../runtime/session.ts";
import { check, collection, count, facts, query, uuid, type Route, type Row } from "./desk.ts";
import { governancePage } from "./governance-access.ts";
import {
  directoryText,
  platformRole,
  platformRoles,
  projectDuty,
  roleKeys,
  timestamp,
  type PlatformRole,
} from "./organization-roles.ts";

function checkTarget(actorId: string, userId: string) {
  if (uuid(actorId) === uuid(userId)) throw new HttpFailure(403, "不能预览自己的角色变更或交接");
}

export function roleImpact(userId: string, current: PlatformRole, requested = current): Route {
  return governancePage("角色影响预览", "teamRoot", async (read, _cursor, actor) => {
    checkTarget(actor.id, userId);
    const impact = (await read(
      `/users/${userId}/role/preview${query({ role: platformRole(requested) })}`,
    )) as RoleImpactPreview;
    check(
      impact?.user_id === userId &&
        impact.current_role === current &&
        impact.requested_role === requested,
      "角色预览与所选账号或角色不符，请刷新成员列表",
    );
    check(
      typeof impact.can_change === "boolean" &&
        Array.isArray(impact.projects) &&
        Array.isArray(impact.blockers) &&
        Array.isArray(impact.warnings),
    );
    const name = directoryText(impact.email);
    const state = impact.can_change ? "符合条件" : "不可变更";
    const rows: Row[] = [
      {
        id: "impact",
        values: {
          name,
          kind: "账号",
          state,
          tasks: count(impact.assigned_task_count),
          reviews: count(impact.review_task_count),
        },
        facts: [
          ...facts("角色影响", {
            邮箱: name,
            成员ID: userId,
            当前角色: platformRoles[current],
            预览角色: platformRoles[requested],
            变更条件: state,
            涉及项目数: impact.projects.length,
            管理范围外项目数: count(impact.other_project_count),
            已分派批次: count(impact.assigned_batch_count),
            待办任务: impact.assigned_task_count,
            审核任务: impact.review_task_count,
          }),
          ...impact.blockers.flatMap((item) =>
            facts("角色影响", { 阻塞原因: directoryText(item) }),
          ),
          ...impact.warnings.flatMap((item) => facts("角色影响", { 提醒: directoryText(item) })),
        ],
      },
    ];
    for (const project of impact.projects) {
      const projectId = uuid(project?.project_id),
        projectName = directoryText(project.project_name);
      const duty =
        project.membership_role == null ? "非成员" : projectDuty(project.membership_role);
      const tasks = count(project.assigned_task_count),
        reviews = count(project.review_task_count);
      rows.push({
        id: projectId,
        values: { name: projectName, kind: "项目", state: duty, tasks, reviews },
        facts: facts("项目职责", {
          项目: projectName,
          项目ID: projectId,
          项目身份: duty,
          标注批次: count(project.annotator_batch_count),
          审核批次: count(project.reviewer_batch_count),
          待办任务: tasks,
          审核任务: reviews,
          合计待办: tasks + reviews,
        }),
        link: { kind: "project", projectId },
      });
    }
    return collection(
      [
        ["name", "账号或项目"],
        ["kind", "范围"],
        ["state", "条件或职责"],
        ["tasks", "待办"],
        ["reviews", "审核"],
      ],
      rows,
      {
        summary: `${platformRoles[current]} → ${platformRoles[requested]} · f 切换预览角色，不会修改账号`,
        counts: `涉及 ${impact.projects.length} 个项目 · 已分派 ${impact.assigned_batch_count} 个批次 · 阻塞 ${impact.blockers.length} 项`,
        choices: roleKeys.map((role) => ({
          label: `预览：${platformRoles[role]}`,
          link: roleImpact(userId, current, role),
        })),
      },
    );
  });
}

const responsibilities = { owner: "负责人", annotator: "标注员", reviewer: "质检员" };

function handoffProject(project: OffboardingProjectPreview): Row {
  const projectId = uuid(project?.project_id),
    name = directoryText(project.project_name);
  check(Array.isArray(project.blockers) && project.roles && project.tasks);
  const locks = count(project.locked_task_count);
  const fields = facts("交接项目", { 项目: name, 项目ID: projectId, 编辑锁: locks });
  for (const blocker of project.blockers)
    fields.push(...facts("交接项目", { 阻塞原因: directoryText(blocker?.message) }));
  const present = [];
  for (const [key, label] of Object.entries(responsibilities)) {
    const duty = project.roles[key];
    check(typeof duty?.present === "boolean");
    if (key !== "owner") {
      const tasks = project.tasks[key];
      fields.push(
        ...facts(`${label}任务`, {
          待处理: count(tasks?.pending),
          进行中: count(tasks.in_progress),
          待审核: count(tasks.review),
          已驳回: count(tasks.rejected),
          锁定: count(tasks.locked),
        }),
      );
    }
    if (!duty.present) continue;
    present.push(label);
    check(Array.isArray(duty.batches) && Array.isArray(duty.receiver_options));
    fields.push(
      ...facts(label, {
        关联批次: duty.batches.length,
        合格接收人数: duty.receiver_options.length,
      }),
    );
    for (const batch of duty.batches)
      fields.push(
        ...facts(label, { 批次: directoryText(batch?.batch_name), 批次ID: uuid(batch?.batch_id) }),
      );
    for (const receiver of duty.receiver_options) {
      fields.push(
        ...facts(`${label}接收人`, {
          姓名: directoryText(receiver?.name),
          邮箱: directoryText(receiver?.email),
          平台角色: platformRoles[platformRole(receiver?.role)],
          项目职责: projectDuty(receiver.project_member_role),
        }),
      );
    }
  }
  const state = present.join("、") || "无待交接职责";
  fields.push(...facts("交接项目", { 待交接职责: state }));
  return {
    id: projectId,
    values: { kind: "项目", name, state, blockers: project.blockers.length, locks },
    facts: fields,
    link: { kind: "project", projectId },
  };
}

export function handoff(userId: string, role: PlatformRole): Route {
  return governancePage(
    "离职交接预览",
    role === "employee" ? "teamManager" : "teamRoot",
    async (read, _cursor, actor) => {
      checkTarget(actor.id, userId);
      const preview = (await read(`/users/${userId}/offboarding-preview`)) as OffboardingPreview;
      check(
        preview?.user?.id === userId && preview.user.role === role,
        "交接预览与所选成员不符，请刷新成员列表",
      );
      check(
        typeof preview.can_commit === "boolean" &&
          Array.isArray(preview.projects) &&
          Array.isArray(preview.blockers) &&
          Array.isArray(preview.api_keys),
      );
      const name = directoryText(preview.user.name),
        state = preview.can_commit ? "符合交接条件" : "不可交接";
      const rows: Row[] = [
        {
          id: "handoff",
          values: { kind: "账号", name, state, blockers: preview.blockers.length, locks: "—" },
          facts: [
            ...facts("交接预览", {
              成员: name,
              成员ID: userId,
              邮箱: directoryText(preview.user.email),
              平台角色: platformRoles[role],
              启用: preview.user.is_active,
              停用时间: timestamp(preview.user.disabled_at),
              停用原因: directoryText(preview.user.disabled_reason),
              生成时间: timestamp(preview.generated_at),
              常规交接: state,
              涉及项目数: preview.projects.length,
              "API Key 数量": preview.api_keys.length,
            }),
            ...preview.blockers.flatMap((item) =>
              facts("交接预览", { 阻塞原因: directoryText(item?.message) }),
            ),
          ],
        },
      ];
      for (const project of preview.projects) rows.push(handoffProject(project));
      for (const key of preview.api_keys) {
        const keyName = directoryText(key?.name),
          status = key.revoked_at ? "已吊销" : "未吊销";
        rows.push({
          id: `credential:${rows.length}`,
          values: { kind: "API Key", name: keyName, state: status, blockers: "—", locks: "—" },
          facts: facts("API Key", {
            名称: keyName,
            状态: status,
            最近使用: timestamp(key.last_used_at),
            吊销时间: timestamp(key.revoked_at),
          }),
        });
      }
      return collection(
        [
          ["kind", "范围"],
          ["name", "名称"],
          ["state", "状态或职责"],
          ["blockers", "阻塞项"],
          ["locks", "编辑锁"],
        ],
        rows,
        {
          summary: `${name} · ${timestamp(preview.generated_at)} · 不提交交接或停用账号`,
          counts: `涉及 ${preview.projects.length} 个项目 · API Key ${preview.api_keys.length} 个 · 阻塞 ${preview.blockers.length} 项`,
        },
      );
    },
  );
}
