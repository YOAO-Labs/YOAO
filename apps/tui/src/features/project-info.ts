import type {
  DatasetWorkbench,
  ProjectClassUsageOut,
  ProjectDatasetSummary,
  ProjectMemberOut,
  ProjectMLBackendList,
  ProjectOut,
  ProjectReadinessSummary,
  ProjectTaskDatasetPage,
  ProjectTemplateOut,
} from "@yoao/api-types";
import type { Identity } from "../runtime/session.ts";
import { audit } from "./audit.ts";
import { permits } from "./governance-access.ts";
import { datasetTypes } from "./data-chain.ts";
import { version as frozenVersion } from "./dataset-projects.ts";
import {
  check,
  collection,
  details,
  query,
  safe,
  uuid,
  type Content,
  type Link,
  type Route,
  type Row,
} from "./desk.ts";
import type { Access, Fact } from "./model.ts";
import {
  fact,
  guide,
  labelOf,
  rendering,
  section,
  sections,
  taskSettings,
  toolFields,
  videoSampling,
} from "./project-fields.ts";
import { memberActions } from "./member-writes.ts";
import { projectActions } from "./project-writes.ts";
import type { Request } from "./projects.ts";

const statuses = {
  in_progress: "进行中",
  completed: "已完成",
  pending_review: "待审核",
  archived: "已归档",
};
const roles = {
  super_admin: "超级管理员",
  project_admin: "项目管理员",
  employee: "员工",
  viewer: "观察者",
  reviewer: "审核员",
  annotator: "标注员",
};
const scopes = { private: "我的模板", organization: "组织模板", public: "公共模板", all: "全部" };
const scopeNames = { private: "私有", organization: "组织", public: "公共" };

function count(value: number) {
  check(Number.isSafeInteger(value) && value >= 0);
  return value;
}

function admin(actor: Identity) {
  return actor.role === "super_admin" || actor.role === "project_admin";
}

function manager(actor: Identity, access: Access) {
  return admin(actor) && access.isManager && access.capabilities.includes("project.manage");
}

function rosterAllowed(access: Access) {
  return !access.isPersonal && access.capabilities.includes("member.read");
}

function settings(
  projectId: string,
  title: string,
  load: (read: Request, access: Access, actor: Identity) => Promise<Content>,
): Route {
  return {
    projectId,
    title,
    async load(read, _cursor, actor, access) {
      check(
        access?.projectId === projectId &&
          manager(actor, access) &&
          access.capabilities.includes("project.read"),
        "当前账号没有查看此项目设置的权限。",
      );
      return load(read, access, actor);
    },
  };
}

async function project(read: Request, id: string) {
  const p = (await read(`/projects/${uuid(id)}`)) as ProjectOut;
  check(p?.id === id, "项目与请求不符，请刷新项目列表。");
  check(
    typeof p.name === "string" &&
      typeof p.display_id === "string" &&
      typeof p.status === "string" &&
      typeof p.type_key === "string" &&
      typeof p.ai_enabled === "boolean",
  );
  return p;
}

export function projectInfo(projectId: string): Route {
  return {
    title: "项目信息",
    projectId,
    async load(read, _cursor, actor, access) {
      check(
        access?.projectId === projectId && access.capabilities.includes("project.read"),
        "当前账号没有查看此项目的权限。",
      );
      const p = await project(read, projectId);
      const manage =
        manager(actor, access) && (actor.role === "super_admin" || p.owner_id === actor.id);
      const status = labelOf(statuses, p.status);
      const ai = !p.ai_enabled ? "未启用" : p.ml_backend_id ? "已接入模型" : "未接入模型";
      const general = [
        fact("项目名称", p.name),
        fact("项目编号", p.display_id),
        fact("项目 ID", p.id),
        fact("项目状态", status),
        fact("任务类型", p.type_label),
        fact("类型标识", p.type_key),
        fact("数据类型", labelOf(datasetTypes, p.data_type ?? "image")),
        fact("AI 模型", ai),
        fact("截止日期", p.due_date),
        fact("创建时间", p.created_at),
        fact("更新时间", p.updated_at),
      ];
      if (!access.isPersonal) {
        general.push(fact("项目负责人", p.owner_name));
        if (p.my_project_role) general.push(fact("我的职责", labelOf(roles, p.my_project_role)));
        if (manage) general.push(fact("成员数", p.member_count ?? 0));
      }
      if (manage) {
        general.push(fact("Scene 模式", p.scene_mode ?? false));
        if (p.data_type === "image" || p.type_key.startsWith("image"))
          general.push(fact("原生 Mask 编辑", p.raster_mask_native_editing_enabled ?? true));
      }
      const total = count(p.total_tasks);
      const done = count(p.completed_tasks);
      const progress = total
        ? `${done} / ${total} 已完成 · ${Math.min(100, Math.round((done * 100) / total))}%`
        : "暂无任务";
      const stats = [
        fact("任务总量", total),
        fact("已完成", done),
        fact("进行中", count(p.in_progress_tasks ?? 0)),
      ];
      if (!access.isPersonal || p.review_tasks > 0)
        stats.push(fact("待审核", count(p.review_tasks)));
      if (p.ai_enabled) stats.push(fact("AI 完成", count(p.ai_completed_tasks ?? 0)));
      const rows = [
        section("general", "基本信息", `${safe(p.name)} · ${status}`, general),
        section("progress", "进度概览", progress, stats),
        guide(p, manage),
      ];
      if (manage) {
        const batch = p.batch_summary;
        const batches = [fact("批次总量", count(batch?.total ?? 0))];
        if (!access.isPersonal)
          batches.push(
            fact("已分派", count(batch?.assigned ?? 0)),
            fact("审核中", count(batch?.in_review ?? 0)),
          );
        rows.push(
          section(
            "readiness",
            "开工准备",
            "检查就绪条件与阻塞原因",
            [fact("检查范围", "类别、指引、数据、任务、批次、成员与激活分派")],
            readiness(projectId),
          ),
          section(
            "classes",
            "类别与属性",
            "按工具查看类别、属性和标注方式",
            [fact("类别数", p.classes?.length ?? 0)],
            classes(projectId),
          ),
          section(
            "usage",
            "标注引用",
            "按类别名和属性标识汇总",
            [fact("统计范围", "全项目，跨工具合计")],
            classUsage(projectId),
          ),
        );
        if (rosterAllowed(access))
          rows.push(
            section(
              "members",
              "项目成员",
              `${count(p.member_count ?? 0)} 名成员`,
              [fact("负责人", p.owner_name)],
              members(projectId),
            ),
          );
        rows.push(
          section(
            "datasets",
            "关联数据集",
            "条目、项目任务、原件可用性与取消关联影响",
            [fact("范围", "当前项目关联的原始数据集")],
            datasets(projectId),
          ),
          section(
            "task-data",
            "任务数据集",
            "版本归属与可用能力",
            [fact("范围", "按任务类型汇总的冻结版本，不是原始数据集条目")],
            taskDatasets(projectId),
          ),
          section("batches", "批次管理", `${batch?.total ?? 0} 个批次`, batches, {
            kind: "batches",
            projectId,
          }),
          section("tasks", "任务与 AI 配置", ai, taskSettings(p)),
          section(
            "preannotation",
            "项目预标注",
            "执行范围、管线和作业",
            [fact("项目", p.name), fact("AI 模型", ai)],
            { kind: "preannotation", projectId },
          ),
          section(
            "learning",
            "项目在线学习",
            "实验、数据、评估与发布",
            [fact("项目", p.name), fact("数据类型", p.data_type)],
            { kind: "learning", projectId },
          ),
          section(
            "models",
            "模型服务",
            "主服务、启用状态与能力",
            [fact("主模型服务 ID", p.ml_backend_id)],
            models(projectId),
          ),
          rendering(p),
        );
        if (p.data_type === "video") rows.push(videoSampling(p));
        if (!access.isPersonal && permits(actor, "teamRoot"))
          rows.push(
            section(
              "audit",
              "审计追溯",
              "项目对象的业务事件",
              [fact("项目 ID", projectId)],
              audit({ target_type: "project", target_id: projectId }),
            ),
          );
      }
      return {
        ...sections(rows, `${safe(p.display_id)} · ${safe(p.name)} · ${status}`),
        ...(manage ? { actions: projectActions(p, actor) } : {}),
      };
    },
  };
}

function readiness(projectId: string): Route {
  return settings(projectId, "开工准备", async (read, access) => {
    const s = (await read(`/projects/${projectId}/readiness`)) as ProjectReadinessSummary;
    check(s?.project_id === projectId, "开工准备信息不属于当前项目，请刷新后重试。");
    check(typeof s.classes_ready === "boolean" && typeof s.guide_ready === "boolean");
    const items = count(s.dataset_item_count);
    const total = count(s.task_count);
    const linked = count(s.linked_task_count);
    const target = items || total;
    const created = items ? linked : total;
    const active = count(s.task_creation_active_jobs ?? 0);
    const failed = s.latest_task_creation_status === "failed";
    const creating = active
      ? `后台正在创建任务（${active} 个作业）`
      : failed
        ? "最近一次创建任务失败，请检查作业"
        : target
          ? `${created} / ${target} 条任务 · ${Math.min(100, Math.round((created * 100) / target))}%`
          : "有数据后开始创建任务";
    const annotators = count(s.active_annotator_count);
    const reviewers = count(s.active_reviewer_count);
    const rolesReady = annotators > 0 && reviewers > 0;
    const nonempty = count(s.nonempty_batch_count);
    const assigned = count(s.assigned_batch_count);
    const activated = count(s.activated_batch_count);
    const activatedReady = activated > 0 && assigned > 0 && rolesReady;
    const batches: Link = { kind: "batches", projectId };
    const rows: Row[] = [];
    let done = 0;
    function add(name: string, ready: boolean, reason: string, link?: Link, extra: Fact[] = []) {
      if (ready) done++;
      const state = ready ? "已就绪" : "待处理";
      rows.push({
        id: name,
        values: { name, state, reason },
        facts: [fact(name, state), fact("说明", reason), ...extra],
        link,
      });
    }
    add(
      "类别规范",
      s.classes_ready,
      s.classes_ready ? "已配置可用类别" : "尚未配置可用类别",
      classes(projectId),
    );
    add(
      "标注指引",
      s.guide_ready,
      s.guide_ready ? "已发布" : "尚未发布标注指引",
      settings(projectId, "标注指引", async (read) =>
        details(guide(await project(read, projectId), true).facts),
      ),
    );
    const dataCount = count(s.linked_dataset_count);
    add(
      "有效数据",
      target > 0,
      target
        ? `${dataCount} 个数据集 · ${items} 条数据 · ${total} 个任务`
        : "没有关联数据或可用的上传任务",
      datasets(projectId),
      [fact("已关联数据集", dataCount), fact("原数据集条目", items), fact("项目任务", total)],
    );
    add("任务创建进度", target > 0 && !active && !failed && created >= target, creating, batches, [
      fact("进度", `${created} / ${target}`),
      fact("关联任务", linked),
      fact("进行中作业", active),
      fact("失败作业", count(s.task_creation_failed_jobs ?? 0)),
      fact("最近作业状态", s.latest_task_creation_status),
    ]);
    const batchCount = count(s.batch_count);
    add(
      "批次已建立",
      nonempty > 0,
      nonempty ? `${nonempty} 个非空批次` : batchCount ? "批次还没有任务" : "尚未建立批次",
      batches,
      [fact("批次总数", batchCount), fact("非空批次", nonempty)],
    );
    add(
      "标注员与审核员",
      rolesReady,
      `${annotators ? `${annotators} 名有效标注员` : "缺少有效标注员"} · ${reviewers ? `${reviewers} 名有效审核员` : "缺少有效审核员"}`,
      rosterAllowed(access) ? members(projectId) : undefined,
    );
    add(
      "批次已激活并分派",
      activatedReady,
      activatedReady
        ? `${assigned} 个可执行批次已分派标注员和审核员`
        : "需要激活至少一个非空批次，并分派有效标注员和审核员",
      batches,
      [
        fact("已激活", activated),
        fact("可执行", count(s.executable_batch_count)),
        fact("已分派", assigned),
      ],
    );
    return collection(
      [
        ["name", "检查项"],
        ["state", "状态"],
        ["reason", "原因 / 进度"],
      ],
      rows,
      {
        summary: `${done} / ${rows.length} 项已就绪 · ${done === rows.length ? "可以开工" : "继续配置"}`,
      },
    );
  });
}

function classes(projectId: string) {
  return settings(projectId, "类别与属性", async (read) =>
    toolFields(await project(read, projectId)),
  );
}

function classUsage(projectId: string) {
  return settings(projectId, "标注引用", async (read) => {
    const usage = (await read(`/projects/${projectId}/class-usage`)) as ProjectClassUsageOut;
    const facts: Fact[] = [];
    for (const [label, counts] of [
      ["类别", usage?.classes],
      ["属性", usage?.attributes],
    ] as const) {
      check(counts && typeof counts === "object" && !Array.isArray(counts));
      for (const [key, value] of Object.entries(counts))
        facts.push(fact(safe(key), count(value), label));
    }
    return details(facts, {
      summary: "按类别名和属性标识统计引用标注数，跨工具合计",
      empty: "当前项目没有类别或属性引用。",
    });
  });
}

function members(projectId: string) {
  return settings(projectId, "项目成员", async (read, access, actor) => {
    check(rosterAllowed(access), "当前账号没有查看此项目成员的权限。");
    const people = (await read(`/projects/${projectId}/members`)) as ProjectMemberOut[];
    check(Array.isArray(people));
    const rows = people.map((m) => {
      const id = uuid(m?.id);
      check(
        typeof m.user_name === "string" &&
          typeof m.user_email === "string" &&
          typeof m.role === "string" &&
          typeof m.platform_role === "string",
      );
      const role = labelOf(roles, m.role);
      const platform = labelOf(roles, m.platform_role);
      const actions = memberActions(projectId, m, actor, access);
      return {
        id,
        values: {
          name: safe(m.user_name || m.user_email),
          role,
          platform,
          joined: safe(m.assigned_at),
        },
        facts: [
          fact("姓名", m.user_name),
          fact("邮箱", m.user_email),
          fact("项目职责", role),
          fact("平台角色", platform),
          fact("加入时间", m.assigned_at),
          fact("更新时间", m.updated_at),
          fact("用户 ID", uuid(m.user_id)),
        ],
        ...(actions.length ? { actions } : {}),
      };
    });
    return collection(
      [
        ["name", "成员"],
        ["role", "项目职责"],
        ["platform", "平台角色"],
        ["joined", "加入时间"],
      ],
      rows,
      { empty: "暂无项目成员。" },
    );
  });
}

function datasets(projectId: string) {
  return settings(projectId, "关联数据集", async (read) => {
    const data = (await read(`/projects/${projectId}/datasets`)) as ProjectDatasetSummary[];
    check(Array.isArray(data));
    const rows = data.map((d): Row => {
      const id = uuid(d?.id);
      check(typeof d.name === "string" && typeof d.data_type === "string");
      const type = labelOf(datasetTypes, d.data_type);
      const values = {
        name: safe(d.name),
        type,
        items: count(d.items_count),
        tasks: count(d.tasks_in_project),
        linked: safe(d.linked_at),
      };
      const facts = [
        fact("数据集", d.name),
        fact("编号", d.display_id),
        fact("类型", type),
        fact("原数据集条目", d.items_count),
        fact("本项目任务", d.tasks_in_project),
        fact("关联时间", d.linked_at),
        fact("数据集 ID", id),
      ];
      return {
        id,
        values,
        facts,
        link: datasetUsage(projectId, id),
        choices: [
          {
            label: "查看取消关联影响（只读）",
            hint: values.name,
            drill: true,
            link: unlinkPreview(projectId, id, values.name),
          },
        ],
      };
    });
    return collection(
      [
        ["name", "数据集"],
        ["type", "类型"],
        ["items", "条目"],
        ["tasks", "本项目任务"],
        ["linked", "关联时间"],
      ],
      rows,
      {
        empty: "当前项目尚未关联数据集。",
        summary: "Enter 查看项目任务与原件可用性 · f 查看取消关联影响（只读）",
      },
    );
  });
}

function unlinkPreview(projectId: string, datasetId: string, name: string) {
  return settings(projectId, "取消关联影响（只读）", async (read) => {
    const preview = (await read(`/datasets/${datasetId}/link/${projectId}/preview-unlink`)) as {
      will_delete_tasks: number;
      will_delete_annotations: number;
      will_delete_batches: number;
    };
    check(preview && typeof preview === "object");
    return details(
      [
        fact("数据集", name, "范围"),
        fact("项目 ID", projectId, "范围"),
        fact("数据集 ID", datasetId, "范围"),
        fact("将删除的任务", count(preview.will_delete_tasks), "本项目"),
        fact("将删除的标注", count(preview.will_delete_annotations), "本项目"),
        fact("将清理的空批次", count(preview.will_delete_batches), "本项目"),
        fact("空批次范围", "因本次取消关联而失去全部任务的非默认批次"),
        fact("保留", "数据集和原始上传文件"),
      ],
      { summary: "仅预览，未取消关联。若取消关联，删除的任务和标注无法恢复。" },
    );
  });
}

function datasetUsage(projectId: string, id: string) {
  return settings(projectId, "任务关联与原件可用性", async (read) => {
    const data = (await read(`/datasets/${id}/workbench`)) as DatasetWorkbench;
    check(
      data?.dataset_id === id && Array.isArray(data.projects),
      "数据集信息与请求不符，请刷新关联数据集。",
    );
    const p = data.projects.find((p) => p.id === projectId);
    check(p, "此数据集与当前项目的关联不可见，请刷新关联数据集。");
    const labels = {
      verified: "已核验",
      missing: "缺失",
      changed: "已变化",
      preview_only: "仅预览",
      unavailable: "不可用",
      unverified: "未核验",
    };
    const facts = [
      fact("数据集 ID", id),
      fact("项目", p.name),
      fact("任务总数", count(p.total_tasks), "本项目"),
      fact("有标注", count(p.labeled_tasks), "本项目"),
      fact("已完成", count(p.completed_tasks), "本项目"),
      fact("待审核", count(p.review_tasks), "本项目"),
    ];
    const counts = data.availability_counts;
    check(counts && typeof counts === "object" && !Array.isArray(counts));
    for (const [state, n] of Object.entries(counts))
      facts.push(fact(labelOf(labels, state), count(n), "全数据集原件"));
    if (!Object.keys(counts).length) facts.push(fact("可用性", "暂无观测记录", "全数据集原件"));
    const result = details(facts, { summary: "任务仅含当前项目；原件状态按整个数据集统计" });
    result.items[0].link = { kind: "dataset", datasetId: id };
    return result;
  });
}

function taskDatasets(projectId: string) {
  return settings(projectId, "任务数据集", async (read) => {
    const data = (await read(`/projects/${projectId}/task-datasets`)) as ProjectTaskDatasetPage;
    check(Array.isArray(data?.items));
    const labels = {
      detect: "目标检测",
      segment: "分割",
      classify: "分类",
      pose: "姿态",
      obb: "旋转框",
    };
    const states = {
      pending: "待构建",
      running: "构建中",
      ready: "已就绪",
      failed: "构建失败",
      cancelled: "已取消",
    };
    const capabilities = {
      create_version: "创建版本",
      qualified_training: "训练",
      overview_statistics: "概览统计",
      task_statistics: "任务统计",
      sample_preview: "样本预览",
      semantic_comparison: "语义比较",
    };
    const rows = data.items.map((d) => {
      const version = d?.latest_ready_version;
      check(
        d?.project_id === projectId &&
          (!version ||
            (version.project_id === projectId &&
              (version.task_dataset_id == null || version.task_dataset_id === d.id))),
        "任务数据集或版本与当前项目不符，请刷新后重试。",
      );
      const name = labelOf(labels, d.task);
      const facts = [
        fact("任务类型", name),
        fact("任务数据集 ID", d.id),
        fact("版本数", count(d.version_count)),
        fact("待归属", count(d.pending_membership_count)),
        fact("最新就绪版本", version?.name),
        fact("版本 ID", version?.id),
      ];
      check(d.status_counts && d.capabilities);
      for (const [key, n] of Object.entries(d.status_counts))
        facts.push(fact(labelOf(states, key), count(n), "版本"));
      for (const key of Object.keys(capabilities) as (keyof typeof capabilities)[]) {
        const c = d.capabilities[key];
        check(typeof c?.supported === "boolean");
        facts.push(fact(capabilities[key], c.supported ? "可用" : c.reason || "不支持", "能力"));
      }
      return {
        id: d.task,
        values: {
          name,
          versions: d.version_count,
          pending: d.pending_membership_count,
          latest: safe(version?.name),
        },
        facts,
        link: version ? frozenVersion(projectId, uuid(version.id)) : undefined,
      };
    });
    return collection(
      [
        ["name", "任务"],
        ["versions", "版本数"],
        ["pending", "待归属"],
        ["latest", "最新就绪版本"],
      ],
      rows,
      {
        summary: `待归属 ${count(data.pending_membership_count)} · 未识别版本 ${count(data.unrecognized_version_count)}`,
        empty: "暂无任务数据集。",
      },
    );
  });
}

function models(projectId: string) {
  return settings(projectId, "模型服务", async (read) => {
    const p = await project(read, projectId);
    const data = (await read(
      `/projects/${projectId}/ml-backends/available`,
    )) as ProjectMLBackendList;
    check(Array.isArray(data?.items));
    let enabledCount = 0;
    const rows = data.items.map(({ backend: b, enabled = false }) => {
      const id = uuid(b?.id);
      check(
        typeof enabled === "boolean" &&
          typeof b.name === "string" &&
          typeof b.is_interactive === "boolean" &&
          (b.project_id == null || b.project_id === projectId),
      );
      if (enabled) enabledCount++;
      const use = enabled ? (p.ml_backend_id === id ? "主服务" : "已启用") : "未启用";
      const state = labelOf({ connected: "在线", disconnected: "未连接", error: "异常" }, b.state);
      const type = b.is_interactive ? "交互式" : "批量";
      const facts = [
        fact("服务名称", b.name),
        fact("服务 ID", id),
        fact("本项目", use),
        fact("类型", type),
        fact("状态", state),
        fact("最近检查", b.last_checked_at),
      ];
      const link = enabled
        ? settings(projectId, "模型服务能力", async (read) => {
            const setup = (await read(`/projects/${projectId}/ml-backends/${id}/setup`)) as {
              supported_prompts?: string[];
              supported_trackers?: string[];
            };
            check(setup && typeof setup === "object" && !Array.isArray(setup));
            const fields = [fact("服务 ID", id)];
            for (const [label, values] of [
              ["提示", setup.supported_prompts],
              ["追踪器", setup.supported_trackers],
            ] as const) {
              check(
                values == null ||
                  (Array.isArray(values) && values.every((v) => typeof v === "string")),
              );
              fields.push(fact(label, values?.map(safe).join("、") || "未声明"));
            }
            return details(fields);
          })
        : undefined;
      return { id, values: { name: safe(b.name), use, state, type }, facts, link };
    });
    return collection(
      [
        ["name", "模型服务"],
        ["use", "项目设置"],
        ["type", "类型"],
        ["state", "状态"],
      ],
      rows,
      {
        summary: `已启用 ${enabledCount} / ${rows.length} · 打开启用的服务查看能力`,
        empty: "暂无可用的全局模型服务。",
      },
    );
  });
}

function validateTemplate(t: ProjectTemplateOut, actor: Identity) {
  check(
    typeof t.name === "string" &&
      typeof t.type_label === "string" &&
      typeof t.display_id === "string" &&
      Array.isArray(t.classes ?? []),
  );
  const scope = t.scope ?? "private";
  check(Object.hasOwn(scopeNames, scope));
  check(
    scope !== "private" || actor.role === "super_admin" || t.created_by === actor.id,
    "当前账号没有查看此私有模板的权限。",
  );
  return scope;
}

function templateFacts(t: ProjectTemplateOut): Fact[] {
  return [
    fact("模板", t.name),
    fact("编号", t.display_id),
    fact("模板 ID", t.id),
    fact("说明", t.description),
    fact("范围", scopeNames[t.scope ?? "private"]),
    fact("类型", t.type_label),
    fact("类型标识", t.type_key),
    fact("数据类型", labelOf(datasetTypes, t.data_type ?? "image")),
    fact("类别数", t.classes?.length ?? 0),
    fact("使用次数", count(t.usage_count ?? 0)),
    fact("含标注指引", Boolean(t.annotation_guide)),
    fact("创建人", t.created_by_name),
    fact("创建时间", t.created_at),
    fact("更新时间", t.updated_at),
  ];
}

function template(id: string, tools = false): Route {
  return {
    title: tools ? "模板类别与属性" : "模板详情",
    async load(read, _cursor, actor) {
      check(admin(actor), "当前账号没有查看项目模板的权限。");
      const t = (await read(`/project-templates/${uuid(id)}`)) as ProjectTemplateOut;
      check(t?.id === id, "模板与请求不符，请刷新模板列表。");
      validateTemplate(t, actor);
      if (tools) return toolFields(t);
      const rows = [
        section("basic", "基本信息", safe(t.name), templateFacts(t)),
        section(
          "classes",
          "类别与属性",
          `${t.classes?.length ?? 0} 个类别 · 按工具查看`,
          [fact("类型", t.type_label)],
          template(id, true),
        ),
        guide(t, false),
        rendering(t),
        section(
          "tasks",
          "任务与 AI 配置",
          t.ai_enabled ? "AI 已启用" : "AI 未启用",
          taskSettings(t),
        ),
      ];
      if (t.source_project_id)
        rows.push(
          section(
            "source",
            "来源项目",
            uuid(t.source_project_id),
            [fact("项目 ID", t.source_project_id)],
            { kind: "project", projectId: t.source_project_id },
          ),
        );
      return sections(rows, `${safe(t.display_id)} · ${safe(t.name)} · ${safe(t.type_label)}`);
    },
  };
}

function templateList(scope: keyof typeof scopes, search: string): Route {
  return {
    title: `项目模板 · ${scopes[scope]}`,
    search: {
      label: "搜索模板名称",
      value: search,
      apply: (text) => templateList(scope, text.trim()),
    },
    async load(read, _cursor, actor) {
      check(admin(actor), "当前账号没有查看项目模板的权限。");
      const list = (await read(
        `/project-templates${query({ scope: scope === "all" ? undefined : scope, search })}`,
      )) as ProjectTemplateOut[];
      check(Array.isArray(list));
      const rows = list.map((t) => {
        const id = uuid(t?.id);
        const key = validateTemplate(t, actor);
        check(scope === "all" || key === scope, "模板范围与请求不符，请刷新模板列表。");
        return {
          id,
          values: {
            name: safe(t.name),
            type: safe(t.type_label),
            scope: scopeNames[key],
            classes: t.classes?.length ?? 0,
            used: t.usage_count ?? 0,
          },
          facts: templateFacts(t),
          link: template(id),
        };
      });
      return collection(
        [
          ["name", "模板"],
          ["type", "类型"],
          ["scope", "范围"],
          ["classes", "类别"],
          ["used", "使用次数"],
        ],
        rows,
        {
          empty: search
            ? `未找到“${safe(search)}”，请调整搜索词或范围。`
            : "当前范围暂无模板，可按 f 切换范围。",
          choices: (Object.keys(scopes) as (keyof typeof scopes)[]).map((key) => ({
            label: scopes[key],
            link: templateList(key, search),
          })),
        },
      );
    },
  };
}

export function templates(search = ""): Route {
  return templateList("private", search.trim());
}
