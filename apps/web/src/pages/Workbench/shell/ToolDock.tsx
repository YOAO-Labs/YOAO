import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Fragment, lazy, useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { Icon, type IconName } from "@/components/ui/Icon";
import { Tooltip } from "@/components/ui/Tooltip";
import { DeferredPopup } from "@/components/ui/DeferredPopup";
import { ALL_TOOLS, type CanvasTool, type ToolId } from "../stage/tools";
import { toolUnitForTool } from "../stage/tools/toolUnits";
import type {
  MultimodalActiveSurface,
  SceneTemporalScope,
  ThreeDTool,
  VideoTool,
} from "../state/useWorkbenchState";
import { CAMERA_2D_VECTOR_TOOLS, SCENE_TRACK_IMAGE_TOOLS } from "../state/useWorkbenchState";
import { videoToolScopeForTool, type VideoToolScope } from "../stage/videoToolUnits";
import { splitToolDock, type ToolDockEntry, type ToolDockMetrics } from "./toolDockOverflow";
import {
  cameraTrackIconId,
  InteractivePresetIcon,
  isWorkbenchToolIconId,
  WorkbenchToolIcon,
  type WorkbenchToolAccentGroup,
  type WorkbenchToolIconId,
} from "@/components/ui/WorkbenchToolIcon";
import type {
  ActiveInteractivePreset,
  ProjectInteractivePreset,
} from "../state/interactivePresets";

const ROOT_CLASS =
  "relative flex flex-col items-center gap-1.5 border-r border-border bg-card px-1 py-2.5";
const SCOPE_SWITCH_CLASS =
  "shrink-0 rounded-md [&>:is(.sc-segmented-item,.sc-segmented-indicator)]:rounded-[calc(var(--sc-radius)-var(--sc-pad-shell)-1px)]";
const TOOL_BTN_CLASS =
  "relative flex size-[38px] shrink-0 cursor-pointer appearance-none items-center justify-center gap-px rounded-md border transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";
const TOOL_BTN_IDLE = "border-transparent bg-transparent text-muted-foreground";
const TOOL_BTN_HOVER = "hover:bg-muted hover:text-foreground";
const TOOL_BTN_ACTIVE = "border-primary bg-primary text-primary-foreground shadow-sm";
const TOOL_BTN_DISABLED = "pointer-events-none opacity-40";
const HOTKEY_BADGE_CLASS =
  "pointer-events-none mb-px self-end text-xs font-semibold text-muted-foreground";
const HOTKEY_BADGE_ACTIVE = "text-primary-foreground/80";
const DIVIDER_CLASS = "my-1.5 h-px w-[26px] shrink-0 bg-border";
const VIDEO_SECTION_CLASS = "flex shrink-0 flex-col items-center gap-1.5";
const VIDEO_SECTION_LABEL_CLASS = "mb-0.5 text-sm font-semibold text-muted-foreground";
const VIDEO_SUBSECTION_LABEL_CLASS = "mt-1 text-sm font-medium tracking-wide text-muted-foreground";

interface ToolDockProps {
  tool: ToolId;
  onSetTool: (t: ToolId) => void;
  videoTool?: VideoTool;
  onSetVideoTool?: (t: VideoTool) => void;
  videoToolScope?: VideoToolScope;
  onSetVideoToolScope?: (scope: VideoToolScope) => void;
  isPromptSupported?: (type: string) => boolean;
  toolDisabledReasons?: Partial<Record<ToolId, string>>;
  capabilitiesLoading?: boolean;
  reviewMode?: boolean;
  videoMode?: boolean;
  enabledToolUnits?: Set<string> | null;
  aiInteractiveEnabled?: boolean;
  isVideoToolEnabled?: (t: VideoTool) => boolean;
  videoKeypointNodeCount?: number;
  threeDMode?: boolean;
  multimodalSurface?: MultimodalActiveSurface;
  threeDTool?: ThreeDTool;
  onSetThreeDTool?: (t: ThreeDTool) => void;
  sceneMode?: boolean;
  sceneTemporalScope?: SceneTemporalScope;
  onSetSceneTemporalScope?: (scope: SceneTemporalScope) => void;
  toolHotkeys?: Record<string, { label: string; alt?: string; aria?: string } | null>;
  interactivePresets?: readonly ProjectInteractivePreset[];
  activeInteractivePreset?: ActiveInteractivePreset | null;
  presetHotkeys?: Readonly<Record<string, string>>;
  onSelectInteractivePreset?: (backendId: string, modeId: string) => void;
  onExitInteractivePreset?: () => void;
}

interface ToolDescriptor {
  desc: string;
  altDigit?: number;
}

function imageToolIcon(id: ToolId): IconName {
  return ALL_TOOLS.find((tool) => tool.id === id)?.icon ?? "cursor";
}

const TOOL_DESCRIPTORS: Record<ToolId, ToolDescriptor> = {
  select: { desc: "点选 / 移动已有标注与预标注 · ESC 回退到它", altDigit: 4 },
  box: { desc: "拖鼠标画矩形框", altDigit: 1 },
  "rotated-box": { desc: "拖框 → 顶部手柄旋转 (OBB)" },
  polygon: { desc: "逐点画多边形 (Enter 闭合)", altDigit: 2 },
  polyline: { desc: "逐点画折线 (Enter 结束, 不闭合)" },
  keypoint: { desc: "依次落关键点 · Alt=遮挡, 右键=跳过" },
  mask: { desc: "Mask 笔刷 · B/E 切模式, 滚轮调半径, Enter 执行当前阶段主动作" },
  "smart-point": { desc: "单击 = 正向点；Alt+点 = 负向点", altDigit: 3 },
  "smart-box": { desc: "拖框作为 SAM 提示" },
  "smart-scribble": { desc: "在选中 Mask 上画正向笔迹；Alt = 负向笔迹" },
  "text-prompt": { desc: "文本召回 (右侧 AI 面板输入)" },
  exemplar: { desc: "拖框示例 → 全图相似实例 (SAM 3)" },
  "magic-box": { desc: "Magic Box · 粗框 → SAM 收紧 → 落 bbox" },
  hand: { desc: "拖拽平移画布", altDigit: 4 },
  canvas: { desc: "评论批注 (内部, 不展示)" },
};

const VIDEO_TOOLS: Array<{
  id: VideoTool;
  label: string;
  icon: IconName;
  desc: string;
  hotkey?: string;
  altDigit?: number;
  group: "select" | "frame" | "sam" | "track";
  requiredPrompt?: string;
}> = [
  {
    id: "select",
    hotkey: "V",
    label: "选择",
    icon: "cursor",
    desc: "点选 / 移动已有视频标注",
    altDigit: 3,
    group: "select",
  },
  {
    id: "box",
    hotkey: "B",
    label: "矩形框",
    icon: "rect",
    desc: "当前帧独立矩形框",
    altDigit: 1,
    group: "frame",
  },
  {
    id: "rotated-box",
    hotkey: "W",
    label: "旋转框",
    icon: imageToolIcon("rotated-box"),
    desc: "当前帧旋转框 · 拖框后用顶部手柄旋转",
    group: "frame",
  },
  {
    id: "keypoint",
    hotkey: "F",
    label: "关键点",
    icon: imageToolIcon("keypoint"),
    desc: "按骨骼模板依次落点 · Alt 遮挡 · 右键跳过",
    group: "frame",
  },
  {
    id: "polygon",
    hotkey: "P",
    label: "多边形",
    icon: imageToolIcon("polygon"),
    desc: "点击落点画当前帧多边形 · Enter/双击闭合",
    group: "frame",
  },
  {
    id: "polyline",
    label: "折线",
    icon: imageToolIcon("polyline"),
    desc: "点击落点画当前帧折线 · Enter/双击结束",
    group: "frame",
  },
  {
    id: "smart-point",
    hotkey: "S",
    label: "智能点",
    icon: imageToolIcon("smart-point"),
    desc: "点选目标 · SAM 分割当前帧 · Alt 负点",
    group: "sam",
    requiredPrompt: "point",
  },
  {
    id: "smart-box",
    hotkey: "D",
    label: "智能框",
    icon: imageToolIcon("smart-box"),
    desc: "框选目标 · SAM 分割当前帧；选中当前帧待决 AI 候选时 D 为忽略",
    group: "sam",
    requiredPrompt: "interactive_box",
  },
  {
    id: "exemplar",
    hotkey: "E",
    label: "示例框",
    icon: imageToolIcon("exemplar"),
    desc: "框一个例子 · 找出画面里所有同类 · Alt 框排误检",
    group: "sam",
    requiredPrompt: "exemplar",
  },
  {
    id: "magic-box",
    hotkey: "G",
    label: "Magic Box",
    icon: imageToolIcon("magic-box"),
    desc: "粗框 → SAM 收紧 → 落矩形框",
    group: "sam",
    requiredPrompt: "interactive_box",
  },
  {
    id: "track",
    hotkey: "T",
    label: "矩形框轨迹",
    icon: "galleryHorizontalEnd",
    desc: "跨帧矩形框轨迹",
    altDigit: 2,
    group: "track",
  },
  {
    id: "polygon-track",
    label: "多边形轨迹",
    icon: "polygonTrack",
    desc: "点击落点画多边形轨迹 · Enter/双击闭合",
    group: "track",
  },
  {
    id: "polyline-track",
    label: "折线轨迹",
    icon: "polylineTrack",
    desc: "点击落点画折线轨迹 · Enter/双击结束",
    group: "track",
  },
  {
    id: "mask-track",
    label: "Mask 轨迹",
    icon: "maskTrack",
    desc: "绘制或编辑跨帧 Mask 轨迹关键帧",
    group: "track",
  },
  {
    id: "mask",
    hotkey: "M",
    label: "单帧 Mask",
    icon: imageToolIcon("mask"),
    desc: "在当前帧绘制或编辑逐像素 Mask",
    group: "frame",
  },
];

export function videoToolMeta(tool: VideoTool): { label: string; icon: IconName } {
  const found = VIDEO_TOOLS.find((entry) => entry.id === tool);
  return found ? { label: found.label, icon: found.icon } : { label: "选择", icon: "cursor" };
}

const THREE_D_TOOLS: Array<{
  id: ThreeDTool;
  hotkey: string;
  label: string;
  icon: WorkbenchToolIconId | "cursor";
  desc: string;
}> = [
  {
    id: "select",
    hotkey: "V",
    label: "选择",
    icon: "cursor",
    desc: "点选 3D 框 · G/R/T 平移旋转缩放 · Alt+方向键微调 · Shift+F 翻转朝向",
  },
  {
    id: "box",
    hotkey: "B",
    label: "连续建框",
    icon: "3d-box",
    desc: "单击按类别尺寸模板放框 · 拖框自动拟合 · 中键绕框旋转 · 完成后待命",
  },
  {
    id: "point-mask",
    hotkey: "P",
    label: "分割",
    icon: "3d-point-mask",
    desc: "矩形/套索/多边形框选点云生成 3D 分割 · Alt 扣减选区",
  },
  {
    id: "measure",
    hotkey: "M",
    label: "测量",
    icon: "3d-measure",
    desc: "吸附点云测量三维距离、水平距离与高差 · Enter 完成",
  },
];

function unitForThreeDTool(tool: ThreeDTool): string | null {
  if (tool === "box") return "lidar_box_3d";
  if (tool === "point-mask") return "point_mask_3d";
  return null;
}

const cn = (...parts: Array<string | false | null | undefined>) => parts.filter(Boolean).join(" ");

export interface DockTool extends ToolDockEntry {
  kind: "tool";
  label: string;
  icon: IconName;
  glyph: WorkbenchToolIconId | null;
  description: string;
  hotkey?: string;
  ariaKeyShortcuts?: string;
  disabledReason?: string;
  testId: string;
  onSelect: () => void;
}

export interface DockPresetMenuItem extends ToolDockEntry {
  kind: "preset-menu";
  id: "tool-dock-presets";
}

export type DockItem = DockTool | DockPresetMenuItem;

const ToolDockMenu = lazy(() => import("./ToolDockMenu"));
const ToolDockPresetMenu = lazy(() => import("./ToolDockPresetMenu"));

function resolveDockAccentGroup(group: DockTool["group"]): WorkbenchToolAccentGroup {
  if (group === "ai" || group === "sam") return "ai";
  if (group === "track") return "track";
  return "draw";
}

function DockToolButton({
  tool,
  active,
  video,
}: {
  tool: DockTool;
  active: boolean;
  video: boolean;
}) {
  const [hovered, setHovered] = useState(false);
  const button = (
    <button
      type="button"
      onClick={() => {
        if (!tool.disabledReason) tool.onSelect();
      }}
      onMouseEnter={() => {
        if (!tool.disabledReason) setHovered(true);
      }}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => {
        if (!tool.disabledReason) setHovered(true);
      }}
      onBlur={() => setHovered(false)}
      aria-label={tool.label}
      aria-pressed={active}
      aria-keyshortcuts={tool.disabledReason ? undefined : tool.ariaKeyShortcuts}
      aria-disabled={!!tool.disabledReason || undefined}
      disabled={!!tool.disabledReason}
      data-testid={tool.testId}
      data-tool-dock-entry={tool.disabledReason ? undefined : tool.id}
      data-workbench-video-tool-command={video ? "" : undefined}
      className={cn(
        TOOL_BTN_CLASS,
        active ? TOOL_BTN_ACTIVE : cn(TOOL_BTN_IDLE, !tool.disabledReason && TOOL_BTN_HOVER),
        tool.disabledReason && TOOL_BTN_DISABLED,
      )}
    >
      {tool.glyph ? (
        <WorkbenchToolIcon
          id={tool.glyph}
          group={resolveDockAccentGroup(tool.group)}
          size={18}
          active={active}
          hovered={hovered}
        />
      ) : (
        <Icon name={tool.icon} size={17} />
      )}
      {tool.hotkey?.length === 1 && (
        <span aria-hidden className={cn(HOTKEY_BADGE_CLASS, active && HOTKEY_BADGE_ACTIVE)}>
          {tool.hotkey}
        </span>
      )}
    </button>
  );
  return (
    <Tooltip
      name={tool.label}
      desc={tool.disabledReason ?? tool.description}
      hotkey={tool.hotkey}
      side="right"
      delay={250}
    >
      {tool.disabledReason ? (
        <span
          role="group"
          aria-label={tool.label}
          tabIndex={0}
          data-tool-dock-entry={tool.id}
          data-workbench-video-tool-command={video ? "" : undefined}
          className="inline-flex shrink-0 cursor-not-allowed rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          {button}
        </span>
      ) : (
        button
      )}
    </Tooltip>
  );
}

function ThreeDToolButton({
  tool,
  active,
  onSelect,
}: {
  tool: (typeof THREE_D_TOOLS)[number];
  active: boolean;
  onSelect: () => void;
}) {
  const [hovered, setHovered] = useState(false);
  return (
    <Tooltip name={tool.label} desc={tool.desc} hotkey={tool.hotkey} side="right" delay={250}>
      <button
        type="button"
        onClick={onSelect}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onFocus={() => setHovered(true)}
        onBlur={() => setHovered(false)}
        aria-label={tool.label}
        aria-pressed={active}
        data-testid={`three-d-tool-btn-${tool.id}`}
        className={cn(TOOL_BTN_CLASS, active ? TOOL_BTN_ACTIVE : cn(TOOL_BTN_IDLE, TOOL_BTN_HOVER))}
      >
        {tool.icon !== "cursor" ? (
          <WorkbenchToolIcon
            id={tool.icon}
            group="threed"
            size={18}
            active={active}
            hovered={hovered}
          />
        ) : (
          <Icon name={tool.icon} size={17} />
        )}
        <span aria-hidden className={cn(HOTKEY_BADGE_CLASS, active && HOTKEY_BADGE_ACTIVE)}>
          {tool.hotkey}
        </span>
      </button>
    </Tooltip>
  );
}

const IMAGE_TOOL_COMMAND: Partial<Record<ToolId, string>> = {
  select: "image.tool.select",
  box: "image.tool.box",
  "rotated-box": "image.tool.rotatedBox",
  polygon: "image.tool.polygon",
  polyline: "image.tool.polyline",
  keypoint: "image.tool.keypoint",
  mask: "image.tool.mask",
  "magic-box": "image.tool.magicBox",
};

const VIDEO_TOOL_COMMAND: Partial<Record<VideoTool, string>> = {
  select: "video.tool.select",
  box: "video.tool.box",
  "rotated-box": "video.tool.rotatedBox",
  keypoint: "video.tool.keypoint",
  polygon: "video.tool.polygon",
  "smart-point": "video.tool.smartPoint",
  "smart-box": "video.tool.smartBox",
  exemplar: "video.tool.exemplar",
  "magic-box": "video.tool.magicBox",
  track: "video.tool.track",
  mask: "video.tool.mask",
};

type OverflowMenuState =
  | { phase: "closed" }
  | { phase: "open"; initialFocus: "first" | "last" }
  | { phase: "closing"; initialFocus: "first" | "last" };

function AdaptiveToolDock({
  tools,
  activeId,
  video = false,
  interactivePresets,
  activeInteractivePreset,
  presetHotkeys,
  onSelectInteractivePreset,
  onExitInteractivePreset,
}: {
  tools: DockItem[];
  activeId: string;
  video?: boolean;
  interactivePresets?: readonly ProjectInteractivePreset[];
  activeInteractivePreset?: ActiveInteractivePreset | null;
  presetHotkeys?: Readonly<Record<string, string>>;
  onSelectInteractivePreset?: (backendId: string, modeId: string) => void;
  onExitInteractivePreset?: () => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const presetTriggerRef = useRef<HTMLButtonElement>(null);
  const panelMounted = useRef(false);
  const presetPanelMounted = useRef(false);
  const lastFocusedId = useRef<string | null>(null);
  const [menuState, setMenuState] = useState<OverflowMenuState>({ phase: "closed" });
  const [presetMenuState, setPresetMenuState] = useState<OverflowMenuState>({ phase: "closed" });
  const [presetHovered, setPresetHovered] = useState(false);
  const menuOpen = menuState.phase === "open";
  const presetMenuOpen = presetMenuState.phase === "open";
  const menuId = useId();
  const presetMenuId = useId();

  const cancelPendingMenu = useCallback(() => {
    setMenuState({ phase: "closed" });
  }, []);

  const requestCloseMenu = useCallback(() => {
    setMenuState((prev) => {
      if (prev.phase !== "open") return prev;
      return panelMounted.current
        ? { phase: "closing", initialFocus: prev.initialFocus }
        : { phase: "closed" };
    });
  }, []);

  const finishCloseMenu = useCallback(() => {
    setMenuState((prev) => (prev.phase === "closing" ? { phase: "closed" } : prev));
  }, []);

  const handlePanelMountedChange = useCallback((mounted: boolean) => {
    panelMounted.current = mounted;
  }, []);

  const cancelPendingPresetMenu = useCallback(() => {
    setPresetMenuState({ phase: "closed" });
  }, []);

  const requestClosePresetMenu = useCallback(() => {
    setPresetMenuState((prev) => {
      if (prev.phase !== "open") return prev;
      return presetPanelMounted.current
        ? { phase: "closing", initialFocus: prev.initialFocus }
        : { phase: "closed" };
    });
  }, []);

  const finishClosePresetMenu = useCallback(() => {
    setPresetMenuState((prev) => (prev.phase === "closing" ? { phase: "closed" } : prev));
  }, []);

  const handlePresetPanelMountedChange = useCallback((mounted: boolean) => {
    presetPanelMounted.current = mounted;
  }, []);
  const [geometry, setGeometry] = useState<{ height: number; metrics: ToolDockMetrics } | null>(
    null,
  );
  const allocation = geometry
    ? splitToolDock(tools, activeId, geometry.height, video, geometry.metrics)
    : { visibleIds: tools.map((tool) => tool.id), overflowIds: [], scroll: false };
  const visibleTools = tools.filter((tool) => allocation.visibleIds.includes(tool.id));
  const overflowTools = tools.filter((tool) => allocation.overflowIds.includes(tool.id));
  const signature = `${tools.map((tool) => tool.id).join("|")}:${allocation.visibleIds.join("|")}`;
  const previousSignature = useRef(signature);

  useLayoutEffect(() => {
    const root = rootRef.current;
    const measure = measureRef.current;
    if (!root || !measure) return;
    const outerHeight = (selector: string) => {
      const node = measure.querySelector<HTMLElement>(selector)!;
      const style = getComputedStyle(node);
      return (
        node.getBoundingClientRect().height +
        (parseFloat(style.marginTop) || 0) +
        (parseFloat(style.marginBottom) || 0)
      );
    };
    const update = () => {
      const style = getComputedStyle(root);
      const next = {
        height: root.getBoundingClientRect().height,
        metrics: {
          button: outerHeight('[data-dock-measure="button"]'),
          divider: outerHeight('[data-dock-measure="divider"]'),
          sectionLabel: outerHeight('[data-dock-measure="section"]'),
          subsectionLabel: outerHeight('[data-dock-measure="subsection"]'),
          gap: parseFloat(style.rowGap) || 0,
          padding: (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0),
        },
      };
      setGeometry((previous) =>
        JSON.stringify(previous) === JSON.stringify(next) ? previous : next,
      );
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(root);
    [...measure.children].forEach((child) => observer.observe(child));
    return () => observer.disconnect();
  }, []);

  const restoreFocus = () => {
    const fallback =
      rootRef.current?.querySelector<HTMLElement>(`[data-tool-dock-entry="${activeId}"]`) ??
      rootRef.current?.querySelector<HTMLElement>('[data-tool-dock-entry="select"]');
    (moreRef.current ?? fallback)?.focus({ preventScroll: true });
  };
  useLayoutEffect(() => {
    if (signature === previousSignature.current) return;
    previousSignature.current = signature;
    const presetVisible = allocation.visibleIds.includes("tool-dock-presets");
    if (!presetVisible && presetMenuState.phase !== "closed") {
      setPresetMenuState({ phase: "closed" });
    }
    if (menuOpen) {
      setMenuState({ phase: "closed" });
      restoreFocus();
    } else {
      if (menuState.phase === "closing") setMenuState({ phase: "closed" });
      if (
        lastFocusedId.current &&
        !(lastFocusedId.current === "more"
          ? overflowTools.length > 0
          : allocation.visibleIds.includes(lastFocusedId.current))
      ) {
        restoreFocus();
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature]);

  const presets = interactivePresets ?? [];
  const activePresetHotkey = activeInteractivePreset
    ? presetHotkeys?.[activeInteractivePreset.key]
    : undefined;

  const renderTool = (item: DockItem) => {
    if (item.kind === "preset-menu") {
      const isPresetActive = activeId === item.id && activeInteractivePreset != null;
      const presetTooltipName = activeInteractivePreset
        ? `AI 预设 · ${activeInteractivePreset.mode.label}`
        : "AI 预设";
      const presetTooltipDesc = activeInteractivePreset
        ? (activeInteractivePreset.mode.description ??
          `${activeInteractivePreset.backendName} · 点击切换或重置预设`)
        : "选择后端声明的交互式分割预设";
      return (
        <Fragment key={item.id}>
          <Tooltip
            name={presetTooltipName}
            desc={presetTooltipDesc}
            hotkey={activePresetHotkey}
            side="right"
            delay={250}
          >
            <button
              ref={presetTriggerRef}
              type="button"
              aria-label={presetTooltipName}
              aria-haspopup="menu"
              aria-expanded={presetMenuOpen}
              aria-controls={presetMenuOpen ? presetMenuId : undefined}
              data-testid="tool-dock-presets"
              data-workbench-tool-menu-trigger
              data-tool-dock-entry="tool-dock-presets"
              data-workbench-video-tool-command={video ? "" : undefined}
              className={cn(
                TOOL_BTN_CLASS,
                isPresetActive ? TOOL_BTN_ACTIVE : cn(TOOL_BTN_IDLE, TOOL_BTN_HOVER),
              )}
              onMouseEnter={() => setPresetHovered(true)}
              onMouseLeave={() => setPresetHovered(false)}
              onFocus={() => setPresetHovered(true)}
              onBlur={() => setPresetHovered(false)}
              onClick={() => {
                if (menuOpen) requestCloseMenu();
                if (presetMenuOpen) requestClosePresetMenu();
                else setPresetMenuState({ phase: "open", initialFocus: "first" });
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                  event.preventDefault();
                  if (menuOpen) requestCloseMenu();
                  setPresetMenuState({
                    phase: "open",
                    initialFocus: event.key === "ArrowUp" ? "last" : "first",
                  });
                }
              }}
            >
              {activeInteractivePreset ? (
                <InteractivePresetIcon
                  icon={activeInteractivePreset.mode.icon}
                  fallbackToolId={activeInteractivePreset.toolId}
                  group="ai"
                  size={18}
                  active={isPresetActive}
                  hovered={presetHovered}
                />
              ) : (
                <Icon name="sparkles" size={17} />
              )}
              <span
                aria-hidden="true"
                className="pointer-events-none absolute bottom-1 right-1 size-1.5 rounded-full bg-current opacity-60"
              />
            </button>
          </Tooltip>
          {presetMenuState.phase !== "closed" &&
            presets.length > 0 &&
            onSelectInteractivePreset && (
              <DeferredPopup cancel={cancelPendingPresetMenu} trigger={presetTriggerRef.current}>
                <ToolDockPresetMenu
                  id={presetMenuId}
                  trigger={presetTriggerRef.current}
                  open={presetMenuOpen}
                  initialFocus={presetMenuState.initialFocus}
                  presets={presets}
                  activePreset={activeInteractivePreset ?? null}
                  presetHotkeys={presetHotkeys}
                  video={video}
                  onSelectPreset={onSelectInteractivePreset}
                  onExitPreset={onExitInteractivePreset}
                  onClose={requestClosePresetMenu}
                  onCloseComplete={finishClosePresetMenu}
                  onMountedChange={handlePresetPanelMountedChange}
                />
              </DeferredPopup>
            )}
        </Fragment>
      );
    }
    return <DockToolButton key={item.id} tool={item} active={item.id === activeId} video={video} />;
  };
  const frames = visibleTools.filter((tool) => tool.group === "frame");
  const sam = visibleTools.filter((tool) => tool.group === "sam");
  const tracks = visibleTools.filter((tool) => tool.group === "track");

  return (
    <div
      ref={rootRef}
      data-testid="tool-dock"
      data-tool-dock-scroll={allocation.scroll || undefined}
      className={cn(
        ROOT_CLASS,
        "h-full min-h-0 shrink-0 overflow-x-hidden",
        allocation.scroll ? "overflow-y-auto [scrollbar-width:none]" : "overflow-y-hidden",
      )}
      onFocusCapture={(event) => {
        lastFocusedId.current =
          (event.target as HTMLElement).closest<HTMLElement>("[data-tool-dock-entry]")?.dataset
            .toolDockEntry ?? null;
      }}
      onBlurCapture={(event) => {
        if (!event.relatedTarget || !event.currentTarget.contains(event.relatedTarget))
          lastFocusedId.current = null;
      }}
    >
      <div
        ref={measureRef}
        aria-hidden
        className="pointer-events-none invisible absolute left-0 top-0 flex flex-col items-center"
      >
        <span data-dock-measure="button" className={TOOL_BTN_CLASS} />
        <span data-dock-measure="divider" className={DIVIDER_CLASS} />
        <span data-dock-measure="section" className={VIDEO_SECTION_LABEL_CLASS}>
          单帧
        </span>
        <span data-dock-measure="subsection" className={VIDEO_SUBSECTION_LABEL_CLASS}>
          SAM
        </span>
      </div>
      {video ? (
        <>
          {visibleTools.filter((tool) => tool.group === "select").map(renderTool)}
          {(frames.length > 0 || sam.length > 0) && (
            <>
              <div aria-hidden className={DIVIDER_CLASS} />
              <div role="group" aria-label="单帧工具" className={VIDEO_SECTION_CLASS}>
                <span aria-hidden className={VIDEO_SECTION_LABEL_CLASS}>
                  单帧
                </span>
                {frames.map(renderTool)}
                {sam.length > 0 && (
                  <div role="group" aria-label="SAM 工具" className={VIDEO_SECTION_CLASS}>
                    <span aria-hidden className={VIDEO_SUBSECTION_LABEL_CLASS}>
                      SAM
                    </span>
                    {sam.map(renderTool)}
                  </div>
                )}
              </div>
            </>
          )}
          {tracks.length > 0 && (
            <>
              <div aria-hidden className={DIVIDER_CLASS} />
              <div role="group" aria-label="轨迹工具" className={VIDEO_SECTION_CLASS}>
                <span aria-hidden className={VIDEO_SECTION_LABEL_CLASS}>
                  轨迹
                </span>
                {tracks.map(renderTool)}
              </div>
            </>
          )}
        </>
      ) : (
        visibleTools.map((tool, index) => (
          <Fragment key={tool.id}>
            {index > 0 && visibleTools[index - 1].group !== tool.group && (
              <div aria-hidden className={DIVIDER_CLASS} />
            )}
            {renderTool(tool)}
          </Fragment>
        ))
      )}
      {overflowTools.length > 0 && (
        <>
          <button
            ref={moreRef}
            type="button"
            aria-label="更多工具"
            title="更多工具"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-controls={menuOpen ? menuId : undefined}
            data-testid="tool-dock-more"
            data-workbench-tool-menu-trigger
            data-workbench-video-tool-command={video ? "" : undefined}
            data-tool-dock-entry="more"
            className={cn(TOOL_BTN_CLASS, TOOL_BTN_IDLE, TOOL_BTN_HOVER)}
            onClick={() => {
              if (presetMenuOpen) requestClosePresetMenu();
              if (menuOpen) requestCloseMenu();
              else setMenuState({ phase: "open", initialFocus: "first" });
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                event.preventDefault();
                if (presetMenuOpen) requestClosePresetMenu();
                setMenuState({
                  phase: "open",
                  initialFocus: event.key === "ArrowUp" ? "last" : "first",
                });
              }
            }}
          >
            <Icon name="more" size={17} />
          </button>
          {menuState.phase !== "closed" && (
            <DeferredPopup cancel={cancelPendingMenu} trigger={moreRef.current}>
              <ToolDockMenu
                id={menuId}
                trigger={moreRef.current}
                open={menuOpen}
                initialFocus={menuState.initialFocus}
                tools={overflowTools}
                activeId={activeId}
                video={video}
                interactivePresets={presets}
                activeInteractivePreset={activeInteractivePreset}
                presetHotkeys={presetHotkeys}
                onSelectInteractivePreset={onSelectInteractivePreset}
                onExitInteractivePreset={onExitInteractivePreset}
                onClose={requestCloseMenu}
                onCloseComplete={finishCloseMenu}
                onMountedChange={handlePanelMountedChange}
              />
            </DeferredPopup>
          )}
        </>
      )}
    </div>
  );
}

export function ToolDock({
  tool,
  onSetTool,
  videoTool = "select",
  onSetVideoTool,
  videoToolScope,
  onSetVideoToolScope,
  isPromptSupported,
  toolDisabledReasons,
  capabilitiesLoading = false,
  reviewMode = false,
  videoMode = false,
  enabledToolUnits = null,
  aiInteractiveEnabled,
  isVideoToolEnabled,
  videoKeypointNodeCount = 0,
  threeDMode = false,
  multimodalSurface = "3d",
  threeDTool = "select",
  onSetThreeDTool,
  sceneMode = false,
  sceneTemporalScope,
  onSetSceneTemporalScope,
  toolHotkeys,
  interactivePresets,
  activeInteractivePreset,
  presetHotkeys,
  onSelectInteractivePreset,
  onExitInteractivePreset,
}: ToolDockProps) {
  const effectiveHotkey = (
    commandId: string | undefined,
  ): { label: string; alt?: string; aria?: string } | null => {
    if (!commandId) return null;
    if (!toolHotkeys || !Object.prototype.hasOwnProperty.call(toolHotkeys, commandId)) return null;
    return toolHotkeys[commandId] ?? { label: "" };
  };
  if (threeDMode && multimodalSurface === "3d") {
    const scope: SceneTemporalScope = sceneTemporalScope ?? "track";
    const visibleThreeDTools = THREE_D_TOOLS.filter((t) => {
      const unit = unitForThreeDTool(t.id);
      if (unit && enabledToolUnits && !enabledToolUnits.has(unit)) return false;
      if (sceneMode && !reviewMode && onSetSceneTemporalScope && scope === "track") {
        return t.id === "select" || t.id === "box";
      }
      return true;
    }).map((t) => {
      if (t.id === "box" && sceneMode && !reviewMode) {
        return scope === "track"
          ? {
              ...t,
              label: "3D 框轨迹",
              icon: "3d-box-track" as const,
              desc: onSetSceneTemporalScope
                ? "自动创建或粘附当前 3D 轨迹 · Alt+T 切换单帧/轨迹"
                : "自动创建或粘附当前 3D 轨迹",
            }
          : {
              ...t,
              label: "3D 框（单帧）",
              desc: "仅在当前帧建 3D 框（不建轨迹，可后续延续）· Alt+T 切换单帧/轨迹",
            };
      }
      return t;
    });
    const dockBody = (
      <div
        className={cn(
          ROOT_CLASS,
          sceneMode && !reviewMode && onSetSceneTemporalScope && "flex-1 border-r-0",
        )}
      >
        {visibleThreeDTools.map((t) => (
          <ThreeDToolButton
            key={t.id}
            tool={t}
            active={threeDTool === t.id}
            onSelect={() => onSetThreeDTool?.(t.id)}
          />
        ))}
      </div>
    );
    if (!sceneMode || reviewMode || !onSetSceneTemporalScope) {
      return dockBody;
    }
    return (
      <div className="flex h-full min-h-0 shrink-0 flex-col border-r border-border bg-card">
        <SegmentedControl
          orientation="vertical"
          value={scope}
          onValueChange={(next) => {
            if (next !== null) onSetSceneTemporalScope(next);
          }}
          aria-label="3D 场景作用范围"
          data-testid="scene-tool-scope"
          data-scope={scope}
          className={cn(SCOPE_SWITCH_CLASS, "mx-auto mt-2")}
        >
          {(["frame", "track"] as const).map((targetScope) => (
            <SegmentedControlItem
              key={targetScope}
              value={targetScope}
              aria-label={targetScope === "frame" ? "单帧范围" : "轨迹范围"}
              className="h-7 w-9 px-1"
            >
              {targetScope === "frame" ? "单帧" : "轨迹"}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
        {dockBody}
      </div>
    );
  }
  if (videoMode) {
    const scope = videoToolScope ?? videoToolScopeForTool(videoTool) ?? "frame";
    const visibleVideoTools = VIDEO_TOOLS.filter((t) => {
      if (t.id === "select") return true;
      if (t.requiredPrompt && aiInteractiveEnabled === false) return false;
      if (!isVideoToolEnabled) return true;
      return isVideoToolEnabled(t.id);
    });
    const orderedTools = (["select", "frame", "sam", "track"] as const).flatMap((group) =>
      visibleVideoTools.filter((tool) => tool.group === group),
    );
    const tools: DockTool[] = orderedTools.map((t) => {
      const supported =
        !t.requiredPrompt || !isPromptSupported || isPromptSupported(t.requiredPrompt);
      const disabledReason =
        t.id === "keypoint" && videoKeypointNodeCount <= 0
          ? "请先在项目设置中配置关键点骨骼"
          : t.requiredPrompt && capabilitiesLoading
            ? "正在协商后端能力…"
            : !supported
              ? "当前后端不支持此交互模式"
              : undefined;
      return {
        kind: "tool",
        id: t.id,
        group: t.group,
        label: t.label,
        icon: t.icon,
        glyph: isWorkbenchToolIconId(t.id) ? t.id : null,
        hotkey: effectiveHotkey(VIDEO_TOOL_COMMAND[t.id])?.label ?? t.hotkey,
        ariaKeyShortcuts: (() => {
          const h = effectiveHotkey(VIDEO_TOOL_COMMAND[t.id]);
          if (h) return h.aria;
          return t.hotkey ? t.hotkey.toUpperCase() : undefined;
        })(),
        description: (() => {
          const h = effectiveHotkey(VIDEO_TOOL_COMMAND[t.id]);
          if (h?.alt) return `${t.desc} · 备用 ${h.alt}`;
          return !h && t.altDigit ? `${t.desc} · 备用 Alt+${t.altDigit}` : t.desc;
        })(),
        disabledReason,
        testId: `video-tool-btn-${t.id}`,
        onSelect: () => onSetVideoTool?.(t.id),
      };
    });
    const scopedTools = tools.filter(
      (tool) => tool.id === "select" || videoToolScopeForTool(tool.id as VideoTool) === scope,
    );
    const showVideoPresets =
      !reviewMode &&
      scope === "frame" &&
      aiInteractiveEnabled !== false &&
      (interactivePresets?.length ?? 0) > 0 &&
      Boolean(onSelectInteractivePreset);
    const videoDockTools: DockItem[] = showVideoPresets
      ? [...scopedTools, { kind: "preset-menu", id: "tool-dock-presets", group: "sam" }]
      : scopedTools;
    const videoActiveId =
      showVideoPresets && activeInteractivePreset ? "tool-dock-presets" : videoTool;
    return (
      <div className="flex h-full min-h-0 shrink-0 flex-col">
        <SegmentedControl
          orientation="vertical"
          value={scope}
          onValueChange={(next) => {
            if (next !== null) onSetVideoToolScope?.(next);
          }}
          disabled={!onSetVideoToolScope}
          aria-label="视频作用范围"
          data-testid="video-tool-scope"
          data-scope={scope}
          className={cn(SCOPE_SWITCH_CLASS, "mx-auto")}
        >
          {(["frame", "track"] as const).map((targetScope) => (
            <SegmentedControlItem
              key={targetScope}
              value={targetScope}
              aria-label={targetScope === "frame" ? "单帧范围" : "轨迹范围"}
              data-workbench-video-tool-command
              className="h-7 w-9 px-1"
            >
              {targetScope === "frame" ? "单帧" : "轨迹"}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
        <div className="min-h-0 flex-1">
          <AdaptiveToolDock
            tools={videoDockTools}
            activeId={videoActiveId}
            video
            interactivePresets={interactivePresets}
            activeInteractivePreset={activeInteractivePreset}
            presetHotkeys={presetHotkeys}
            onSelectInteractivePreset={onSelectInteractivePreset}
            onExitInteractivePreset={onExitInteractivePreset}
          />
        </div>
      </div>
    );
  }

  const camera2DMode = threeDMode && multimodalSurface === "camera-2d";
  const imageSceneScope: SceneTemporalScope =
    sceneMode && !reviewMode ? (sceneTemporalScope ?? "frame") : "frame";
  const visibleTools = reviewMode
    ? ALL_TOOLS.filter((t) => t.id === "select")
    : ALL_TOOLS.filter((t) => {
        if (t.id === "select") return true;
        if (camera2DMode) {
          if (!CAMERA_2D_VECTOR_TOOLS.has(t.id)) return false;
          if (imageSceneScope === "track" && !SCENE_TRACK_IMAGE_TOOLS.has(t.id)) {
            return false;
          }
          if (!enabledToolUnits) return true;
          return enabledToolUnits.has(toolUnitForTool(t.id));
        }
        if (sceneMode && imageSceneScope === "track" && !SCENE_TRACK_IMAGE_TOOLS.has(t.id)) {
          return false;
        }
        if (t.requiredPrompt && aiInteractiveEnabled === false) return false;
        if (!enabledToolUnits) return true;
        return enabledToolUnits.has(toolUnitForTool(t.id));
      });

  const isAITool = (t: CanvasTool) => !!t.requiredPrompt;
  const groupOf = (t: CanvasTool): "select" | "draw" | "ai" | "view" | "track" => {
    if (t.id === "select") return "select";
    if (t.id === "hand") return "view";
    if (isAITool(t)) return "ai";
    if (sceneMode && imageSceneScope === "track") return "track";
    return "draw";
  };

  const trackLabelForImageTool = (t: CanvasTool): string => {
    if (!sceneMode || imageSceneScope !== "track") return t.label;
    if (t.id === "box") return "矩形框轨迹";
    if (t.id === "rotated-box") return "旋转框轨迹";
    if (t.id === "polygon") return "多边形轨迹";
    if (t.id === "keypoint") return "关键点轨迹";
    return t.label;
  };

  const tools: DockTool[] = visibleTools.map((t) => {
    const descriptor = TOOL_DESCRIPTORS[t.id];
    const baseDesc = descriptor?.desc ?? "";
    const group = groupOf(t);
    const desc =
      group === "track"
        ? `${baseDesc} · 创建或粘附场景轨迹${onSetSceneTemporalScope ? "，Alt+T 切换单帧/轨迹" : ""}`
        : baseDesc;
    const supported =
      !t.requiredPrompt || !isPromptSupported || isPromptSupported(t.requiredPrompt);
    const disabledReason =
      toolDisabledReasons?.[t.id] ??
      (t.requiredPrompt && capabilitiesLoading
        ? "正在协商后端能力…"
        : !supported
          ? "当前后端不支持此交互模式"
          : undefined);
    const h = effectiveHotkey(IMAGE_TOOL_COMMAND[t.id]);
    return {
      kind: "tool",
      id: t.id,
      group,
      label: trackLabelForImageTool(t),
      icon: t.icon as IconName,
      glyph:
        camera2DMode && group === "track"
          ? cameraTrackIconId(t.id)
          : isWorkbenchToolIconId(t.id)
            ? t.id
            : null,
      hotkey: h ? h.label : t.hotkey.toUpperCase(),
      ariaKeyShortcuts: h ? h.aria : t.hotkey ? t.hotkey.toUpperCase() : undefined,
      description: h?.alt
        ? `${desc} · 备用 ${h.alt}`
        : !h && descriptor?.altDigit
          ? `${desc} · 备用 Alt+${descriptor.altDigit}`
          : desc,
      disabledReason,
      testId: `tool-btn-${t.id}`,
      onSelect: () => onSetTool(t.id),
    };
  });
  const showImagePresets =
    !reviewMode &&
    !camera2DMode &&
    imageSceneScope === "frame" &&
    aiInteractiveEnabled !== false &&
    (interactivePresets?.length ?? 0) > 0 &&
    Boolean(onSelectInteractivePreset);
  const imageDockTools: DockItem[] = showImagePresets
    ? (() => {
        const presetEntry: DockPresetMenuItem = {
          kind: "preset-menu",
          id: "tool-dock-presets",
          group: "ai",
        };
        let lastAiIndex = -1;
        tools.forEach((entry, idx) => {
          if (entry.group === "ai") lastAiIndex = idx;
        });
        if (lastAiIndex >= 0) {
          return [...tools.slice(0, lastAiIndex + 1), presetEntry, ...tools.slice(lastAiIndex + 1)];
        }
        return [...tools, presetEntry];
      })()
    : tools;
  const imageActiveId = showImagePresets && activeInteractivePreset ? "tool-dock-presets" : tool;
  if (sceneMode && !reviewMode && onSetSceneTemporalScope) {
    return (
      <div className="flex h-full min-h-0 shrink-0 flex-col">
        <div className="flex shrink-0 justify-center border-r border-border bg-card pt-2">
          <SegmentedControl
            orientation="vertical"
            value={imageSceneScope}
            onValueChange={(next) => {
              if (next !== null) onSetSceneTemporalScope(next);
            }}
            aria-label={camera2DMode ? "2D 相机标注作用范围" : "图像场景作用范围"}
            data-testid="scene-tool-scope"
            data-scope={imageSceneScope}
            className={SCOPE_SWITCH_CLASS}
          >
            {(["frame", "track"] as const).map((targetScope) => (
              <SegmentedControlItem
                key={targetScope}
                value={targetScope}
                aria-label={targetScope === "frame" ? "单帧范围" : "轨迹范围"}
                className="h-7 w-9 px-1"
              >
                {targetScope === "frame" ? "单帧" : "轨迹"}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
        </div>
        <div className="min-h-0 flex-1">
          <AdaptiveToolDock
            tools={imageDockTools}
            activeId={imageActiveId}
            interactivePresets={interactivePresets}
            activeInteractivePreset={activeInteractivePreset}
            presetHotkeys={presetHotkeys}
            onSelectInteractivePreset={onSelectInteractivePreset}
            onExitInteractivePreset={onExitInteractivePreset}
          />
        </div>
      </div>
    );
  }
  return (
    <AdaptiveToolDock
      tools={imageDockTools}
      activeId={imageActiveId}
      interactivePresets={interactivePresets}
      activeInteractivePreset={activeInteractivePreset}
      presetHotkeys={presetHotkeys}
      onSelectInteractivePreset={onSelectInteractivePreset}
      onExitInteractivePreset={onExitInteractivePreset}
    />
  );
}
