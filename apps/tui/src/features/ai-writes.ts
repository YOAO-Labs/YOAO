import type {
  FailedPredictionItem,
  LearningPolicyOut,
  TrainingRunDetail,
  TrainingRunOut,
} from "@yoao/api-types";
import { HttpFailure, plain, type Identity } from "../runtime/session.ts";
import { canManageAI } from "./ai-access.ts";
import type { Review, Sheet } from "./commands.ts";
import { check, query, safe, uuid, type DeskAction } from "./desk.ts";
import type { DataRow, Fact } from "./model.ts";
import { projectAccess } from "./projects.ts";

const CANCELLABLE_RUN_STATUSES = new Set([
  "queued",
  "preparing",
  "training",
  "evaluating",
  "uploading",
]);
const RESUMABLE_RUN_STATUSES = new Set(["failed", "cancelled"]);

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

function checkRecord(value: unknown, message: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(message);
  return value as Record<string, unknown>;
}

export function failedPredictionActions(fp: FailedPredictionItem, actor: Identity): DeskAction[] {
  if (!canManageAI(actor)) return [];
  const failedId = uuid(fp.id);
  const projectName = safe(fp.project_name ?? fp.project_id);
  const taskLabel = safe(fp.task_display_id ?? fp.task_id);
  const errorLabel = safe(fp.error_type);
  const actions: DeskAction[] = [];

  if (!fp.dismissed_at) {
    actions.push(
      {
        label: "重试此失败预测",
        hint: `${taskLabel} · 异步重新入队（202）`,
        select: (): Extract<Review, { kind: "mutation" }> => ({
          kind: "mutation",
          actionLabel: "确认重试",
          busyLabel: "正在提交失败预标注重试",
          uncertainMessage: "重试提交结果待核对，未自动重发。请按 r 刷新失败列表或到作业中心核实",
          sheet: writeSheet("确认重试失败预测", `${taskLabel} · ${errorLabel} · 本地参数摘要`, [
            { group: "本地参数摘要", label: "预览说明", value: "本地参数摘要（服务端无预览接口）" },
            { group: "本地参数摘要", label: "操作", value: "重试失败预测（异步 202）" },
            { group: "本地参数摘要", label: "执行身份", value: plain(actor.name) },
            { group: "目标记录", label: "项目", value: projectName },
            { group: "目标记录", label: "任务", value: taskLabel },
            { group: "目标记录", label: "错误类型", value: errorLabel },
            { group: "目标记录", label: "失败记录 ID", value: failedId },
            { group: "风险与撤销", label: "可否撤销", value: "异步入队执行，将占用模型推理资源" },
          ]),
          execute: async (send) => {
            const resp = checkRecord(
              await send(
                `/admin/failed-predictions/${encodeURIComponent(failedId)}/retry`,
                undefined,
                202,
              ),
              "服务器返回的重试回执格式不正确，请按 r 刷新核对",
            );
            check(
              resp.failed_id === failedId && typeof resp.status === "string",
              "重试回执与目标记录不符",
            );
            return {
              receipt: writeSheet("预标注重试已入队", `${taskLabel} · 状态 ${safe(resp.status)}`, [
                { group: "写入回执", label: "操作", value: "失败预标注重试" },
                { group: "写入回执", label: "失败记录 ID", value: failedId },
                { group: "写入回执", label: "受理状态", value: safe(resp.status) },
              ]),
              readBack: async () => ({
                refresh: { kind: "desk", direction: "refresh" },
              }),
            };
          },
        }),
      },
      {
        label: "隐藏（忽略）此失败记录",
        hint: `${taskLabel} · 软隐藏，可随时恢复`,
        select: (): Extract<Review, { kind: "mutation" }> => ({
          kind: "mutation",
          actionLabel: "确认隐藏",
          busyLabel: "正在隐藏失败预测记录",
          uncertainMessage: "隐藏失败记录结果待核对，未自动重发。请按 r 刷新列表核实",
          sheet: writeSheet("确认隐藏失败预测", `${taskLabel} · 可恢复 · 本地参数摘要`, [
            { group: "本地参数摘要", label: "预览说明", value: "本地参数摘要（服务端无预览接口）" },
            { group: "本地参数摘要", label: "操作", value: "隐藏（忽略）失败预测记录" },
            { group: "本地参数摘要", label: "执行身份", value: plain(actor.name) },
            { group: "目标记录", label: "项目", value: projectName },
            { group: "目标记录", label: "任务", value: taskLabel },
            { group: "目标记录", label: "失败记录 ID", value: failedId },
            { group: "风险与撤销", label: "可否撤销", value: "可随时切换「包含已隐藏」后恢复" },
          ]),
          execute: async (send) => {
            const resp = checkRecord(
              await send(
                `/admin/failed-predictions/${encodeURIComponent(failedId)}/dismiss`,
                undefined,
                200,
              ),
              "服务器返回的隐藏回执格式不正确，请按 r 刷新核对",
            );
            check(resp.failed_id === failedId && resp.status === "dismissed", "隐藏回执与目标不符");
            return {
              receipt: writeSheet("失败记录已隐藏", `${taskLabel} · 已核验`, [
                { group: "写入回执", label: "操作", value: "隐藏失败预测记录" },
                { group: "写入回执", label: "失败记录 ID", value: failedId },
                { group: "写入回执", label: "隐藏时间", value: safe(resp.dismissed_at) },
              ]),
              readBack: async () => ({
                refresh: { kind: "desk", direction: "first" },
              }),
            };
          },
        }),
      },
    );
  } else {
    actions.push({
      label: "恢复此已隐藏失败记录",
      hint: `${taskLabel} · 重新回到待处理列表`,
      select: (): Extract<Review, { kind: "mutation" }> => ({
        kind: "mutation",
        actionLabel: "确认恢复",
        busyLabel: "正在恢复失败预测记录",
        uncertainMessage: "恢复失败记录结果待核对，未自动重发。请按 r 刷新列表核实",
        sheet: writeSheet("确认恢复失败预测", `${taskLabel} · 本地参数摘要`, [
          { group: "本地参数摘要", label: "预览说明", value: "本地参数摘要（服务端无预览接口）" },
          { group: "本地参数摘要", label: "操作", value: "恢复已隐藏的失败预测记录" },
          { group: "本地参数摘要", label: "执行身份", value: plain(actor.name) },
          { group: "目标记录", label: "项目", value: projectName },
          { group: "目标记录", label: "任务", value: taskLabel },
          { group: "目标记录", label: "失败记录 ID", value: failedId },
          { group: "风险与撤销", label: "可否撤销", value: "可随时重新隐藏" },
        ]),
        execute: async (send) => {
          const resp = checkRecord(
            await send(
              `/admin/failed-predictions/${encodeURIComponent(failedId)}/restore`,
              undefined,
              200,
            ),
            "服务器返回的恢复回执格式不正确，请按 r 刷新核对",
          );
          check(resp.failed_id === failedId && resp.status === "restored", "恢复回执与目标不符");
          return {
            receipt: writeSheet("失败记录已恢复", `${taskLabel} · 已核验`, [
              { group: "写入回执", label: "操作", value: "恢复失败预测记录" },
              { group: "写入回执", label: "失败记录 ID", value: failedId },
              { group: "写入回执", label: "状态", value: "待处理" },
            ]),
            readBack: async () => ({
              refresh: { kind: "desk", direction: "refresh" },
            }),
          };
        },
      }),
    });
  }
  return actions;
}

export function trainingRunReview(
  projectId: string,
  run: TrainingRunOut,
  actor: Identity,
  action: "cancel" | "resume",
): Extract<Review, { kind: "mutation" }> {
  const pid = uuid(projectId);
  const runId = uuid(run.id);
  const isCancel = action === "cancel";
  if (isCancel && !CANCELLABLE_RUN_STATUSES.has(run.status)) {
    throw new Error("仅排队、准备、训练、评估或保存产物中的实验支持取消");
  }
  if (!isCancel && !RESUMABLE_RUN_STATUSES.has(run.status)) {
    throw new Error("仅失败或已取消的实验支持恢复续训");
  }
  const basePath = `/projects/${encodeURIComponent(pid)}/training-runs/${encodeURIComponent(runId)}`;
  const label = isCancel ? "取消训练实验" : "恢复（续训）训练实验";
  return {
    kind: "mutation",
    actionLabel: isCancel ? "确认取消实验" : "确认恢复续训",
    busyLabel: isCancel ? "正在提交取消实验" : "正在提交恢复续训",
    uncertainMessage: `${label}结果待核对，未自动重发。请按 r 刷新实验详情核实当前状态`,
    sheet: writeSheet(`确认${label}`, `${safe(run.name)} · 本地参数摘要`, [
      { group: "本地参数摘要", label: "预览说明", value: "本地参数摘要（服务端无预览接口）" },
      { group: "本地参数摘要", label: "操作", value: label },
      { group: "本地参数摘要", label: "执行身份", value: plain(actor.name) },
      { group: "目标实验", label: "实验名称", value: safe(run.name) },
      { group: "目标实验", label: "实验 ID", value: runId },
      { group: "目标实验", label: "当前状态", value: safe(run.status) },
      {
        group: "影响范围",
        label: "影响说明",
        value: isCancel
          ? "向训练执行器发出取消信号，保留已有检查点与历史执行记录"
          : "基于原冻结配置与最新检查点创建新执行尝试并重新入队（202）",
      },
      {
        group: "风险与撤销",
        label: "可否撤销",
        value: isCancel ? "取消不可回退，若已有检查点后续可发起续训" : "入队后可通过取消中止",
      },
    ]),
    verify: async (read, currentActor) => {
      if (!canManageAI(currentActor)) {
        throw new HttpFailure(403, "当前账号没有管理训练实验的权限");
      }
      const access = await projectAccess(read, pid, currentActor);
      if (!access.isManager || !access.capabilities.includes("project.manage")) {
        throw new HttpFailure(403, "项目训练管理权限已变化，操作未提交");
      }
      const detail = (await read(basePath)) as TrainingRunDetail;
      check(detail?.run?.id === runId && detail.run.project_id === pid, "训练实验数据与请求不符");
      if (detail.run.status !== run.status) {
        throw new Error(
          `实验状态已由 ${safe(run.status)} 变为 ${safe(detail.run.status)}（状态已过期），请刷新后核对`,
        );
      }
    },
    execute: async (send) => {
      const updated = (await send(
        `${basePath}/${action}`,
        undefined,
        isCancel ? 200 : 202,
      )) as TrainingRunOut;
      check(
        updated?.id === runId && typeof updated.status === "string",
        "服务器返回的实验回执格式无效，请按 r 刷新核对",
      );
      const baseFacts: Fact[] = [
        { group: "写入回执", label: "操作", value: label },
        { group: "写入回执", label: "实验名称", value: safe(updated.name) },
        { group: "写入回执", label: "实验 ID", value: runId },
        { group: "写入回执", label: "返回状态", value: safe(updated.status) },
      ];
      return {
        receipt: writeSheet(
          isCancel ? "已提交取消实验" : "已提交恢复续训",
          `${safe(updated.name)} · 等待回读`,
          baseFacts,
        ),
        readBack: async (read) => {
          const detail = (await read(basePath)) as TrainingRunDetail;
          check(detail?.run?.id === runId, "回读实验与目标不符");
          return {
            receipt: writeSheet(
              isCancel ? "取消实验已核验" : "恢复续训已核验",
              `当前状态：${safe(detail.run.status)}`,
              [
                ...baseFacts,
                { group: "回读核验", label: "最新状态", value: safe(detail.run.status) },
                {
                  group: "回读核验",
                  label: "执行次数",
                  value: `${detail.attempts?.length ?? 0} 次`,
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

export function trainingRunActions(
  projectId: string,
  run: TrainingRunOut,
  actor: Identity,
): DeskAction[] {
  if (!canManageAI(actor)) return [];
  const actions: DeskAction[] = [];
  if (CANCELLABLE_RUN_STATUSES.has(run.status)) {
    actions.push({
      label: "取消此训练实验",
      hint: `当前状态：${safe(run.status)} · 保留已有检查点`,
      select: () => trainingRunReview(projectId, run, actor, "cancel"),
    });
  }
  if (RESUMABLE_RUN_STATUSES.has(run.status)) {
    actions.push({
      label: "恢复（续训）此实验",
      hint: `当前状态：${safe(run.status)} · 创建新执行尝试（202）`,
      select: () => trainingRunReview(projectId, run, actor, "resume"),
    });
  }
  return actions;
}

export function learningPolicyActions(
  projectId: string,
  task: "detect" | "segment",
  policy: LearningPolicyOut | null,
  actor: Identity,
): DeskAction[] {
  if (!canManageAI(actor) || !policy) return [];
  const pid = uuid(projectId);
  const taskLabel = task === "detect" ? "目标检测" : "实例分割";
  const basePath = `/projects/${encodeURIComponent(pid)}/learning-policy`;
  const actions: DeskAction[] = [];

  if (policy.enabled) {
    actions.push(
      {
        label: "立即检查自动训练触发条件",
        hint: `${taskLabel} · 修订 ${policy.revision}`,
        select: (): Extract<Review, { kind: "mutation" }> => ({
          kind: "mutation",
          actionLabel: "确认检查触发",
          busyLabel: "正在检查自动训练触发条件",
          uncertainMessage: "触发检查结果待核对，未自动重发。请按 r 刷新策略及触发记录核实",
          sheet: writeSheet(
            "确认检查自动训练触发条件",
            `${taskLabel} · 修订 ${policy.revision} · 本地参数摘要`,
            [
              {
                group: "本地参数摘要",
                label: "预览说明",
                value: "本地参数摘要（服务端无预览接口）",
              },
              {
                group: "本地参数摘要",
                label: "操作",
                value: "按当前策略立即评估并派发符合条件的训练",
              },
              { group: "本地参数摘要", label: "执行身份", value: plain(actor.name) },
              { group: "策略参数", label: "任务类型", value: taskLabel },
              { group: "策略参数", label: "当前修订", value: String(policy.revision) },
              {
                group: "风险与撤销",
                label: "可否撤销",
                value: "若满足阈值将自动触发新训练数据冻结或实验",
              },
            ],
          ),
          verify: async (read, currentActor) => {
            const access = await projectAccess(read, pid, currentActor);
            if (!access.isManager || !access.capabilities.includes("project.manage")) {
              throw new HttpFailure(403, "项目管理权限已变化，未执行检查");
            }
            const latest = (await read(
              `${basePath}${query({ task })}`,
            )) as LearningPolicyOut | null;
            if (!latest || !latest.enabled || latest.revision !== policy.revision) {
              throw new Error("自动训练策略在确认前已变化（状态已过期），请刷新后核对");
            }
          },
          execute: async (send) => {
            const updated = (await send(
              `${basePath}/check${query({ task })}`,
              undefined,
              200,
            )) as LearningPolicyOut;
            check(updated?.id === policy.id, "策略检查回执与目标策略不符");
            return {
              receipt: writeSheet("已完成策略触发检查", `${taskLabel} · 等待回读`, [
                { group: "写入回执", label: "操作", value: "检查自动训练触发条件" },
                { group: "写入回执", label: "任务类型", value: taskLabel },
                { group: "写入回执", label: "策略修订", value: String(updated.revision) },
              ]),
              readBack: async (read) => {
                const latest = (await read(
                  `${basePath}${query({ task })}`,
                )) as LearningPolicyOut | null;
                check(latest?.id === policy.id, "回读策略与目标不符");
                return {
                  receipt: writeSheet("策略检查已核验", `${taskLabel} · 已回读确认`, [
                    { group: "写入回执", label: "操作", value: "检查自动训练触发条件" },
                    {
                      group: "回读核验",
                      label: "启用状态",
                      value: latest.enabled ? "已启用" : "已关闭",
                    },
                    { group: "回读核验", label: "当前修订", value: String(latest.revision) },
                  ]),
                  refresh: { kind: "desk", direction: "refresh" },
                };
              },
            };
          },
        }),
      },
      {
        label: "停用自动训练策略",
        hint: `${taskLabel} · 校验修订 ${policy.revision} · 不取消已运行实验`,
        select: (): Extract<Review, { kind: "mutation" }> => ({
          kind: "mutation",
          actionLabel: "确认停用策略",
          busyLabel: "正在停用自动训练策略",
          uncertainMessage: "停用策略结果待核对，未自动重发。请按 r 刷新策略状态核实",
          sheet: writeSheet(
            "确认停用自动训练策略",
            `${taskLabel} · 修订 ${policy.revision} · 本地参数摘要`,
            [
              {
                group: "本地参数摘要",
                label: "预览说明",
                value: "本地参数摘要（服务端无预览接口）",
              },
              { group: "本地参数摘要", label: "操作", value: "停用项目自动训练策略" },
              { group: "本地参数摘要", label: "执行身份", value: plain(actor.name) },
              { group: "策略参数", label: "任务类型", value: taskLabel },
              { group: "并发保护", label: "预期修订号", value: String(policy.revision) },
              {
                group: "影响范围",
                label: "影响说明",
                value: "停止后续自动触发，不会取消已在运行或排队的实验",
              },
              { group: "风险与撤销", label: "可否撤销", value: "可在 Web 或后续表单重新启用" },
            ],
          ),
          verify: async (read, currentActor) => {
            const access = await projectAccess(read, pid, currentActor);
            if (!access.isManager || !access.capabilities.includes("project.manage")) {
              throw new HttpFailure(403, "项目管理权限已变化，未停用策略");
            }
            const latest = (await read(
              `${basePath}${query({ task })}`,
            )) as LearningPolicyOut | null;
            if (!latest || !latest.enabled || latest.revision !== policy.revision) {
              throw new Error("自动训练策略在确认前已变化（状态已过期），请刷新后核对");
            }
          },
          execute: async (send) => {
            const updated = (await send(
              `${basePath}/disable${query({ task, expected_revision: policy.revision })}`,
              undefined,
              200,
            )) as LearningPolicyOut;
            check(
              updated?.id === policy.id && updated.enabled === false,
              "策略停用回执与目标不符，请按 r 刷新核对",
            );
            return {
              receipt: writeSheet("自动训练策略已停用", `${taskLabel} · 等待回读`, [
                { group: "写入回执", label: "操作", value: "停用自动训练策略" },
                { group: "写入回执", label: "任务类型", value: taskLabel },
                { group: "写入回执", label: "新修订号", value: String(updated.revision) },
              ]),
              readBack: async (read) => {
                const latest = (await read(
                  `${basePath}${query({ task })}`,
                )) as LearningPolicyOut | null;
                check(latest?.id === policy.id && latest.enabled === false, "回读策略仍未停用");
                return {
                  receipt: writeSheet("自动训练策略已停用并核验", `${taskLabel} · 已关闭`, [
                    { group: "写入回执", label: "操作", value: "停用自动训练策略" },
                    { group: "回读核验", label: "启用状态", value: "已关闭" },
                    { group: "回读核验", label: "当前修订", value: String(latest.revision) },
                  ]),
                  refresh: { kind: "desk", direction: "refresh" },
                };
              },
            };
          },
        }),
      },
    );
  }
  return actions;
}
