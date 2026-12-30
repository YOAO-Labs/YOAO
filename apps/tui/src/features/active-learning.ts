import type { MLBackendOut, ModelDeploymentOut, TrainedModelOut } from "@yoao/api-types";
import { candidates, report } from "./active-evidence.ts";
import { history } from "./active-history.ts";
import {
  activeTask,
  base,
  checkRound,
  readPage,
  roundPage,
  taskLink,
  tasks,
  type ActiveRound,
  type Scope,
  type Task,
} from "./active-round.ts";
import { learningPage } from "./ai-access.ts";
import {
  check,
  collection,
  count,
  facts,
  safe,
  uuid,
  type Choice,
  type Route,
  type Row,
} from "./desk.ts";
import { fact, labelOf, section, sections } from "./project-fields.ts";

const statuses = {
  queued: "等待执行",
  running: "推理中",
  cancelling: "正在确认停止",
  lost: "执行失联",
  succeeded: "选样完成",
  failed: "失败",
  cancelled: "已取消",
};
const poolRule = "仅列出未分派、无标注、草稿或编辑锁的待处理图片";
const exclusionRule = "按图片内容和场景去重，排除保留的训练、验证和独立测试成员";
const modelRule = "仅支持受控 Ultralytics 图片检测与实例分割，就绪部署仍须通过本轮服务端核验";

type PoolItem = {
  task_id: string;
  display_id: string;
  file_name: string;
  dataset_item_id: string | null;
  scene_id: string | null;
};

function choices(projectId: string): Choice[] {
  return [
    { label: "全部选样轮次", link: activeLearning(projectId) },
    { label: tasks.detect, link: rounds(projectId, "detect") },
    { label: tasks.segment, link: rounds(projectId, "segment") },
    { label: "未标注候选池", link: pool(projectId) },
    { label: "候选模型与部署", link: models(projectId) },
  ];
}

function pool(projectId: string) {
  return learningPage(projectId, "未标注候选池", async (read, cursor) => {
    const { items, page } = await readPage<PoolItem>(read, `${base(projectId)}/pool`, cursor, {
      limit: 32,
    });
    const rules = facts("选样条件", {
      初筛: poolRule,
      批次限制: "无批次，或默认批次未归档、未锁定且未分派",
      冻结前核验: exclusionRule,
      数量要求: "每轮输入 2–32 张，独立候选至少为每组计划数的两倍",
      推理预算: "至少覆盖去重后的全部独立候选，按实际派发计数",
      审核预算: "至少覆盖主动建议和随机对照两组计划数",
      模型与部署: modelRule,
    });
    const rows = items.map((item): Row => {
      const id = uuid(item.task_id);
      const file = safe(item.file_name);
      return {
        id,
        values: { display_id: safe(item.display_id), file_name: file, scene: safe(item.scene_id) },
        facts: [
          ...facts("图片任务", {
            任务编号: item.display_id,
            文件名: file,
            任务ID: id,
            素材条目ID: item.dataset_item_id,
            场景ID: item.scene_id,
          }),
          ...rules,
        ],
        link: taskLink(projectId, id),
      };
    });
    return collection(
      [
        ["display_id", "任务编号"],
        ["file_name", "文件名"],
        ["scene", "场景ID"],
      ],
      rows,
      {
        ...page,
        summary: "仅初筛，尚未按内容和场景去重或排除历史成员 · i 查看条件",
        empty: "当前没有符合初筛条件的待处理图片",
        choices: choices(projectId),
      },
    );
  });
}

function eligibility(model: TrainedModelOut) {
  if (model.archived) return "已归档";
  if (model.framework !== "ultralytics") return "框架不支持";
  if (!activeTask(model.task)) return "任务不支持";
  return "待核验";
}

function models(projectId: string) {
  return learningPage(projectId, "候选模型与部署", async (read, cursor) => {
    const { items, page } = await readPage<TrainedModelOut>(
      read,
      `/projects/${projectId}/trained-models`,
      cursor,
      { archive: "exclude" },
    );
    const rows = items.map((model): Row => {
      check(
        model?.project_id === projectId && !model.archived,
        "候选模型与项目或归档范围不符，请刷新列表",
      );
      const id = uuid(model.id);
      const status = eligibility(model);
      const task = activeTask(model.task);
      return {
        id,
        values: {
          name: safe(model.name),
          status,
          task: task ? tasks[task] : safe(model.task),
          framework: safe(model.framework),
        },
        facts: facts("候选模型", {
          名称: model.name,
          选样资格: status,
          任务: task ? tasks[task] : model.task,
          框架: model.framework,
          框架版本: model.framework_version,
          模型版本ID: id,
          要求: modelRule,
        }),
        link: deployments(projectId, id),
      };
    });
    return collection(
      [
        ["name", "未归档模型"],
        ["status", "选样资格"],
        ["task", "任务"],
        ["framework", "框架"],
      ],
      rows,
      {
        ...page,
        summary: modelRule,
        empty: "当前项目没有未归档的注册模型",
        choices: choices(projectId),
      },
    );
  });
}

function deployments(projectId: string, id: string) {
  return learningPage(projectId, "选样部署", async (read) => {
    const { model, deployments } = (await read(
      `/projects/${projectId}/trained-models/${uuid(id)}`,
    )) as { model: TrainedModelOut; deployments: ModelDeploymentOut[] };
    check(
      model?.project_id === projectId && model.id === id && Array.isArray(deployments),
      "候选模型身份不符，请刷新列表",
    );
    const ready = deployments.filter((d) => {
      check(d.model_version_id === id, "部署与候选模型不符，请刷新列表");
      return d.status === "ready";
    });
    const names = new Map<string, string>();
    if (ready.length) {
      const enabled = (await read(`/projects/${projectId}/ml-backends`)) as MLBackendOut[];
      check(Array.isArray(enabled));
      for (const b of enabled) {
        check(b.project_id == null || b.project_id === projectId, "推理服务与项目不符，请刷新列表");
        names.set(uuid(b.id), safe(b.name));
      }
    }
    const status = eligibility(model);
    const rows = [
      section(
        "model",
        "模型详情",
        `${safe(model.name)} · ${status}`,
        facts("模型", {
          名称: model.name,
          模型版本ID: id,
          选样资格: status,
          就绪部署数: ready.length,
          条件: modelRule,
        }),
        { kind: "trained", projectId, id },
      ),
    ];
    for (const d of ready) {
      const backend = names.get(uuid(d.registry_id));
      rows.push(
        section(
          uuid(d.id),
          "就绪部署谱系",
          backend ?? d.registry_id,
          facts("部署", {
            部署ID: d.id,
            推理服务: backend,
            服务ID: d.registry_id,
            检查时间: d.checked_at,
            创建时间: d.created_at,
            条件: modelRule,
          }),
          { kind: "lineage", projectId, nodeKind: "deployment", id: d.id },
        ),
      );
    }
    return sections(rows, `${ready.length} 个就绪部署 · 部署就绪不代表已通过选样资格核验`);
  });
}

function roundFacts(r: ActiveRound, task: Task) {
  const s = r.spec;
  return [
    ...facts("选样轮次", {
      名称: r.name,
      状态: labelOf(statuses, r.status),
      任务: tasks[task],
      错误代码: r.error_code,
      错误说明: r.error_message,
      轮次ID: r.id,
      项目ID: r.project_id,
      创建时间: r.created_at,
      结束时间: r.completed_at,
      当前尝试ID: r.current_attempt_id,
      异步作业ID: r.async_job_id,
    }),
    ...facts("候选与预算", {
      输入图片数: count(s.pool_size),
      独立候选数: count(s.candidate_count),
      排除依据数: count(s.exclusion_reference_count),
      每组计划数: count(s.batch_size),
      已派发推理: count(r.inference_dispatches),
      推理派发上限: count(s.max_inference_dispatches),
      已接纳任务: count(r.accepted_tasks),
      人工审核任务上限: count(s.max_review_tasks),
      接纳范围: "只创建普通草稿批次，不写入标注真值",
    }),
    ...facts("冻结规格", {
      随机种子: s.seed,
      置信度阈值: s.confidence,
      "NMS IoU": s.nms_iou,
      规格摘要: r.spec_digest,
      预览摘要: s.preview_digest,
      推理环境摘要: s.profile_digest,
      "签发时间（Unix 秒）": s.issued_at,
      "到期时间（Unix 秒）": s.expires_at,
    }),
  ];
}

function rounds(projectId: string, task?: Task) {
  const label = task ? tasks[task] : "全部任务";
  return learningPage(projectId, `主动学习 · ${label}`, async (read, cursor) => {
    const { items, page } = await readPage<ActiveRound>(read, base(projectId), cursor, { task });
    const rows = items.map((r): Row => {
      const actual = checkRound(r, projectId, r.id);
      check(!task || actual === task, "轮次与任务筛选不符，请刷新列表");
      return {
        id: r.id,
        values: {
          name: safe(r.name),
          status: labelOf(statuses, r.status),
          task: tasks[actual],
          candidates: r.spec.candidate_count,
          batch: r.spec.batch_size,
          accepted: r.accepted_tasks,
          created_at: safe(r.created_at),
        },
        facts: roundFacts(r, actual),
        link: { kind: "round", projectId, id: r.id },
      };
    });
    return collection(
      [
        ["name", "选样轮次"],
        ["status", "状态"],
        ["task", "任务"],
        ["candidates", "独立候选"],
        ["batch", "每组计划"],
        ["accepted", "已接纳"],
        ["created_at", "创建时间"],
      ],
      rows,
      {
        ...page,
        summary: "f 筛选任务或查看候选池、模型与部署 · 接纳后仍须人工标注",
        choices: choices(projectId),
        empty: task ? `暂无${label}轮次，按 f 切换任务` : "暂无选样轮次，按 f 查看候选池和模型条件",
      },
    );
  });
}

export function activeLearning(projectId: string): Route {
  return rounds(projectId);
}

function omissions(scope: Scope) {
  return roundPage(scope, "排除与去重", (r) => {
    const rows = r.spec.omitted.map((item): Row => {
      const id = uuid(item.task_id);
      const reason = labelOf(
        { historical_membership: "命中历史成员", duplicate_or_scene: "内容重复或同场景" },
        item.reason,
      );
      const representative = item.representative_task_id;
      if (representative != null)
        check(
          r.spec.samples.some((s) => s.task_id === representative && s.group_task_ids.includes(id)),
          "代表任务与冻结分组不符，请刷新轮次",
        );
      return {
        id,
        values: { reason, task: id, representative: safe(representative) },
        facts: facts("排除与去重", {
          原因: reason,
          任务ID: id,
          代表任务ID: representative,
          历史排除依据数: r.spec.exclusion_reference_count,
          规则: exclusionRule,
        }),
        link: taskLink(r.project_id, id),
      };
    });
    return collection(
      [
        ["reason", "排除原因"],
        ["task", "任务ID"],
        ["representative", "代表任务ID"],
      ],
      rows,
      { summary: exclusionRule, empty: "本轮未排除或合并输入任务" },
    );
  });
}

function attemptInfo(r: ActiveRound, a: ActiveRound["attempts"][number], scope: Scope) {
  const current = a.id === r.current_attempt_id;
  const status = labelOf(statuses, a.status);
  return section(
    a.id,
    `${current ? "当前" : "历史"}尝试 #${a.ordinal}`,
    `${status} · ${a.has_report ? "查看选样报告" : "暂无报告"}`,
    facts("最近执行尝试", {
      轮次ID: r.id,
      执行尝试ID: a.id,
      尝试序号: a.ordinal,
      当前尝试: current,
      状态: status,
      有选样报告: a.has_report,
      错误代码: a.error_code,
      错误说明: a.error_message,
      开始时间: a.started_at,
      最近心跳: a.heartbeat_at,
      结束时间: a.completed_at,
    }),
    a.has_report ? report(scope, a.id) : undefined,
  );
}

export function roundAttempt(projectId: string, id: string, attemptId: string): Route {
  uuid(attemptId);
  return roundPage({ projectId, id }, "主动选样 · 执行尝试", (r) => {
    const attempt = r.attempts.find((a) => a.id === attemptId);
    check(attempt, "轮次最近记录中找不到作业对应的执行尝试，请返回作业核对 ID");
    const scope = { projectId, id, digest: r.spec_digest };
    return sections([attemptInfo(r, attempt, scope)], `${safe(r.name)} · 轮次 ${id}`);
  });
}

export function round(projectId: string, id: string): Route {
  return roundPage({ projectId, id }, "选样轮次详情", (r, task) => {
    const scope = { projectId, id, digest: r.spec_digest };
    const s = r.spec;
    const ref = s.model_ref;
    const origin = ref.provenance;
    const rows = [
      section(
        "overview",
        "轮次与预算",
        `${tasks[task]} · ${labelOf(statuses, r.status)} · 已接纳 ${r.accepted_tasks}/${s.max_review_tasks}`,
        roundFacts(r, task),
      ),
      section(
        "candidates",
        "候选证据",
        `${s.candidate_count} 个独立候选 · 每组计划 ${s.batch_size} 张`,
        facts("候选", {
          输入图片数: s.pool_size,
          独立候选数: s.candidate_count,
          每组计划数: s.batch_size,
          说明: "候选序号从 0 开始，预测不写入标注真值",
        }),
        candidates(scope),
      ),
      section(
        "omitted",
        "排除与去重",
        `排除 ${s.omitted.length} 张 · ${s.exclusion_reference_count} 份排除依据`,
        facts("冻结时排除", {
          排除与去重数: s.omitted.length,
          排除依据数: s.exclusion_reference_count,
          规则: exclusionRule,
        }),
        omissions(scope),
      ),
    ];
    for (const a of r.attempts) rows.push(attemptInfo(r, a, scope));
    if (!r.attempts.some((a) => a.id === r.current_attempt_id))
      rows.push(
        section("no-attempt", "当前尝试", "最近记录中没有当前尝试", [
          fact("当前尝试ID", r.current_attempt_id),
        ]),
      );
    rows.push(
      section(
        "decisions",
        "人工决策记录",
        "接纳、拒绝与批次任务",
        [fact("接纳范围", "仅限计划内候选，仍须分派、标注与审核")],
        history(scope, "decisions"),
      ),
      section(
        "feedback",
        "人工反馈记录",
        "分组观察与后续评估",
        [fact("统计范围", "只记录观察时的事实，不证明效率或因果收益")],
        history(scope, "feedback"),
      ),
      section("batches", "项目批次", "查看当前批次和分派情况", [fact("项目ID", projectId)], {
        kind: "batches",
        projectId,
      }),
      section(
        "model",
        "固定模型",
        `${safe(ref.framework)} · ${safe(ref.framework_version)}`,
        facts("固定模型", {
          模型版本ID: ref.model_version_id,
          训练尝试ID: origin?.attempt_id,
          "权重 SHA-256": ref.sha256,
          框架: ref.framework,
          框架版本: ref.framework_version,
          推理环境摘要: s.profile_digest,
        }),
        { kind: "trained", projectId, id: uuid(ref.model_version_id) },
      ),
      section(
        "deployment",
        "固定部署谱系",
        uuid(ref.deployment_id),
        facts("固定部署", { 部署ID: ref.deployment_id, 服务ID: uuid(ref.registry_id) }),
        { kind: "lineage", projectId, nodeKind: "deployment", id: ref.deployment_id },
      ),
    );
    if (origin?.run_id)
      rows.push(
        section(
          "run",
          "来源训练",
          uuid(origin.run_id),
          facts("训练来源", { 训练ID: origin.run_id, 执行尝试ID: origin.attempt_id }),
          { kind: "run", projectId, id: origin.run_id },
        ),
      );
    if (origin?.dataset_id)
      rows.push(
        section(
          "version",
          "来源训练数据版本",
          uuid(origin.dataset_id),
          [fact("训练版本ID", origin.dataset_id)],
          { kind: "version", projectId, id: origin.dataset_id },
        ),
      );
    if (r.async_job_id)
      rows.push(
        section("job", "选样异步作业", uuid(r.async_job_id), [fact("作业ID", r.async_job_id)], {
          kind: "job",
          id: r.async_job_id,
        }),
      );
    return sections(
      rows,
      `${safe(r.name)} · 派发 ${r.inference_dispatches}/${s.max_inference_dispatches} · 接纳不等于完成标注`,
    );
  });
}
