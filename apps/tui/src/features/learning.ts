import type { ProjectOut } from "@yoao/api-types";
import { activeLearning } from "./active-learning.ts";
import { aiPage, learningPage } from "./ai-access.ts";
import { check, safe, type Route } from "./desk.ts";
import { sections } from "./governance-access.ts";
import { evaluations } from "./evaluations.ts";
import { comparison, experiments } from "./experiments.ts";
import { trainingData } from "./frozen-data.ts";
import { market } from "./market.ts";
import { pipelines } from "./pipelines.ts";
import { batchQueue, predictionJobs, predictionProjects } from "./prediction-history.ts";
import { automation, recipes, studies, trainingOptions } from "./recipes.ts";
import { releases, trainedModels } from "./trained.ts";
import { trainingProjects, trainingQueue, warehouses } from "./training-hub.ts";

export function modelsAndLearning(): Route {
  return aiPage("模型与学习", async () =>
    sections("按项目权限只读查看 · 不提交、重试或取消作业", [
      ["预标注", "项目预标注", "模型、执行范围和管线", predictionProjects()],
      ["预标注", "管线库", "阶段、依赖和配置问题", pipelines()],
      ["预标注", "就绪批次", "预测数、失败数和批次记录", batchQueue()],
      ["预标注", "预标注作业", "批量预测、重试和预测导入", { kind: "predictionJobs" }],
      ["预标注", "预测失败项", "错误、关联任务和处理状态", { kind: "failures" }],
      ["预标注", "视频跟踪作业", "模型、帧范围与审核状态", { kind: "videoJobs" }],
      ["推理", "模型市场", "模型、实例和资源池", market()],
      ["训练", "在线学习项目", "实验、数据、评估与模型发布", trainingProjects()],
      ["训练", "训练队列与历史", "跨项目查看状态与框架", trainingQueue()],
      ["训练", "训练仓库与执行器", "资源槽、心跳和基础模型", warehouses()],
    ]),
  );
}

export function learning(projectId: string): Route {
  return learningPage(projectId, "项目在线学习", async (read) => {
    const project = (await read(`/projects/${projectId}`)) as ProjectOut;
    check(project?.id === projectId, "学习记录与当前项目不符");
    return sections(`${safe(project.name)} · ${safe(project.display_id)}`, [
      ["训练", "实验与尝试", "参数、指标时间点和执行日志", experiments(projectId)],
      ["训练", "训练数据", "冻结版本、样本分布和版本差异", trainingData(projectId)],
      ["训练", "实验比较", "选择实验，核对来源和指标", comparison(projectId)],
      ["训练", "参数搜索", "试验组合、排名与关联实验", studies(projectId)],
      ["评估", "逐样本评估", "报告、样本和对照", evaluations(projectId)],
      ["模型", "候选模型", "注册、部署检查与来源谱系", trainedModels(projectId)],
      ["模型", "发布历史", "发布选择和回退记录", releases(projectId)],
      ["迭代", "主动学习", "选样轮次、候选和反馈", activeLearning(projectId)],
      ["迭代", "自动化", "学习策略和触发记录", automation(projectId)],
      ["配置", "训练配方", "配方修订、兼容性和来源", recipes(projectId)],
      ["配置", "训练配置", "可用训练器、模型与参数约束", trainingOptions(projectId)],
      ["预标注", "项目预标注", "当前模型和执行范围", { kind: "preannotation", projectId }],
      ["预标注", "就绪批次", "批次与失败作业", batchQueue(projectId)],
      [
        "预标注",
        "预测导入记录",
        "项目内导入进度与回执",
        predictionJobs("prediction", projectId, "", "", true),
      ],
    ]);
  });
}
