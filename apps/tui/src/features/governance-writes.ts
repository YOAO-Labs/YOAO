import type {
  ApiKeyOut,
  ManagedOriginalReclaimHistory,
  ManagedOriginalReclaimPreview,
  ManagedOriginalReclaimStart,
  ManagedOriginalVerificationHistory,
  ManagedOriginalVerificationStart,
  PluginDeployJobOut,
  ReferenceReconciliationOut,
} from "@yoao/api-types";
import { HttpFailure, plain, type Identity } from "../runtime/session.ts";
import type { Review, Sheet } from "./commands.ts";
import { bytes } from "./data-chain.ts";
import { check, isId, safe, uuid, type DeskAction } from "./desk.ts";
import type { DataRow, Fact } from "./model.ts";
import type { Request } from "./projects.ts";

const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/;
const TERMINAL_DEPLOY_STATUSES = new Set(["succeeded", "failed", "cancelled"]);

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

export function validateApiKeyName(raw: string): string {
  const name = raw.trim();
  if (!name) throw new Error("请输入 API 密钥名称（1–100 个字符）");
  if (name.length > 100) throw new Error("API 密钥名称不能超过 100 个字符");
  if (CONTROL_CHARS.test(name)) throw new Error("API 密钥名称不能包含控制字符");
  return name;
}

export function validateReclaimReason(raw: string): string {
  const reason = raw.trim();
  if (reason.length < 8) throw new Error("回收复核原因至少需要 8 个字符");
  if (reason.length > 1000) throw new Error("回收复核原因不能超过 1000 个字符");
  if (CONTROL_CHARS.test(reason)) throw new Error("回收复核原因不能包含控制字符");
  return reason;
}

export function renameApiKeyReview(
  key: ApiKeyOut,
  actor: Identity,
  rawName: string,
): Extract<Review, { kind: "mutation" }> {
  if (key.revoked_at !== null) throw new Error("已吊销的 API 密钥不可重命名");
  const keyId = uuid(key.id);
  const name = validateApiKeyName(rawName);
  if (name === key.name) throw new Error("新名称与当前密钥名称相同");
  return {
    kind: "mutation",
    actionLabel: "确认重命名密钥",
    busyLabel: "正在重命名 API 密钥",
    uncertainMessage: "重命名密钥结果待核对，未自动重发。请按 r 刷新密钥列表核实",
    sheet: writeSheet("确认重命名 API 密钥", `${safe(key.name)} → ${name} · 本地参数摘要`, [
      { group: "本地参数摘要", label: "预览说明", value: "本地参数摘要（服务端无预览接口）" },
      {
        group: "本地参数摘要",
        label: "操作",
        value: "重命名个人 API 密钥（不改动密钥值与权限范围）",
      },
      { group: "本地参数摘要", label: "执行身份", value: plain(actor.name) },
      { group: "目标密钥", label: "原名称", value: safe(key.name) },
      { group: "目标密钥", label: "新名称", value: name },
      { group: "目标密钥", label: "密钥 ID", value: keyId },
      { group: "风险与撤销", label: "可否撤销", value: "可随时再次重命名，不影响已有集成脚本" },
    ]),
    verify: async (read) => {
      const list = (await read("/me/api-keys")) as ApiKeyOut[];
      check(Array.isArray(list));
      const latest = list.find((k) => k.id === keyId);
      if (!latest || latest.revoked_at !== null) {
        throw new Error("该 API 密钥已不存在或已被吊销，请刷新列表核对");
      }
      if (latest.name !== key.name) {
        throw new Error("该 API 密钥名称已被其他会话修改（状态已过期），请刷新后核对");
      }
    },
    execute: async (send) => {
      const updated = (await send(
        `/me/api-keys/${encodeURIComponent(keyId)}`,
        { name },
        200,
        undefined,
        "PATCH",
      )) as ApiKeyOut;
      check(updated?.id === keyId && updated.name === name, "密钥重命名回执与提交值不符");
      const baseFacts: Fact[] = [
        { group: "写入回执", label: "操作", value: "重命名 API 密钥" },
        { group: "写入回执", label: "新名称", value: safe(updated.name) },
        { group: "写入回执", label: "密钥 ID", value: keyId },
      ];
      return {
        receipt: writeSheet("API 密钥已重命名", `${safe(updated.name)} · 等待回读`, baseFacts),
        readBack: async (read) => {
          const list = (await read("/me/api-keys")) as ApiKeyOut[];
          check(Array.isArray(list));
          const found = list.find((k) => k.id === keyId && k.name === name);
          if (!found) throw new Error("服务端回读未确认新密钥名称，请按 r 刷新核对");
          return {
            receipt: writeSheet("API 密钥已重命名并核验", `${safe(found.name)} · 已回读确认`, [
              ...baseFacts,
              { group: "回读核验", label: "核验结果", value: "已确认服务端密钥名称一致" },
            ]),
            refresh: { kind: "desk", direction: "refresh" },
          };
        },
      };
    },
  };
}

export function revokeApiKeyReview(
  key: ApiKeyOut,
  actor: Identity,
  typedName: string,
): Extract<Review, { kind: "mutation" }> {
  if (key.revoked_at !== null) throw new Error("该 API 密钥已处于吊销状态");
  const keyId = uuid(key.id);
  if (typedName.trim() !== key.name) {
    throw new Error(`输入不匹配：请准确输入密钥名称「${key.name}」以确认不可逆吊销`);
  }
  return {
    kind: "mutation",
    actionLabel: "确认吊销密钥",
    busyLabel: "正在吊销 API 密钥",
    uncertainMessage: "吊销密钥结果待核对，未自动重发。请按 r 刷新密钥列表核实状态",
    sheet: writeSheet("确认吊销 API 密钥", `${safe(key.name)} · 不可撤销 · 本地参数摘要`, [
      { group: "本地参数摘要", label: "预览说明", value: "本地参数摘要（服务端无预览接口）" },
      { group: "本地参数摘要", label: "操作", value: "永久吊销个人 API 密钥" },
      { group: "本地参数摘要", label: "执行身份", value: plain(actor.name) },
      { group: "目标密钥", label: "密钥名称", value: safe(key.name) },
      { group: "目标密钥", label: "密钥 ID", value: keyId },
      {
        group: "影响范围",
        label: "影响说明",
        value:
          "所有使用此密钥的脚本、自动化任务或终端会话将立即认证失败（若为当前终端密钥将强制注销）",
      },
      { group: "风险与撤销", label: "可否撤销", value: "不可撤销（吊销后永久失效，无法恢复）" },
    ]),
    verify: async (read) => {
      const list = (await read("/me/api-keys")) as ApiKeyOut[];
      check(Array.isArray(list));
      const latest = list.find((k) => k.id === keyId);
      if (!latest || latest.revoked_at !== null) {
        throw new Error("该 API 密钥已不存在或已被其他会话吊销，请刷新列表核对");
      }
    },
    execute: async (send) => {
      await send(`/me/api-keys/${encodeURIComponent(keyId)}`, undefined, 204, undefined, "DELETE");
      const baseFacts: Fact[] = [
        { group: "写入回执", label: "操作", value: "吊销 API 密钥" },
        { group: "写入回执", label: "密钥名称", value: safe(key.name) },
        { group: "写入回执", label: "密钥 ID", value: keyId },
      ];
      return {
        receipt: writeSheet("API 密钥已吊销", `${safe(key.name)} · 等待回读`, baseFacts),
        readBack: async (read) => {
          const list = (await read("/me/api-keys")) as ApiKeyOut[];
          check(Array.isArray(list));
          const found = list.find((k) => k.id === keyId);
          if (!found || found.revoked_at === null) {
            throw new Error("服务端回读未确认密钥已吊销，请按 r 刷新核对");
          }
          return {
            receipt: writeSheet("API 密钥已吊销并核验", `${safe(key.name)} · 已失效`, [
              ...baseFacts,
              { group: "回读核验", label: "吊销时间", value: safe(found.revoked_at) },
            ]),
            refresh: { kind: "desk", direction: "refresh" },
          };
        },
      };
    },
  };
}

export function apiKeyActions(key: ApiKeyOut, actor: Identity): DeskAction[] {
  if (key.revoked_at !== null) return [];
  return [
    {
      label: "重命名此 API 密钥",
      hint: `当前名称：${safe(key.name)} · 不影响密钥值`,
      select: () => ({
        title: "重命名 API 密钥",
        initial: key.name,
        hint: "输入新名称（1–100 个字符）",
        submit: (value: string) => renameApiKeyReview(key, actor, value),
      }),
    },
    {
      label: "吊销此 API 密钥（不可撤销）",
      hint: "永久失效 · 需输入精确密钥名称确认",
      select: () => ({
        title: `确认吊销密钥 · ${safe(key.name)}`,
        initial: "",
        hint: `输入精确密钥名称「${key.name}」以继续（不可撤销）`,
        submit: (value: string) => revokeApiKeyReview(key, actor, value),
      }),
    },
  ];
}

export async function previewReclaimStart(
  read: Request,
  retirementId: string,
  rawReason: string,
  actor: Identity,
): Promise<Extract<Review, { kind: "mutation" }>> {
  if (actor.role !== "super_admin") {
    throw new HttpFailure(403, "仅超级管理员可执行托管原件回收");
  }
  const id = uuid(retirementId);
  const reason = validateReclaimReason(rawReason);
  const basePath = `/storage/managed-original-retirements/${encodeURIComponent(id)}`;
  const preview = (await read(`${basePath}/reclaim-preview`, {
    reason,
  })) as ManagedOriginalReclaimPreview;
  check(
    preview &&
      preview.retirement_id === id &&
      preview.irreversible === true &&
      typeof preview.eligible === "boolean" &&
      Array.isArray(preview.blockers) &&
      Number.isFinite(Date.parse(preview.expires_at)),
    "服务器返回的回收预览格式不正确，请刷新后重试",
  );
  const blocked =
    !preview.eligible || !preview.impact_token || preview.blockers.length > 0
      ? `服务端回收预览未通过：${preview.blockers.length ? preview.blockers.map(safe).join("；") : "当前记录不满足回收条件"}`
      : undefined;
  return {
    kind: "mutation",
    actionLabel: "确认不可逆回收",
    busyLabel: "正在提交准确版本回收作业",
    uncertainMessage:
      "回收提交结果待核对，未自动重发。请按 r 刷新回收历史并核查作业状态，勿直接重复提交",
    blocked,
    sheet: writeSheet(
      "确认启动托管原件准确版本回收",
      `记录 ${id.slice(0, 8)} · 不可逆物理回收 · 服务端预览`,
      [
        {
          group: "服务端实时预览",
          label: "预览来源",
          value: "服务端实时回收预览（绑定 impact_token 与准确版本）",
        },
        { group: "服务端实时预览", label: "执行身份", value: plain(actor.name) },
        { group: "服务端实时预览", label: "预览有效期至", value: safe(preview.expires_at) },
        { group: "回收目标", label: "退休记录 ID", value: id },
        { group: "回收目标", label: "准确版本 ID", value: safe(preview.version_id) },
        { group: "回收目标", label: "存储位置 ID", value: safe(preview.location_id) },
        {
          group: "回收目标",
          label: "预期释放大小",
          value: preview.expected_size_bytes == null ? "未知" : bytes(preview.expected_size_bytes),
        },
        { group: "回收原因", label: "复核说明", value: reason },
        {
          group: "阻断与状态",
          label: "阻断项",
          value: preview.blockers.length ? preview.blockers.map(safe).join("；") : "无",
        },
        {
          group: "风险与撤销",
          label: "可否撤销",
          value: "不可撤销（物理删除该准确版本后无法恢复）",
        },
      ],
    ),
    verify: async (_reader, currentActor) => {
      if (currentActor.role !== "super_admin") {
        throw new HttpFailure(403, "仅超级管理员可执行托管原件回收");
      }
      if (Date.now() >= Date.parse(preview.expires_at)) {
        throw new Error("回收预览令牌已过期（状态已过期），请重新发起预览");
      }
    },
    execute: async (send) => {
      const started = (await send(
        `${basePath}/reclaims`,
        {
          reason,
          impact_token: preview.impact_token,
        },
        202,
      )) as ManagedOriginalReclaimStart;
      check(
        started?.retirement_id === id && isId(started.reclaim_id) && isId(started.async_job_id),
        "回收启动回执格式无效，请按 r 刷新回收历史核对",
      );
      const baseFacts: Fact[] = [
        { group: "写入回执", label: "操作", value: "启动准确版本回收（202）" },
        { group: "写入回执", label: "回收尝试 ID", value: started.reclaim_id },
        { group: "写入回执", label: "异步作业 ID", value: started.async_job_id },
        { group: "写入回执", label: "是否复用已有", value: started.existing ? "是" : "否" },
      ];
      return {
        receipt: writeSheet(
          "回收作业已受理",
          `作业 ${started.async_job_id.slice(0, 8)} · 等待回读`,
          baseFacts,
        ),
        readBack: async (reader) => {
          const hist = (await reader(
            `${basePath}/reclaims?limit=20`,
          )) as ManagedOriginalReclaimHistory;
          check(hist?.retirement_id === id && Array.isArray(hist.items));
          const found = hist.items.find((item) => item.id === started.reclaim_id);
          return {
            receipt: writeSheet(
              "回收作业已受理并核验",
              `作业 ${started.async_job_id.slice(0, 8)}`,
              [
                ...baseFacts,
                {
                  group: "回读核验",
                  label: "最新状态",
                  value: found
                    ? `${safe(found.status)} · ${safe(found.phase)}`
                    : "已入队，请刷新跟踪",
                },
              ],
            ),
            refresh: { kind: "desk", direction: "first" },
          };
        },
      };
    },
  };
}

export function startVerificationReview(
  retirementId: string,
  actor: Identity,
): Extract<Review, { kind: "mutation" }> {
  if (actor.role !== "super_admin") {
    throw new HttpFailure(403, "仅超级管理员可发起内容核验");
  }
  const id = uuid(retirementId);
  const basePath = `/storage/managed-original-retirements/${encodeURIComponent(id)}`;
  return {
    kind: "mutation",
    actionLabel: "确认启动核验",
    busyLabel: "正在提交内容核验作业",
    uncertainMessage: "内容核验提交结果待核对，未自动重发。请按 r 刷新核验历史核实",
    sheet: writeSheet("确认启动内容核验", `记录 ${id.slice(0, 8)} · 只读核验 · 本地参数摘要`, [
      { group: "本地参数摘要", label: "预览说明", value: "本地参数摘要（服务端无预览接口）" },
      { group: "本地参数摘要", label: "操作", value: "启动托管原件内容核验（异步 202）" },
      { group: "本地参数摘要", label: "执行身份", value: plain(actor.name) },
      { group: "核验目标", label: "退休记录 ID", value: id },
      { group: "风险与撤销", label: "可否撤销", value: "只读哈希与上下文核验，不删除原件" },
    ]),
    execute: async (send) => {
      const started = (await send(
        `${basePath}/verifications`,
        undefined,
        202,
      )) as ManagedOriginalVerificationStart;
      check(
        started?.retirement_id === id &&
          isId(started.verification_id) &&
          isId(started.async_job_id),
        "内容核验回执格式无效，请按 r 刷新核对",
      );
      const baseFacts: Fact[] = [
        { group: "写入回执", label: "操作", value: "启动内容核验（202）" },
        { group: "写入回执", label: "核验记录 ID", value: started.verification_id },
        { group: "写入回执", label: "异步作业 ID", value: started.async_job_id },
        { group: "写入回执", label: "是否复用已有", value: started.existing ? "是" : "否" },
      ];
      return {
        receipt: writeSheet(
          "内容核验已受理",
          `作业 ${started.async_job_id.slice(0, 8)} · 等待回读`,
          baseFacts,
        ),
        readBack: async (reader) => {
          const hist = (await reader(
            `${basePath}/verifications?limit=20`,
          )) as ManagedOriginalVerificationHistory;
          check(hist?.retirement_id === id && Array.isArray(hist.items));
          const found = hist.items.find((item) => item.id === started.verification_id);
          return {
            receipt: writeSheet(
              "内容核验已受理并核验",
              `状态：${safe(found?.status ?? "queued")}`,
              [
                ...baseFacts,
                { group: "回读核验", label: "最新状态", value: safe(found?.status ?? "已入队") },
              ],
            ),
            refresh: { kind: "desk", direction: "first" },
          };
        },
      };
    },
  };
}

export function startReconciliationReview(actor: Identity): Extract<Review, { kind: "mutation" }> {
  if (actor.role !== "super_admin") {
    throw new HttpFailure(403, "仅超级管理员可发起引用对账");
  }
  const path = "/storage/managed-original-reference-reconciliation";
  return {
    kind: "mutation",
    actionLabel: "确认启动对账",
    busyLabel: "正在提交引用对账作业",
    uncertainMessage: "引用对账提交结果待核对，未自动重发。请按 r 刷新引用核对状态",
    sheet: writeSheet("确认启动托管原件引用对账", "异步只读对账 · 本地参数摘要", [
      { group: "本地参数摘要", label: "预览说明", value: "本地参数摘要（服务端无预览接口）" },
      { group: "本地参数摘要", label: "操作", value: "启动全量托管原件引用对账（异步 202）" },
      { group: "本地参数摘要", label: "执行身份", value: plain(actor.name) },
      { group: "风险与撤销", label: "可否撤销", value: "只读索引对账，不执行物理删除" },
    ]),
    execute: async (send) => {
      const resp = (await send(path, undefined, 202)) as ReferenceReconciliationOut;
      check(resp && typeof resp.status === "string", "引用对账回执格式无效");
      return {
        receipt: writeSheet("引用对账已受理", `状态：${safe(resp.status)}`, [
          { group: "写入回执", label: "操作", value: "启动引用对账（202）" },
          { group: "写入回执", label: "状态", value: safe(resp.status) },
          { group: "写入回执", label: "异步作业 ID", value: safe(resp.async_job_id) },
        ]),
        readBack: async (read) => {
          const latest = (await read(path)) as ReferenceReconciliationOut;
          check(latest && typeof latest.status === "string");
          return {
            receipt: writeSheet("引用对账已受理并核验", `当前状态：${safe(latest.status)}`, [
              { group: "回读核验", label: "最新状态", value: safe(latest.status) },
              { group: "回读核验", label: "异步作业 ID", value: safe(latest.async_job_id) },
            ]),
            refresh: { kind: "desk", direction: "refresh" },
          };
        },
      };
    },
  };
}

export function reclamationActions(
  retirementId: string,
  view: "verifications" | "reclaims",
  allowed: boolean,
  actor: Identity,
): DeskAction[] {
  if (actor.role !== "super_admin" || !allowed) return [];
  if (view === "verifications") {
    return [
      {
        label: "启动内容核验（异步 202）",
        hint: "只读核验原件上下文与哈希，不删除对象",
        select: () => startVerificationReview(retirementId, actor),
      },
    ];
  }
  return [
    {
      label: "预审并启动准确版本回收（不可撤销）",
      hint: "先取服务端实时预览与 impact_token，再确认物理回收",
      select: () => ({
        title: "托管原件回收复核原因",
        initial: "",
        hint: "输入具体复核原因（8–1000 个字符），提交后获取服务端实时回收预览",
        submit: (reason: string, read: Request) =>
          previewReclaimStart(read, retirementId, reason, actor),
      }),
    },
  ];
}

export function deployJobActions(job: PluginDeployJobOut, actor: Identity): DeskAction[] {
  if (actor.role !== "super_admin") return [];
  const jobId = uuid(job.id);
  const jobPath = `/admin/plugin-deployments/jobs/${encodeURIComponent(jobId)}`;
  const actions: DeskAction[] = [];

  if (job.status === "interrupted") {
    actions.push({
      label: "确认并解锁中断的部署任务",
      hint: "仅在核实部署节点状态后解锁队列（通过平台 API，不执行本机 shell）",
      select: (): Extract<Review, { kind: "mutation" }> => ({
        kind: "mutation",
        actionLabel: "确认解锁任务",
        busyLabel: "正在确认中断的部署任务",
        uncertainMessage: "解锁部署任务结果待核对，未自动重发。请按 r 刷新部署任务状态",
        sheet: writeSheet("确认解锁中断部署任务", `任务 ${jobId.slice(0, 8)} · 本地参数摘要`, [
          { group: "本地参数摘要", label: "预览说明", value: "本地参数摘要（服务端无预览接口）" },
          { group: "本地参数摘要", label: "操作", value: "确认（acknowledge）中断的部署任务" },
          { group: "本地参数摘要", label: "执行身份", value: plain(actor.name) },
          { group: "目标任务", label: "任务 ID", value: jobId },
          { group: "目标任务", label: "当前状态", value: safe(job.status) },
          {
            group: "影响范围",
            label: "影响说明",
            value:
              "标记该中断任务已人工核查，解除对同节点后续部署队列的阻塞；不直接操作宿主机 Docker",
          },
          {
            group: "风险与撤销",
            label: "可否撤销",
            value: "不可撤销（请先确认目标部署节点无残留冲突）",
          },
        ]),
        verify: async (read, currentActor) => {
          if (currentActor.role !== "super_admin") {
            throw new HttpFailure(403, "仅超级管理员可确认部署任务");
          }
          const latest = (await read(jobPath)) as PluginDeployJobOut;
          check(latest?.id === jobId, "部署任务与请求不符");
          if (latest.status !== "interrupted") {
            throw new Error(
              `部署任务状态已变为 ${safe(latest.status)}（状态已过期），请刷新后核对`,
            );
          }
        },
        execute: async (send) => {
          const updated = (await send(
            `${jobPath}/acknowledge`,
            undefined,
            200,
          )) as PluginDeployJobOut;
          check(updated?.id === jobId, "部署任务确认回执无效");
          return {
            receipt: writeSheet("中断部署任务已确认", `最新状态：${safe(updated.status)}`, [
              { group: "写入回执", label: "操作", value: "确认中断部署任务" },
              { group: "写入回执", label: "任务 ID", value: jobId },
              { group: "写入回执", label: "返回状态", value: safe(updated.status) },
            ]),
            readBack: async (read) => {
              const latest = (await read(jobPath)) as PluginDeployJobOut;
              check(latest?.id === jobId);
              return {
                receipt: writeSheet(
                  "中断部署任务已确认并核验",
                  `当前状态：${safe(latest.status)}`,
                  [
                    { group: "回读核验", label: "当前状态", value: safe(latest.status) },
                    { group: "回读核验", label: "任务 ID", value: jobId },
                  ],
                ),
                refresh: { kind: "desk", direction: "refresh" },
              };
            },
          };
        },
      }),
    });
  }

  if (TERMINAL_DEPLOY_STATUSES.has(job.status)) {
    actions.push({
      label: "删除此已结束的部署任务记录（不可撤销）",
      hint: "仅删除历史任务记录，不影响已部署实例",
      select: (): Extract<Review, { kind: "mutation" }> => ({
        kind: "mutation",
        actionLabel: "确认删除记录",
        busyLabel: "正在删除部署任务记录",
        uncertainMessage: "删除部署任务记录结果待核对，未自动重发。请返回列表按 r 核实",
        sheet: writeSheet(
          "确认删除部署任务记录",
          `任务 ${jobId.slice(0, 8)} · 不可撤销 · 本地参数摘要`,
          [
            { group: "本地参数摘要", label: "预览说明", value: "本地参数摘要（服务端无预览接口）" },
            { group: "本地参数摘要", label: "操作", value: "删除已结束的部署任务历史记录" },
            { group: "本地参数摘要", label: "执行身份", value: plain(actor.name) },
            { group: "目标任务", label: "任务 ID", value: jobId },
            { group: "目标任务", label: "当前状态", value: safe(job.status) },
            {
              group: "风险与撤销",
              label: "可否撤销",
              value: "不可撤销（不停止或卸载已部署插件实例）",
            },
          ],
        ),
        verify: async (read, currentActor) => {
          if (currentActor.role !== "super_admin") {
            throw new HttpFailure(403, "仅超级管理员可删除部署任务记录");
          }
          const latest = (await read(jobPath)) as PluginDeployJobOut;
          check(latest?.id === jobId, "部署任务与请求不符");
          if (!TERMINAL_DEPLOY_STATUSES.has(latest.status)) {
            throw new Error(`部署任务状态已变为 ${safe(latest.status)}，仅已结束任务可删除`);
          }
        },
        execute: async (send) => {
          await send(jobPath, undefined, 200, undefined, "DELETE");
          return {
            receipt: writeSheet("部署任务记录已删除", `任务 ${jobId.slice(0, 8)}`, [
              { group: "写入回执", label: "操作", value: "删除部署任务记录" },
              { group: "写入回执", label: "任务 ID", value: jobId },
            ]),
            readBack: async () => ({
              refresh: { kind: "deskParent" },
            }),
          };
        },
      }),
    });
  }

  return actions;
}
