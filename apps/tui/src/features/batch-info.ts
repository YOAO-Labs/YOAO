import type {
  BatchAuditLogOut,
  BatchAuditLogPage,
  BatchDistributionPreviewItem,
  BatchOut,
  UserBrief,
} from "@yoao/api-types";
import {
  check,
  collection,
  count,
  facts,
  pageInfo,
  query,
  safe,
  uuid,
  type Route,
  type Row,
} from "./desk.ts";

export const batchStates = new Map([
  ["draft", "草稿"],
  ["active", "激活"],
  ["pre_annotated", "AI 预标已就绪"],
  ["annotating", "标注中"],
  ["reviewing", "审核中"],
  ["approved", "已通过"],
  ["rejected", "已退回"],
  ["archived", "已归档"],
]);

export function member(user?: UserBrief | null, id?: string | null) {
  if (user == null) return id == null ? "未分派" : uuid(id);
  const userId = uuid(user.id);
  check((id == null || id === userId) && typeof user.name === "string");
  return safe(user.name || user.email || userId);
}

export function memberFacts(group: string, user?: UserBrief | null, id?: string | null) {
  return facts(group, {
    姓名: member(user, id),
    账号: user?.email,
    用户ID: user?.id ?? id,
    项目职责: user?.role,
  });
}

export function projectBatchRow(batch: BatchOut, projectId: string): Row {
  check(batch?.project_id === projectId, "批次与当前项目不符，请刷新后重试");
  const id = uuid(batch.id);
  check(
    typeof batch.name === "string" &&
      typeof batch.display_id === "string" &&
      typeof batch.status === "string",
  );
  check(typeof batch.admin_locked === "boolean" && Array.isArray(batch.assigned_user_ids));
  const status = batchStates.get(batch.status) ?? safe(batch.status);
  const values = {
    name: safe(batch.name),
    display_id: safe(batch.display_id),
    status,
    locked: safe(batch.admin_locked),
    total: count(batch.total_tasks),
    completed: count(batch.completed_tasks),
    review: count(batch.review_tasks),
    rejected: count(batch.rejected_tasks),
    annotator: member(batch.annotator, batch.annotator_id),
    reviewer: member(batch.reviewer, batch.reviewer_id),
    deadline: safe(batch.deadline),
  };
  return {
    id,
    values,
    link: { kind: "batch", projectId, batchId: id },
    facts: [
      ...facts("批次", {
        批次编号: batch.display_id,
        名称: batch.name,
        状态: status,
        说明: batch.description,
        优先级: batch.priority,
        截止日期: batch.deadline,
        批次ID: id,
        项目ID: projectId,
        数据集ID: batch.dataset_id,
      }),
      ...facts("整批任务", {
        总数: values.total,
        已完成: values.completed,
        待审核: values.review,
        已通过: count(batch.approved_tasks),
        已退回: values.rejected,
        "完成率（%）": batch.progress_pct,
      }),
      ...facts("管理锁", {
        已锁定: batch.admin_locked,
        锁定原因: batch.admin_lock_reason,
        锁定人: batch.admin_locked_by,
        锁定时间: batch.admin_locked_at,
      }),
      ...facts("审核", {
        审核反馈: batch.review_feedback,
        审核时间: batch.reviewed_at,
        审核人: batch.reviewed_by,
      }),
      ...memberFacts("标注员", batch.annotator, batch.annotator_id),
      ...memberFacts("审核员", batch.reviewer, batch.reviewer_id),
      ...facts("记录", {
        分派成员ID: batch.assigned_user_ids.map(uuid).join("、"),
        创建人: batch.created_by,
        创建时间: batch.created_at,
        更新时间: batch.updated_at,
      }),
    ],
  };
}

const actions: Record<string, string> = {
  "batch.created": "创建",
  "batch.status_changed": "状态变更",
  "batch.rejected": "退回",
  "batch.deleted": "删除",
  "batch.reset_to_draft": "重置为草稿",
  "batch.assignment_apply": "分派成员",
  "batch.admin_lock": "锁定",
  "batch.admin_unlock": "解除锁定",
  "batch.export": "导出",
  "batch.bulk_archive": "批量归档",
  "batch.bulk_delete": "批量删除",
  "batch.bulk_reassign": "批量改派",
  "batch.bulk_activate": "批量激活",
  "batch.bulk_approve": "批量通过",
  "batch.bulk_reject": "批量退回",
};

function auditRow(log: BatchAuditLogOut, projectId: string, batchId: string): Row {
  const id = String(count(log?.id));
  const detail = log.detail ?? {};
  check(typeof detail === "object" && !Array.isArray(detail) && typeof log.action === "string");
  const action = Object.hasOwn(actions, log.action) ? actions[log.action] : safe(log.action);
  const info = facts("操作", {
    时间: log.created_at,
    操作: action,
    操作人: log.actor_email,
    用户ID: log.actor_id,
    角色: log.actor_role,
    批次ID: batchId,
    记录ID: id,
  });
  let change = "—";
  let reason = detail.reason ?? detail.feedback;
  if (log.target_type === "project") {
    check(
      log.target_id === projectId &&
        Array.isArray(detail.batch_ids) &&
        detail.batch_ids.includes(batchId),
    );
    const { succeeded, skipped, failed } = detail;
    check(Array.isArray(succeeded) && Array.isArray(skipped) && Array.isArray(failed));
    const skip = skipped.find((item) => item?.batch_id === batchId);
    const failure = failed.find((item) => item?.batch_id === batchId);
    change = failure ? "失败" : skip ? "跳过" : succeeded.includes(batchId) ? "成功" : "—";
    reason = failure?.reason ?? skip?.reason ?? reason;
    info.push(
      ...facts("整次批量操作", {
        批次数: detail.batch_ids.length,
        成功: succeeded.length,
        跳过: skipped.length,
        失败: failed.length,
      }),
    );
  } else {
    check(log.target_type === "batch" && log.target_id === batchId);
    if (log.action === "batch.status_changed") {
      check(typeof detail.before === "string" && typeof detail.after === "string");
      change = `${batchStates.get(detail.before) ?? safe(detail.before)} → ${batchStates.get(detail.after) ?? safe(detail.after)}`;
      if (detail.reverse === true) change += "（逆向）";
    }
  }
  info.push(...facts("本批次", { 变更或结果: change, 原因: reason }));
  for (const [key, label] of Object.entries({
    name: "批次名称",
    strategy: "拆分策略",
    total_tasks: "任务总数",
    affected_tasks: "影响任务数",
    batch_status: "批次状态",
    from_status: "原状态",
    forced: "强制执行",
    annotator_id: "标注员ID",
    reviewer_id: "审核员ID",
  })) {
    if (Object.hasOwn(detail, key)) info.push({ group: "本批次", label, value: safe(detail[key]) });
  }
  if (detail.assignment != null) {
    const assignment = detail.assignment as BatchDistributionPreviewItem;
    check(assignment.batch_id === batchId);
    info.push(
      ...facts("分派", {
        原标注员: assignment.before_annotator_id,
        新标注员: assignment.after_annotator_id,
        原审核员: assignment.before_reviewer_id,
        新审核员: assignment.after_reviewer_id,
        任务数: assignment.task_count,
        跳过原因: assignment.skipped_reason,
      }),
    );
  }
  if (detail.cascade != null) {
    const cascade = detail.cascade as Record<string, unknown>;
    check(typeof cascade === "object" && !Array.isArray(cascade));
    info.push(
      ...facts("重置影响", {
        预测: cascade.predictions,
        失败预测: cascade.failed_predictions,
        预测作业: cascade.prediction_jobs,
        停用AI标注: cascade.ai_annotations_deactivated,
      }),
    );
  }
  return {
    id,
    values: {
      updated_at: safe(log.created_at),
      action,
      change,
      actor: safe(log.actor_email),
      reason: safe(reason),
    },
    facts: info,
  };
}

export function batchHistory(projectId: string, batchId: string, displayId: string): Route {
  return {
    projectId,
    title: `操作历史 · ${displayId}`,
    async load(read, cursor, actor, access) {
      check(
        access?.projectId === projectId &&
          access.capabilities.includes("project.manage") &&
          !access.isPersonal &&
          actor.edition !== "personal",
        "没有查看批次操作历史的权限",
      );
      const path = `/projects/${uuid(projectId)}/batches/${uuid(batchId)}/audit-logs`;
      const page = (await read(
        path + query({ limit: 50, cursor, include_total: cursor === null }),
      )) as BatchAuditLogPage;
      const pagination = pageInfo(page, cursor);
      return collection(
        [
          ["updated_at", "时间"],
          ["action", "操作"],
          ["change", "变更或结果"],
          ["actor", "操作人"],
          ["reason", "原因"],
        ],
        page.items.map((entry) => auditRow(entry, projectId, batchId)),
        { ...pagination, empty: "暂无操作记录", summary: "含涉及本批次的项目级批量操作" },
      );
    },
  };
}
