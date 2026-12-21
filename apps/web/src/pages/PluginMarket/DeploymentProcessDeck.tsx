import {
  Cpu,
  Download,
  FileSearch,
  Hammer,
  Package,
  Rocket,
  ShieldCheck,
  Square,
  Trash2,
  UploadCloud,
  X,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { AnimatePresence, motion, useAnimate, useReducedMotion } from "motion/react";
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";

import type {
  PluginDeployAction,
  PluginDeployJobOut,
  PluginDeployPhase,
} from "@/api/adminPluginDeployments";
import { cn } from "@/lib/utils";

import styles from "./DeploymentProcessDeck.module.css";

export interface DeploymentDeckStage {
  id: PluginDeployPhase;
  label: string;
  estimateMs: number;
  accent: string;
  icon: LucideIcon;
}

export type DeploymentDeckStatus = "running" | "error" | "ready";

interface Timing {
  start?: number;
  end?: number;
}

type StageState = "done" | "active" | "failed" | "pending";

interface StageView {
  stage: DeploymentDeckStage;
  index: number;
  accent: string;
  timing: Timing;
  state: StageState;
}

interface Caption {
  clock: string;
  text: string;
  tone: "muted" | "error" | "ready";
  key: string;
}

const STAGE_ACCENTS = {
  sky: "var(--sc-status-info-alt, #38bdf8)",
  violet: "var(--sc-status-info, #a78bfa)",
  amber: "var(--sc-status-caution, #fbbf24)",
  emerald: "var(--sc-status-positive, #34d399)",
  rose: "var(--sc-status-danger, #fb7185)",
} as const;

const CARD_H = 132;
const PEEK_TOP = 30;
const PEEK_BOTTOM = 9;
const MAX_DEPTH = 3;

const deckSpring = { type: "spring", stiffness: 280, damping: 30, mass: 0.9 } as const;
const cardSpring = { type: "spring", stiffness: 240, damping: 24, mass: 1 } as const;
const settleSpring = { type: "spring", stiffness: 260, damping: 18, mass: 0.9 } as const;
const instant = { duration: 0 } as const;
const easeOut = [0.22, 1, 0.36, 1] as const;

const BADGE_DELAY = 0.32;
const SPARKS = Array.from({ length: 10 }, (_, i) => {
  const angle = (i / 10) * Math.PI * 2 - Math.PI / 2;
  const distance = i % 2 === 0 ? 13 : 10;
  return {
    id: `spark-${i}`,
    x: Math.cos(angle) * distance,
    y: Math.sin(angle) * distance,
    delay: 0.08 + (i % 3) * 0.02,
  };
});

export function buildStagesForDeployJob(job: PluginDeployJobOut | null): {
  stages: DeploymentDeckStage[];
  activeIndex: number;
  status: DeploymentDeckStatus;
  timingsByPhase: Record<string, Timing>;
  latestLog: string;
} {
  const action: PluginDeployAction = job?.action ?? "deploy_inference_container";
  const sawQualify =
    job?.phase === "qualifying" ||
    Boolean(job?.events.some((ev) => ev.phase === "qualifying")) ||
    Boolean(job?.logs?.some((line) => line.phase === "qualifying"));

  let stages: DeploymentDeckStage[];
  if (action === "deploy_inference_container") {
    stages = [
      {
        id: "validating",
        label: "节点领取与校验",
        estimateMs: 3000,
        accent: STAGE_ACCENTS.sky,
        icon: ShieldCheck,
      },
      {
        id: "pulling",
        label: "拉取不可变镜像",
        estimateMs: 20000,
        accent: STAGE_ACCENTS.violet,
        icon: Download,
      },
      {
        id: "preparing",
        label: "预留安装与资产准备",
        estimateMs: 12000,
        accent: STAGE_ACCENTS.amber,
        icon: Package,
      },
      ...(sawQualify
        ? [
            {
              id: "qualifying" as const,
              label: "隔离 GPU 资格校验",
              estimateMs: 45000,
              accent: STAGE_ACCENTS.rose,
              icon: Cpu,
            },
          ]
        : []),
      {
        id: "activating",
        label: "启动容器与健康激活",
        estimateMs: 14000,
        accent: STAGE_ACCENTS.emerald,
        icon: Rocket,
      },
    ];
  } else if (action === "onboard_trainer_container") {
    stages = [
      {
        id: "validating",
        label: "节点领取与校验",
        estimateMs: 3000,
        accent: STAGE_ACCENTS.sky,
        icon: ShieldCheck,
      },
      {
        id: "pulling",
        label: "拉取训练器镜像",
        estimateMs: 18000,
        accent: STAGE_ACCENTS.violet,
        icon: Download,
      },
      {
        id: "describing",
        label: "断网提取能力快照",
        estimateMs: 8000,
        accent: STAGE_ACCENTS.amber,
        icon: FileSearch,
      },
      {
        id: "preparing",
        label: "向平台登记清单",
        estimateMs: 4000,
        accent: STAGE_ACCENTS.sky,
        icon: Package,
      },
      {
        id: "qualifying",
        label: "离线冒烟资格核验",
        estimateMs: 10000,
        accent: STAGE_ACCENTS.rose,
        icon: Cpu,
      },
      {
        id: "activating",
        label: "启用训练器",
        estimateMs: 4000,
        accent: STAGE_ACCENTS.emerald,
        icon: Rocket,
      },
    ];
  } else if (action === "build_plugin_image") {
    stages = [
      {
        id: "validating",
        label: "节点领取与校验",
        estimateMs: 2500,
        accent: STAGE_ACCENTS.sky,
        icon: ShieldCheck,
      },
      {
        id: "preparing",
        label: "准备构建上下文",
        estimateMs: 8000,
        accent: STAGE_ACCENTS.amber,
        icon: Package,
      },
      {
        id: "building",
        label: "构建容器镜像",
        estimateMs: 45000,
        accent: STAGE_ACCENTS.violet,
        icon: Hammer,
      },
      {
        id: "pushing",
        label: "推送并锁定摘要",
        estimateMs: 12000,
        accent: STAGE_ACCENTS.emerald,
        icon: UploadCloud,
      },
    ];
  } else if (action === "deploy_notification_channel_container") {
    stages = [
      {
        id: "validating",
        label: "节点领取与校验",
        estimateMs: 2500,
        accent: STAGE_ACCENTS.sky,
        icon: ShieldCheck,
      },
      {
        id: "pulling",
        label: "拉取通知插件镜像",
        estimateMs: 14000,
        accent: STAGE_ACCENTS.violet,
        icon: Download,
      },
      {
        id: "preparing",
        label: "写入密钥文件与凭证",
        estimateMs: 4000,
        accent: STAGE_ACCENTS.amber,
        icon: Package,
      },
      {
        id: "activating",
        label: "启动容器与平台注册",
        estimateMs: 10000,
        accent: STAGE_ACCENTS.emerald,
        icon: Rocket,
      },
    ];
  } else if (
    action === "stop_inference_container" ||
    action === "stop_notification_channel_container"
  ) {
    stages = [
      {
        id: "validating",
        label: "节点领取与校验",
        estimateMs: 2500,
        accent: STAGE_ACCENTS.sky,
        icon: ShieldCheck,
      },
      {
        id: "stopping",
        label: "排空请求并停止容器",
        estimateMs: 8000,
        accent: STAGE_ACCENTS.amber,
        icon: Square,
      },
    ];
  } else if (
    action === "retire_inference_container" ||
    action === "retire_notification_channel_container"
  ) {
    stages = [
      {
        id: "validating",
        label: "节点领取与校验",
        estimateMs: 2500,
        accent: STAGE_ACCENTS.sky,
        icon: ShieldCheck,
      },
      {
        id: "retiring",
        label: "核验依赖并退役清理",
        estimateMs: 8000,
        accent: STAGE_ACCENTS.rose,
        icon: Trash2,
      },
    ];
  } else if (action === "deploy_inference_uv") {
    stages = [
      {
        id: "validating",
        label: "校验官方包与依赖锁",
        estimateMs: 2500,
        accent: STAGE_ACCENTS.sky,
        icon: ShieldCheck,
      },
      {
        id: "preparing",
        label: "创建独立 uv 环境",
        estimateMs: 12000,
        accent: STAGE_ACCENTS.amber,
        icon: Package,
      },
      {
        id: "activating",
        label: "受限进程启动与探活",
        estimateMs: 10000,
        accent: STAGE_ACCENTS.emerald,
        icon: Rocket,
      },
    ];
  } else if (action === "deploy_inference_ssh") {
    stages = [
      {
        id: "validating",
        label: "核对 SSH 指纹与远端环境",
        estimateMs: 3000,
        accent: STAGE_ACCENTS.sky,
        icon: ShieldCheck,
      },
      {
        id: "pulling",
        label: "复用、远端直拉或推送镜像",
        estimateMs: 25000,
        accent: STAGE_ACCENTS.violet,
        icon: Download,
      },
      {
        id: "preparing",
        label: "远端启动并断开 SSH",
        estimateMs: 12000,
        accent: STAGE_ACCENTS.amber,
        icon: Package,
      },
      {
        id: "activating",
        label: "平台探测并登记实例",
        estimateMs: 10000,
        accent: STAGE_ACCENTS.emerald,
        icon: Rocket,
      },
    ];
  } else if (action.endsWith("_data_channel")) {
    stages = action.startsWith("open_")
      ? [
          {
            id: "validating",
            label: "校验目标和授权",
            estimateMs: 3000,
            accent: STAGE_ACCENTS.sky,
            icon: ShieldCheck,
          },
          {
            id: "preparing",
            label: "建立受限 SSH 通道",
            estimateMs: 5000,
            accent: STAGE_ACCENTS.amber,
            icon: Package,
          },
          {
            id: "activating",
            label: "验证消费端回程",
            estimateMs: 5000,
            accent: STAGE_ACCENTS.emerald,
            icon: ShieldCheck,
          },
        ]
      : [
          {
            id: "stopping",
            label: "关闭受限 SSH 通道",
            estimateMs: 3000,
            accent: STAGE_ACCENTS.sky,
            icon: ShieldCheck,
          },
        ];
  } else if (
    action === "prepare_inference_weights" ||
    (action === "manage_inference_ssh" && job?.request_summary?.operation === "prepare_weights")
  ) {
    stages = [
      {
        id: "validating",
        label: "核对实例和授权范围",
        estimateMs: 3000,
        accent: STAGE_ACCENTS.sky,
        icon: ShieldCheck,
      },
      {
        id: "preparing",
        label: "按需准备并校验权重",
        estimateMs: 12000,
        accent: STAGE_ACCENTS.amber,
        icon: Download,
      },
      {
        id: "activating",
        label: "更新模型授权",
        estimateMs: 3000,
        accent: STAGE_ACCENTS.emerald,
        icon: ShieldCheck,
      },
    ];
  } else if (action === "manage_inference_ssh") {
    stages = [
      {
        id: "validating",
        label: "按需 SSH 执行固定动作并断开",
        estimateMs: 5000,
        accent: STAGE_ACCENTS.sky,
        icon: ShieldCheck,
      },
    ];
  } else if (action === "update_inference_plugin") {
    stages = [
      {
        id: "validating",
        label: "检查在途任务与候选制品",
        estimateMs: 3000,
        accent: STAGE_ACCENTS.sky,
        icon: ShieldCheck,
      },
      {
        id: "pulling",
        label: "拉取已锁定摘要候选镜像",
        estimateMs: 25000,
        accent: STAGE_ACCENTS.violet,
        icon: Download,
      },
      {
        id: "qualifying",
        label: "探活、固定样本试跑与切流",
        estimateMs: 12000,
        accent: STAGE_ACCENTS.emerald,
        icon: Rocket,
      },
    ];
  } else if (action === "logs_inference_container") {
    stages = [
      {
        id: "validating",
        label: "读取受管容器脱敏日志",
        estimateMs: 2500,
        accent: STAGE_ACCENTS.sky,
        icon: ShieldCheck,
      },
    ];
  } else {
    stages = [
      {
        id: "validating",
        label: "节点领取与校验",
        estimateMs: 2500,
        accent: STAGE_ACCENTS.sky,
        icon: ShieldCheck,
      },
      {
        id: "activating",
        label: "拉起容器与健康检查",
        estimateMs: 12000,
        accent: STAGE_ACCENTS.emerald,
        icon: Rocket,
      },
    ];
  }

  const status: DeploymentDeckStatus =
    job?.status === "succeeded"
      ? "ready"
      : job?.status === "failed" || job?.status === "interrupted"
        ? "error"
        : "running";

  const phaseToIndex = new Map(stages.map((stage, idx) => [stage.id, idx]));
  let activeIndex = 0;
  if (job) {
    if (status === "ready") {
      activeIndex = stages.length - 1;
    } else if (phaseToIndex.has(job.phase)) {
      activeIndex = phaseToIndex.get(job.phase)!;
    } else if (job.phase === "queued") {
      activeIndex = 0;
    }
  }

  const timingsByPhase: Record<string, Timing> = {};
  if (job) {
    const createdMs = Date.parse(job.created_at);
    const updatedMs = Date.parse(job.updated_at);
    if (!Number.isNaN(createdMs)) {
      timingsByPhase[stages[0].id] = { start: createdMs };
    }
    for (const ev of job.events) {
      const ts = Date.parse(ev.at);
      if (Number.isNaN(ts) || !ev.phase) continue;
      if (phaseToIndex.has(ev.phase)) {
        const entry = timingsByPhase[ev.phase] ?? {};
        entry.start = entry.start === undefined ? ts : Math.min(entry.start, ts);
        timingsByPhase[ev.phase] = entry;
      }
    }
    for (const line of job.logs ?? []) {
      const ts = Date.parse(line.at);
      if (Number.isNaN(ts)) continue;
      if (phaseToIndex.has(line.phase)) {
        const entry = timingsByPhase[line.phase] ?? {};
        entry.start = entry.start === undefined ? ts : Math.min(entry.start, ts);
        timingsByPhase[line.phase] = entry;
      }
    }
    for (let i = 0; i < stages.length; i++) {
      const stageId = stages[i].id;
      const done = status === "ready" || i < activeIndex;
      const failedHere = status === "error" && i === activeIndex;
      if (!done && !failedHere) continue;
      const entry = timingsByPhase[stageId] ?? {};
      const nextStart = i + 1 < stages.length ? timingsByPhase[stages[i + 1].id]?.start : undefined;
      const fallbackEnd = Number.isNaN(updatedMs) ? Date.now() : updatedMs;
      if (entry.start === undefined) {
        entry.start = i > 0 ? (timingsByPhase[stages[i - 1].id]?.end ?? createdMs) : createdMs;
      }
      entry.end =
        nextStart !== undefined && nextStart >= (entry.start ?? 0) ? nextStart : fallbackEnd;
      timingsByPhase[stageId] = entry;
    }
  }

  const lastLogLine = job?.logs && job.logs.length > 0 ? job.logs[job.logs.length - 1]?.line : null;
  const lastEventMsg =
    job?.events && job.events.length > 0 ? job.events[job.events.length - 1]?.message : null;
  const latestLog =
    lastLogLine ||
    lastEventMsg ||
    (job?.status === "queued"
      ? `正在等待目标节点 ${job.deployment} 领取任务…`
      : "正在与目标部署节点同步执行进度…");

  return { stages, activeIndex, status, timingsByPhase, latestLog };
}

export interface DeploymentProcessDeckProps {
  job: PluginDeployJobOut | null;
  className?: string;
}

export function DeploymentProcessDeck({ job, className }: DeploymentProcessDeckProps): ReactNode {
  const reduceMotion = useReducedMotion() ?? false;
  const { stages, activeIndex, status, timingsByPhase, latestLog } = useMemo(
    () => buildStagesForDeployJob(job),
    [job],
  );
  const [localTimings, setLocalTimings] = useState<Record<string, Timing>>({});

  const ready = status === "ready";
  const active = Math.min(Math.max(activeIndex, 0), stages.length - 1);

  useEffect(() => {
    const now = Date.now();
    setLocalTimings((prev) => {
      const next: Record<string, Timing> = { ...prev };
      stages.forEach((stage, i) => {
        const server = timingsByPhase[stage.id];
        const prevItem = prev[stage.id];
        const done = ready || i < active;
        const stopped = done || (i === active && status === "error");
        const start = server?.start ?? prevItem?.start ?? (done || i === active ? now : undefined);
        const end = server?.end ?? prevItem?.end ?? (stopped ? now : undefined);
        next[stage.id] = { start, end };
      });
      return next;
    });
  }, [stages, active, status, ready, timingsByPhase]);

  const now = useNow(status === "running");

  const items: StageView[] = stages.map((stage, index) => ({
    stage,
    index,
    accent: stage.accent,
    timing: localTimings[stage.id] ?? timingsByPhase[stage.id] ?? {},
    state:
      ready || index < active
        ? "done"
        : index === active
          ? status === "error"
            ? "failed"
            : "active"
          : "pending",
  }));

  const current = items[active];
  const first = items[0]?.timing.start;
  const last = items[items.length - 1]?.timing.end;
  const totalMs = first !== undefined && last !== undefined ? Math.max(0, last - first) : undefined;

  const caption: Caption = ready
    ? {
        clock: formatClock(first),
        text: `部署已就绪${totalMs !== undefined ? ` · 总耗时 ${formatDuration(totalMs)}` : ""}`,
        tone: "ready",
        key: "ready",
      }
    : status === "error"
      ? {
          clock: formatClock(current.timing.start),
          text: `${current.stage.label} 失败${
            current.timing.start !== undefined && current.timing.end !== undefined
              ? `（耗时 ${formatDuration(current.timing.end - current.timing.start)}）`
              : ""
          }`,
          tone: "error",
          key: `error:${active}`,
        }
      : {
          clock: formatClock(current.timing.start),
          text: latestLog,
          tone: "muted",
          key: `${active}:${latestLog}`,
        };

  const focus = ready ? items.length : current.index;
  const top = PEEK_TOP * Math.min(MAX_DEPTH, focus);
  const height = top + CARD_H + PEEK_BOTTOM * MAX_DEPTH;

  return (
    <div className={cn("w-full", className)}>
      <motion.div
        animate={{ height }}
        className={cn("relative w-full", styles.deckStage)}
        initial={false}
        transition={reduceMotion ? instant : deckSpring}
      >
        <ol aria-label="插件部署阶段进度" className="m-0 list-none p-0">
          {items.map((item) => (
            <DeckCard
              key={item.stage.id}
              caption={caption}
              depth={item.index - focus}
              item={item}
              now={now}
              reduceMotion={reduceMotion}
              top={top}
            />
          ))}
        </ol>

        <AnimatePresence>
          {ready ? (
            <motion.div
              animate={{ y: top, opacity: 1, scale: 1, rotateX: 0 }}
              className={cn(
                "absolute inset-x-0 top-0 overflow-hidden rounded-xl border border-border bg-background shadow-lg",
                styles.readyCard,
              )}
              exit={{ opacity: 0, transition: { duration: 0.15 } }}
              initial={
                reduceMotion ? false : { y: top + 52, opacity: 0, scale: 0.96, rotateX: -14 }
              }
              transition={reduceMotion ? instant : { ...settleSpring, delay: 0.1 }}
            >
              <div className={cn("flex items-center gap-2.5 px-3.5", styles.cardHeader)}>
                <DeployedBadge
                  colors={items.map((item) => item.accent)}
                  reduceMotion={reduceMotion}
                />
                <motion.span
                  animate={{ opacity: 1, x: 0, filter: "blur(0px)" }}
                  className="text-sm font-medium text-foreground"
                  initial={reduceMotion ? false : { opacity: 0, x: -6, filter: "blur(4px)" }}
                  transition={{ duration: 0.35, delay: BADGE_DELAY + 0.18, ease: easeOut }}
                >
                  部署完成
                </motion.span>
                {job?.deployment && (
                  <span className="font-mono text-xs text-muted-foreground">
                    {job.deployment}
                    {job.endpoint_host ? ` · ${job.endpoint_host}` : ""}
                  </span>
                )}
                {totalMs !== undefined && (
                  <span className="ml-auto font-mono text-xs tabular-nums text-muted-foreground">
                    {formatDuration(totalMs)}
                  </span>
                )}
              </div>

              <div className="flex flex-wrap gap-1.5 px-3.5 pt-2">
                {items.map((item, i) => (
                  <motion.span
                    key={item.stage.id}
                    animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
                    className="inline-flex items-center gap-1.5 rounded-md border border-border bg-secondary px-2 py-1 text-xs leading-none"
                    initial={reduceMotion ? false : { opacity: 0, y: 8, filter: "blur(4px)" }}
                    transition={{ duration: 0.32, delay: 0.24 + i * 0.045, ease: easeOut }}
                  >
                    <span className="text-muted-foreground">{item.stage.label}</span>
                    <StageDuration item={item} />
                  </motion.span>
                ))}
              </div>

              <CaptionLine
                caption={caption}
                className="absolute inset-x-3.5 bottom-3"
                reduceMotion={reduceMotion}
              />
            </motion.div>
          ) : null}
        </AnimatePresence>
      </motion.div>

      <p aria-live="polite" className="sr-only">
        {ready
          ? "插件部署已完成"
          : status === "error"
            ? `${current.stage.label} 执行失败`
            : `${current.stage.label} 进行中`}
      </p>
    </div>
  );
}

function DeployedBadge({ colors, reduceMotion }: { colors: string[]; reduceMotion: boolean }) {
  return (
    <span aria-hidden="true" className="relative grid size-[18px] shrink-0 place-items-center">
      {!reduceMotion &&
        SPARKS.map((spark, i) => (
          <motion.span
            key={spark.id}
            animate={{ x: spark.x, y: spark.y, opacity: [0, 1, 0], scale: [0.4, 1, 0.5] }}
            className={cn("absolute size-[3px] rounded-[1px]", styles.spark)}
            initial={{ x: 0, y: 0, opacity: 0, scale: 0.4 }}
            // eslint-disable-next-line no-restricted-syntax
            style={{ "--deck-accent": colors[i % colors.length] } as CSSProperties}
            transition={{ duration: 0.7, delay: BADGE_DELAY + spark.delay, ease: easeOut }}
          />
        ))}
      {!reduceMotion && (
        <motion.span
          animate={{ scale: [1, 1.7], opacity: [0.45, 0] }}
          className="absolute inset-0 rounded-full border border-status-positive"
          initial={{ scale: 1, opacity: 0 }}
          transition={{ duration: 0.7, delay: BADGE_DELAY + 0.06, ease: "easeOut" }}
        />
      )}
      <motion.span
        animate={{ scale: 1 }}
        className="absolute inset-0 rounded-full bg-status-positive"
        initial={reduceMotion ? false : { scale: 0 }}
        transition={{ type: "spring", stiffness: 500, damping: 16, delay: BADGE_DELAY }}
      />
      <svg className="relative size-[11px] text-background" fill="none" viewBox="0 0 16 16">
        <motion.path
          animate={{ pathLength: 1 }}
          d="M3.5 8.5l3 3 6-7"
          initial={reduceMotion ? false : { pathLength: 0 }}
          stroke="currentColor"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="2.25"
          transition={{ duration: 0.35, delay: BADGE_DELAY + 0.14, ease: easeOut }}
        />
      </svg>
    </span>
  );
}

function DeckCard({
  item,
  depth,
  top,
  now,
  caption,
  reduceMotion,
}: {
  item: StageView;
  depth: number;
  top: number;
  now: number;
  caption: Caption;
  reduceMotion: boolean;
}) {
  const [scope, animate] = useAnimate<HTMLDivElement>();
  const prevDepth = useRef(depth);
  const front = depth === 0;
  const failed = item.state === "failed";

  useEffect(() => {
    const prev = prevDepth.current;
    prevDepth.current = depth;
    if (reduceMotion || prev === depth || !scope.current) return;
    if (prev === 0 && depth < 0) {
      animate(
        scope.current,
        { y: [0, -14, 0], scale: [1, 1.03, 1], rotateX: [0, 12, 0] },
        { duration: 0.65, times: [0, 0.32, 1], ease: easeOut },
      );
    } else if (prev > 0 && depth === 0) {
      animate(scope.current, { rotateX: [-16, 0], scale: [0.96, 1] }, settleSpring);
    }
  }, [depth, reduceMotion, animate, scope]);

  const clamped = Math.max(-MAX_DEPTH, Math.min(MAX_DEPTH, depth));
  const slot =
    depth < 0
      ? {
          y: top + clamped * PEEK_TOP,
          scale: 1 + clamped * 0.035,
          opacity: depth < -MAX_DEPTH ? 0 : 1,
        }
      : {
          y: top + clamped * PEEK_BOTTOM,
          scale: 1 - clamped * 0.04,
          opacity: depth > MAX_DEPTH ? 0 : 1 - clamped * 0.12,
        };
  const delay = depth === 0 ? 0.05 : depth > 0 ? 0.05 + depth * 0.04 : (-depth - 1) * 0.035;

  const slotStyle = {
    "--deck-z": 20 - Math.abs(clamped),
    "--deck-accent": item.accent,
  } as CSSProperties;

  return (
    <motion.li
      animate={slot}
      className={cn(
        "absolute inset-x-0 top-0",
        styles.cardSlot,
        depth < 0 ? styles.originTop : styles.originBottom,
      )}
      initial={false}
      // eslint-disable-next-line no-restricted-syntax
      style={slotStyle}
      transition={reduceMotion ? instant : { ...cardSpring, delay }}
    >
      <div
        ref={scope}
        className={cn(
          "relative h-full overflow-hidden rounded-xl border bg-background transition-[box-shadow,border-color] duration-300",
          depth < 0 ? styles.originTop : styles.originBottom,
          failed ? "border-status-danger" : "border-border",
          front ? "shadow-lg" : "shadow-sm",
        )}
      >
        {item.state === "done" && <DoneSweep reduceMotion={reduceMotion} sweepKey="done" />}

        <div
          className={cn(
            "relative flex items-center gap-2.5 px-3.5 transition-opacity duration-300",
            styles.cardHeader,
            !front && "opacity-75",
          )}
        >
          <StageIcon item={item} />
          <StageLabel item={item} />
          <span className="relative ml-auto">
            <AnimatePresence initial={false} mode="popLayout">
              {front ? (
                <motion.span
                  key="timer"
                  animate={{ opacity: 1, filter: "blur(0px)" }}
                  className="block"
                  exit={{ opacity: 0, filter: "blur(3px)", transition: { duration: 0.12 } }}
                  initial={{ opacity: 0, filter: "blur(3px)" }}
                  transition={{ duration: 0.25, delay: 0.12 }}
                >
                  <StageTimer item={item} now={now} />
                </motion.span>
              ) : item.state === "done" ? (
                <motion.span
                  key="duration"
                  animate={{ opacity: 1, filter: "blur(0px)" }}
                  className="block"
                  initial={{ opacity: 0, filter: "blur(3px)" }}
                  transition={{ duration: 0.28, delay: 0.16 }}
                >
                  <StageDuration item={item} />
                </motion.span>
              ) : null}
            </AnimatePresence>
          </span>
        </div>

        <AnimatePresence initial={false}>
          {front ? (
            <motion.div
              animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
              className="px-3.5 pt-1"
              exit={{
                opacity: 0,
                y: -6,
                filter: "blur(4px)",
                transition: { duration: 0.15, ease: "easeIn" },
              }}
              initial={reduceMotion ? { opacity: 0 } : { opacity: 0, y: 8, filter: "blur(4px)" }}
              transition={{ duration: 0.35, delay: reduceMotion ? 0 : 0.15, ease: easeOut }}
            >
              <LiveTrack
                className="h-[54px] rounded-lg border border-border bg-secondary"
                item={item}
                reduceMotion={reduceMotion}
              />
              <CaptionLine caption={caption} className="mt-2.5" reduceMotion={reduceMotion} />
            </motion.div>
          ) : null}
        </AnimatePresence>
      </div>
    </motion.li>
  );
}

function StageLabel({ item }: { item: StageView }) {
  return (
    <span
      className={cn(
        "truncate text-sm transition-colors duration-300",
        item.state === "failed"
          ? "font-medium text-status-danger"
          : item.state === "active"
            ? "font-medium text-foreground"
            : item.state === "done"
              ? "text-foreground"
              : "text-muted-foreground",
      )}
    >
      {item.stage.label}
      <span className="sr-only">
        {item.state === "active"
          ? "（进行中）"
          : item.state === "done"
            ? "（已完成）"
            : item.state === "failed"
              ? "（失败）"
              : "（等待中）"}
      </span>
    </span>
  );
}

function StageIcon({ item }: { item: StageView }) {
  const StageLucideIcon = item.stage.icon ?? Zap;
  return (
    <span
      aria-hidden="true"
      className={cn(
        "grid size-4 shrink-0 place-items-center transition-colors duration-300",
        item.state === "failed"
          ? "text-status-danger"
          : item.state === "pending"
            ? "text-muted-foreground"
            : "text-foreground",
      )}
    >
      <StageLucideIcon size={14} strokeWidth={2} />
    </span>
  );
}

function StageTimer({ item, now }: { item: StageView; now: number }) {
  const start = item.timing.start;
  if (start === undefined) return null;
  const failed = item.state === "failed";
  return (
    <span className="flex items-center gap-2 font-mono text-xs tabular-nums">
      <span className={failed ? "text-status-danger" : "text-foreground"}>
        {formatDuration((item.timing.end ?? Math.max(now, start)) - start, true)}
      </span>
      {failed ? (
        <X aria-hidden="true" className="text-status-danger" size={14} />
      ) : (
        <svg
          aria-hidden="true"
          className={cn("size-3.5 animate-spin", styles.spinnerIcon)}
          fill="none"
          viewBox="0 0 16 16"
        >
          <circle cx="8" cy="8" opacity="0.2" r="6" stroke="currentColor" strokeWidth="1.75" />
          <path
            d="M14 8a6 6 0 0 0-6-6"
            stroke="currentColor"
            strokeLinecap="round"
            strokeWidth="1.75"
          />
        </svg>
      )}
    </span>
  );
}

function StageDuration({ item }: { item: StageView }) {
  const { start, end } = item.timing;
  if (start === undefined || end === undefined) return null;
  return (
    <span className="font-mono text-xs tabular-nums text-muted-foreground">
      {formatDuration(end - start)}
    </span>
  );
}

function CaptionLine({
  caption,
  className,
  reduceMotion,
}: {
  caption: Caption;
  className?: string;
  reduceMotion: boolean;
}) {
  return (
    <div className={cn("flex min-w-0 items-center gap-2.5 text-xs", className)}>
      <span className="shrink-0 font-mono tabular-nums text-foreground">{caption.clock}</span>
      <div className="relative min-w-0 flex-1 overflow-hidden">
        <AnimatePresence initial={false} mode="popLayout">
          <motion.span
            key={caption.key}
            animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
            className={cn(
              "block truncate font-sans",
              caption.tone === "error"
                ? "text-status-danger"
                : caption.tone === "ready"
                  ? "font-medium text-foreground"
                  : "text-muted-foreground",
            )}
            exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: -8, filter: "blur(3px)" }}
            initial={reduceMotion ? { opacity: 0 } : { opacity: 0, y: 8, filter: "blur(3px)" }}
            transition={{ duration: 0.24, ease: easeOut }}
          >
            {caption.text}
          </motion.span>
        </AnimatePresence>
      </div>
    </div>
  );
}

function LiveTrack({
  item,
  className,
  reduceMotion,
}: {
  item: StageView;
  className?: string;
  reduceMotion: boolean;
}) {
  return (
    <div className={cn("relative overflow-hidden", className)}>
      {item.timing.start !== undefined ? (
        <MatrixField
          accent={item.accent}
          estimate={item.stage.estimateMs}
          failed={item.state === "failed"}
          reduceMotion={reduceMotion}
          startedAt={item.timing.start}
          stoppedAt={item.timing.end}
        />
      ) : null}
    </div>
  );
}

function DoneSweep({
  reduceMotion,
  sweepKey,
  delay = 0,
}: {
  reduceMotion: boolean;
  sweepKey: string;
  delay?: number;
}) {
  if (reduceMotion) return null;
  return (
    <motion.span
      key={sweepKey}
      animate={{ x: "120%" }}
      aria-hidden="true"
      className={cn("pointer-events-none absolute inset-y-0 left-0 w-full", styles.doneSweep)}
      initial={{ x: "-120%" }}
      transition={{ duration: 0.75, delay, ease: [0.4, 0, 0.2, 1] }}
    />
  );
}

const PITCH = 3;
const CELL = 2;
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v + 0.5) / 16);
const LEVELS = 10;

function MatrixField({
  accent,
  startedAt,
  stoppedAt,
  estimate,
  failed,
  reduceMotion,
}: {
  accent: string;
  startedAt: number;
  stoppedAt?: number;
  estimate: number;
  failed: boolean;
  reduceMotion: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrapper = wrapperRef.current;
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas?.getContext("2d") ?? null;
    } catch {
      ctx = null;
    }
    if (!canvas || !ctx) return;

    let width = 0;
    let height = 0;
    let color = "";
    let accentColor = "";
    const resize = () => {
      const dpr = window.devicePixelRatio || 1;
      width = canvas.clientWidth;
      height = canvas.clientHeight;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      canvas.style.color = accent;
      accentColor = getComputedStyle(canvas).color || accent;
      color = wrapper ? getComputedStyle(wrapper).color : accentColor;
    };
    resize();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(resize) : null;
    observer?.observe(canvas);

    const lit: number[][] = Array.from({ length: LEVELS }, () => []);
    const dim: number[][] = Array.from({ length: LEVELS }, () => []);
    let frame = 0;
    let lastDraw = 0;

    const draw = (time: number) => {
      frame = requestAnimationFrame(draw);
      if (reduceMotion && time - lastDraw < 250) return;
      lastDraw = time;

      const now = stoppedAt ?? Date.now();
      const elapsed = Math.max(0, now - startedAt) / 1000;
      const t = reduceMotion ? 0 : elapsed;
      const glitchT = Date.now() / 1000;
      const cols = Math.floor(width / PITCH);
      const rows = Math.floor(height / PITCH);
      if (cols <= 0 || rows <= 0) return;

      const progress = 0.94 * (1 - Math.exp(-elapsed / (estimate / 1000 / 1.6)));
      const front = progress * cols;
      const ignite = reduceMotion ? -1 : (elapsed / 0.55) * cols;
      const offsetY = (height - rows * PITCH + (PITCH - CELL)) / 2;

      for (const bucket of lit) bucket.length = 0;
      for (const bucket of dim) bucket.length = 0;

      for (let c = 0; c < cols; c++) {
        for (let r = 0; r < rows; r++) {
          const flow = Math.sin(c * 0.22 - t * 5 + Math.sin(r * 0.9 + t * 1.3) * 1.4) * 0.5 + 0.5;
          const threshold = BAYER[(r % 4) * 4 + (c % 4)];
          let a: number;
          let isLit = c < front;

          if (isLit) {
            a = flow > threshold ? 0.72 : 0.2;
            const head = front - c;
            if (head < 6) a = Math.max(a, 1 - head / 6);
          } else {
            a = 0.08;
            if (hash(c, r, Math.floor(t * 7)) > 0.985) a = 0.45;
          }

          if (ignite >= 0 && ignite < cols + 8) {
            const spark = 1 - Math.abs(c - ignite) / 5;
            if (spark > a) {
              a = spark;
              isLit = true;
            }
          }

          if (failed) {
            const band = hash(0, r, Math.floor(glitchT * 12)) > 0.8 ? 4 : 0;
            a = hash(c + band, r, Math.floor(glitchT * 10)) > 0.55 ? a * 1.4 : a * 0.35;
          }

          const level = Math.min(LEVELS - 1, Math.round(a * (LEVELS - 1)));
          if (level > 0) (isLit ? lit : dim)[level].push(c, r);
        }
      }

      ctx.clearRect(0, 0, width, height);
      ctx.globalCompositeOperation = "source-over";
      fillBuckets(ctx, lit, failed ? color : accentColor, offsetY);

      if (!failed && !reduceMotion && front > 4) {
        ctx.globalCompositeOperation = "source-atop";
        const span = front * PITCH;
        const x = ((t * 0.7) % 1.5) * (span + 160) - 80;
        const shimmer = ctx.createLinearGradient(x - 60, 0, x + 60, 0);
        shimmer.addColorStop(0, "rgba(255,255,255,0)");
        shimmer.addColorStop(0.5, "rgba(255,255,255,0.55)");
        shimmer.addColorStop(1, "rgba(255,255,255,0)");
        ctx.fillStyle = shimmer;
        ctx.fillRect(0, 0, span, height);
        ctx.globalCompositeOperation = "source-over";
      }

      fillBuckets(ctx, dim, color, offsetY);
      wrapper?.style.setProperty("--front", `${front * PITCH}px`);
    };
    frame = requestAnimationFrame(draw);

    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
    };
  }, [accent, startedAt, stoppedAt, estimate, failed, reduceMotion]);

  return (
    <div
      ref={wrapperRef}
      aria-hidden="true"
      className={cn(
        "pointer-events-none absolute inset-[3px] overflow-hidden rounded-md",
        styles.matrixWrapper,
        failed ? "text-status-danger" : "text-foreground",
      )}
    >
      {!failed && (
        <span
          className={cn(
            "absolute top-1/2 h-16 w-24 -translate-x-1/2 -translate-y-1/2 rounded-full opacity-55 blur-xl",
            styles.matrixGlow,
          )}
        />
      )}
      <canvas ref={canvasRef} className="relative block size-full" />
    </div>
  );
}

function fillBuckets(
  ctx: CanvasRenderingContext2D,
  buckets: number[][],
  color: string,
  offsetY: number,
) {
  ctx.fillStyle = color;
  for (let level = 1; level < buckets.length; level++) {
    const cells = buckets[level];
    if (cells.length === 0) continue;
    ctx.globalAlpha = level / (buckets.length - 1);
    ctx.beginPath();
    for (let k = 0; k < cells.length; k += 2) {
      ctx.rect(cells[k] * PITCH, offsetY + cells[k + 1] * PITCH, CELL, CELL);
    }
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

function useNow(running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 120);
    return () => clearInterval(timer);
  }, [running]);
  return now;
}

function hash(a: number, b: number, c: number): number {
  const s = Math.sin(a * 127.1 + b * 311.7 + c * 74.7) * 43758.5453;
  return s - Math.floor(s);
}

function formatDuration(ms: number, live = false): string {
  const seconds = Math.max(0, ms) / 1000;
  if (seconds < 60) {
    return live || seconds >= 10 ? `${Math.floor(seconds)}s` : `${seconds.toFixed(1)}s`;
  }
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${String(Math.floor(seconds % 60)).padStart(2, "0")}s`;
}

function formatClock(ms: number | undefined): string {
  if (ms === undefined) return "--:--:--";
  const date = new Date(ms);
  const pad = (n: number, size = 2) => String(n).padStart(size, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
