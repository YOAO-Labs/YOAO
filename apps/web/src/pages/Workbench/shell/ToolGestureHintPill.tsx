import { useState, type ReactNode } from "react";
import { Icon, type IconName } from "@/components/ui/Icon";
import { cn } from "@/lib/utils";
import type { ToolId } from "../stage/tools";
import type { ThreeDTool, VideoTool } from "../state/useWorkbenchState";

export interface ToolGestureHintPillProps {
  tool?: ToolId;
  videoTool?: VideoTool;
  threeDTool?: ThreeDTool;
  cameraToolIcon?: ReactNode;
  stageKind?: "image" | "video" | "3d";
  reviewMode?: boolean;
  className?: string;
}

interface ToolHintMeta {
  label: string;
  hotkey?: string;
  icon: IconName;
  gestures: string;
}

const IMAGE_TOOL_HINTS: Record<ToolId, ToolHintMeta> = {
  select: {
    label: "选择",
    hotkey: "V",
    icon: "cursor",
    gestures: "单击选中 · 拖拽移动 · Del 删除 · ESC 取消",
  },
  box: {
    label: "矩形框",
    hotkey: "B",
    icon: "rect",
    gestures: "拖拽画框 · 按住 Alt 从中心展开 · Shift 保留选择 · ESC 取消",
  },
  "rotated-box": {
    label: "旋转框",
    hotkey: "W",
    icon: "rotatedBox",
    gestures: "拖框确定范围 · 拖动顶部手柄旋转 (OBB)",
  },
  polygon: {
    label: "多边形",
    hotkey: "P",
    icon: "polygon",
    gestures: "单击落点 · Shift+拖动自动采点 · Enter/双击闭合 · Backspace 撤一点",
  },
  polyline: {
    label: "折线",
    hotkey: "L",
    icon: "spline",
    gestures: "单击依次落点 · Enter/双击结束 · Backspace 撤销点",
  },
  keypoint: {
    label: "关键点",
    hotkey: "F",
    icon: "crosshair",
    gestures: "按骨骼依次落点 · Alt 标记遮挡 · 右键跳过点",
  },
  mask: {
    label: "Mask 笔刷",
    hotkey: "M",
    icon: "brush",
    gestures: "拖拽涂抹 · B 笔刷/E 橡皮 · 滚轮调粗细 · Enter 确认",
  },
  "smart-point": {
    label: "SAM 智能点",
    hotkey: "S",
    icon: "sparkle",
    gestures: "左键加正点 · Alt+左键加负点 · Enter 接受候选",
  },
  "smart-box": {
    label: "SAM 智能框",
    hotkey: "S",
    icon: "sparkle",
    gestures: "拖框框选目标范围 · SAM 自动提取轮廓",
  },
  "smart-scribble": {
    label: "SAM 智能笔迹",
    hotkey: "S",
    icon: "brush",
    gestures: "先选中已保存 Mask 再涂抹 · Alt 负向笔迹 · Enter 接受",
  },
  "magic-box": {
    label: "Magic Box",
    hotkey: "G",
    icon: "box",
    gestures: "绘制粗糙外接框 · SAM 自动收紧为紧凑边界框",
  },
  "text-prompt": {
    label: "文本提示",
    icon: "type",
    gestures: "在右侧 AI 面板输入自然语言关键词召回目标",
  },
  exemplar: {
    label: "示例框",
    hotkey: "S",
    icon: "copy",
    gestures: "框选目标样本 · Alt 负例框排误检 · 全图召回相似实例",
  },
  hand: {
    label: "平移",
    hotkey: "Space",
    icon: "move",
    gestures: "按住 Space 或右键拖拽平移画布 · 滚轮缩放",
  },
  canvas: {
    label: "批注",
    icon: "messageSquareText",
    gestures: "画布批注与协作讨论",
  },
};

const VIDEO_TOOL_HINTS: Partial<Record<VideoTool, ToolHintMeta>> = {
  select: {
    label: "选择",
    hotkey: "V",
    icon: "cursor",
    gestures: "单击选中视频对象 · 拖拽调整位置",
  },
  box: {
    label: "单帧矩形框",
    hotkey: "B",
    icon: "rect",
    gestures: "拖拽绘制当前帧独立矩形框",
  },
  "rotated-box": {
    label: "单帧旋转框",
    hotkey: "W",
    icon: "rotatedBox",
    gestures: "绘制当前帧旋转框 · 拖动手柄调整角度",
  },
  keypoint: {
    label: "单帧关键点",
    hotkey: "F",
    icon: "crosshair",
    gestures: "依次落点 · Alt 标记遮挡 · 右键跳过",
  },
  polygon: {
    label: "单帧多边形",
    hotkey: "P",
    icon: "polygon",
    gestures: "单击落点 · Enter/双击闭合多边形",
  },
  polyline: {
    label: "单帧折线",
    icon: "spline",
    gestures: "单击落点 · Enter/双击结束折线",
  },
  "polygon-track": {
    label: "多边形轨迹",
    icon: "polygon",
    gestures: "关键帧绘制多边形 · 自动跨帧空间传播追踪",
  },
  "polyline-track": {
    label: "折线轨迹",
    icon: "spline",
    gestures: "关键帧绘制折线 · 自动跨帧空间传播追踪",
  },
  mask: {
    label: "单帧笔刷",
    hotkey: "M",
    icon: "brush",
    gestures: "涂抹当前帧像素 Mask · 滚轮调粗细",
  },
  "mask-track": {
    label: "Mask 轨迹",
    icon: "brush",
    gestures: "当前帧涂抹 Mask · 自动跨帧空间传播",
  },
  "smart-point": {
    label: "SAM 智能点",
    hotkey: "S",
    icon: "sparkle",
    gestures: "点选目标 · SAM 分割当前帧 · Alt 负点",
  },
  "smart-box": {
    label: "SAM 智能框",
    hotkey: "D",
    icon: "sparkle",
    gestures: "框选目标 · SAM 自动提取边界",
  },
  "magic-box": {
    label: "Magic Box",
    hotkey: "G",
    icon: "box",
    gestures: "绘制粗糙外接框 · SAM 自动收紧为紧凑边界框",
  },
  exemplar: {
    label: "示例框",
    hotkey: "E",
    icon: "copy",
    gestures: "框选目标样本 · Alt 负例框排误检 · 视频帧召回相似实例",
  },
  track: {
    label: "目标轨迹",
    icon: "play",
    gestures: "首帧标记目标 · 自动向前/向后空间传播追踪",
  },
};

const THREE_D_TOOL_HINTS: Record<ThreeDTool, ToolHintMeta> = {
  select: {
    label: "3D 选择",
    icon: "cursor",
    gestures: "点击点云对象 · 轴向手柄调整位姿",
  },
  box: {
    label: "3D 连续建框",
    hotkey: "B",
    icon: "box",
    gestures: "单击按默认尺寸落框 · 拖拽框选点云自动拟合 · V/Esc 退出",
  },
  "point-mask": {
    label: "3D 点云分割",
    hotkey: "P",
    icon: "scissors",
    gestures: "矩形/套索/多边形圈选点云 · Alt 减去点 · Esc 取消",
  },
  measure: {
    label: "3D 测量",
    hotkey: "M",
    icon: "ruler",
    gestures: "点选点云吸附锚点 · Enter 完成当前测量 · Esc 取消",
  },
};

export function ToolGestureHintPill({
  tool = "select",
  videoTool,
  threeDTool,
  cameraToolIcon,
  stageKind = "image",
  reviewMode,
  className,
}: ToolGestureHintPillProps) {
  const [collapsed, setCollapsed] = useState(false);

  let meta: ToolHintMeta;
  if (reviewMode) {
    meta = {
      label: "审阅模式",
      icon: "clipboardCheck",
      gestures: "检查标注质量 · A 键采纳 / R 键驳回",
    };
  } else if (stageKind === "video" && videoTool) {
    meta = VIDEO_TOOL_HINTS[videoTool] ?? IMAGE_TOOL_HINTS[tool] ?? IMAGE_TOOL_HINTS.select;
  } else if (stageKind === "3d" && threeDTool) {
    meta = THREE_D_TOOL_HINTS[threeDTool] ?? THREE_D_TOOL_HINTS.select;
  } else {
    meta = IMAGE_TOOL_HINTS[tool] ?? IMAGE_TOOL_HINTS.select;
  }

  return (
    <div
      aria-label="当前工具操作提示"
      data-testid="tool-gesture-hint-pill"
      className={cn(
        "inline-flex h-(--sc-ctrl-h-xs) shrink-0 items-center gap-1.5 rounded-full border border-border/80 bg-muted/60 pl-2 pr-1 select-none transition-[background-color,border-color,color,opacity] duration-[var(--sc-duration-swap)] ease-[var(--sc-ease-out)]",
        className,
      )}
    >
      <span className="flex items-center gap-1 font-semibold text-foreground">
        {cameraToolIcon && !reviewMode ? (
          cameraToolIcon
        ) : (
          <Icon name={meta.icon} size={11} className="text-foreground shrink-0" />
        )}
        <span>{meta.label}</span>
        {meta.hotkey && (
          <kbd className="inline-flex h-4 items-center rounded bg-background px-1 font-mono text-muted-foreground shadow-2xs">
            {meta.hotkey}
          </kbd>
        )}
      </span>
      {!collapsed ? (
        <>
          <span className="text-border">|</span>
          <span
            className="text-muted-foreground truncate max-w-[200px] sm:max-w-xs md:max-w-md lg:max-w-xl"
            title={meta.gestures}
          >
            {meta.gestures}
          </span>
          <button
            type="button"
            onClick={() => setCollapsed(true)}
            title="收起操作提示"
            aria-label="收起操作提示"
            className="inline-flex size-5 cursor-pointer appearance-none items-center justify-center rounded-full text-muted-foreground/70 hover:bg-background hover:text-foreground"
          >
            <Icon name="x" size={9} />
          </button>
        </>
      ) : (
        <button
          type="button"
          onClick={() => setCollapsed(false)}
          title={`展开 ${meta.label} 手势操作提示`}
          aria-label={`展开 ${meta.label} 手势操作提示`}
          className="inline-flex size-5 cursor-pointer appearance-none items-center justify-center rounded-full text-muted-foreground/70 hover:bg-background hover:text-foreground"
        >
          <Icon name="chevRight" size={9} />
        </button>
      )}
    </div>
  );
}
