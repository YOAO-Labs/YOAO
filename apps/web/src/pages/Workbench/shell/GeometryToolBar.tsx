import { useState } from "react";
import { ChevronRight, Crosshair, Layers, Square } from "lucide-react";
import type { WorkbenchPreferences } from "@/api/auth";
import { Button } from "@/components/shadcn/ui/button";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Icon } from "@/components/ui/Icon";
import type { BboxCreationMode } from "../stage/ImageStage.helpers";
import type { ToolId } from "../stage/tools";
import {
  readVideoReferenceSetting,
  writeVideoReferenceSetting,
  type VideoReferenceSetting,
} from "../stage/videoReferencePredict";
import type { LockableField, WorkbenchConfigPatch } from "../state/useWorkbenchConfig";
import type { VideoTool } from "../state/useWorkbenchState";
import { ContextToolbar, type ContextToolbarAction } from "./ContextToolbar";
import { isWorkbenchToolIconId, StaticToolIcon } from "@/components/ui/WorkbenchToolIcon";
import {
  TOOLBAR_SELECT_CLASS,
  ToolPanelFooter,
  ToolPanelHeader,
  ToolPanelSection,
  ToolParamSlider,
  ToolSwitchRow,
} from "./workbenchToolbarChrome";

export interface GeometryToolBarProps {
  stageKind: "image" | "video";
  tool: ToolId;
  videoTool: VideoTool;
  readOnly: boolean;
  bboxCreationMode: BboxCreationMode;
  onSetBboxCreationMode: (mode: BboxCreationMode) => void;
  continuousEnabled: boolean;
  continuousAllowed?: boolean;
  continuousClassName?: string;
  continuousClasses?: readonly string[];
  onSetContinuousEnabled?: (enabled: boolean) => void;
  onPickContinuousClass?: (cls: string) => void;
  config: WorkbenchPreferences;
  onUpdateConfig: (patch: WorkbenchConfigPatch) => void;
  lockedFields?: ReadonlySet<LockableField>;
}

const IMAGE_TOOL_META: Partial<Record<ToolId, { label: string; hotkey: string; hint: string }>> = {
  select: {
    label: "选择",
    hotkey: "V",
    hint: "单击选中 · Shift 多选 · 拖拽移动 · Del 删除",
  },
  box: {
    label: "矩形框",
    hotkey: "B",
    hint: "拖拽画框 · Alt 临时从中心展开 · Shift 保留已有选择",
  },
  "rotated-box": {
    label: "旋转框",
    hotkey: "W",
    hint: "拖框确定范围 · 拖动顶部手柄旋转 (OBB)",
  },
  polygon: {
    label: "多边形",
    hotkey: "P",
    hint: "单击落点 · Shift+拖动自动采点 · Enter/双击闭合 · Backspace 撤一点",
  },
  polyline: {
    label: "折线",
    hotkey: "L",
    hint: "单击落点 · Enter/双击结束 · Backspace 撤一点",
  },
  keypoint: {
    label: "关键点",
    hotkey: "F",
    hint: "左键可见 (v=2) · Alt+左键遮挡 (v=1) · 右键跳过 (v=0)",
  },
};

const VIDEO_TOOL_META: Partial<
  Record<VideoTool, { label: string; hotkey?: string; hint: string; isTrack?: boolean }>
> = {
  select: {
    label: "选择",
    hotkey: "V",
    hint: "单击选中视频对象 · 拖拽调整位置 · Del 删除",
  },
  box: {
    label: "单帧矩形框",
    hotkey: "B",
    hint: "拖拽绘制当前帧独立矩形框",
  },
  "rotated-box": {
    label: "单帧旋转框",
    hotkey: "W",
    hint: "拖框确定当前帧范围 · 顶部手柄旋转",
  },
  polygon: {
    label: "单帧多边形",
    hotkey: "P",
    hint: "单击落点 · Enter/双击闭合",
  },
  polyline: {
    label: "单帧折线",
    hint: "单击落点 · Enter/双击结束",
  },
  keypoint: {
    label: "单帧关键点",
    hotkey: "F",
    hint: "左键可见 (v=2) · Alt+左键遮挡 (v=1) · 右键跳过 (v=0)",
  },
  track: {
    label: "矩形框轨迹",
    hotkey: "T",
    hint: "选中无当前帧关键帧的轨迹时直接续写，否则新建轨迹",
    isTrack: true,
  },
  "polygon-track": {
    label: "多边形轨迹",
    hint: "关键帧绘制多边形并跨帧追踪",
    isTrack: true,
  },
  "polyline-track": {
    label: "折线轨迹",
    hint: "关键帧绘制折线并跨帧追踪",
    isTrack: true,
  },
};

const VIDEO_PREDICT_SHORT: Record<VideoReferenceSetting, string> = {
  off: "最近关键帧",
  linear: "恒速",
  "kalman-stable": "卡尔曼·平稳",
  "kalman-agile": "卡尔曼·灵敏",
};

export function GeometryToolBar({
  stageKind,
  tool,
  videoTool,
  readOnly,
  bboxCreationMode,
  onSetBboxCreationMode,
  continuousEnabled,
  continuousAllowed = true,
  continuousClassName,
  continuousClasses = [],
  onSetContinuousEnabled,
  onPickContinuousClass,
  config,
  onUpdateConfig,
  lockedFields,
}: GeometryToolBarProps) {
  const [videoPredict, setVideoPredict] = useState<VideoReferenceSetting>(() =>
    readVideoReferenceSetting(),
  );

  const isVideo = stageKind === "video";
  const activeKey = isVideo ? videoTool : tool;
  const meta = isVideo ? VIDEO_TOOL_META[videoTool] : IMAGE_TOOL_META[tool];
  if (!meta) return null;

  const isTrackTool = Boolean(isVideo && VIDEO_TOOL_META[videoTool]?.isTrack);
  const canContinuous =
    !isVideo && !readOnly && continuousAllowed && tool !== "select" && !!onSetContinuousEnabled;
  const controlPointsLocked = Boolean(lockedFields?.has("controlPointsSize"));
  const iconGroup = isTrackTool ? "track" : "draw";

  const renderIcon = (size = 15) =>
    isWorkbenchToolIconId(activeKey) ? (
      <StaticToolIcon id={activeKey} group={iconGroup} size={size} />
    ) : (
      <Icon name="cursor" size={size - 1} />
    );

  const quickActions: ContextToolbarAction[] = [];
  if (!isVideo && tool === "box" && !readOnly) {
    quickActions.push(
      {
        id: "origin-corner",
        label: "从角点绘制",
        shortLabel: "角点起点",
        icon: <Square className="size-3.5" />,
        active: bboxCreationMode === "corner",
        onSelect: () => onSetBboxCreationMode("corner"),
      },
      {
        id: "origin-center",
        label: "从中心对称绘制",
        shortLabel: "中心起点",
        icon: <Crosshair className="size-3.5" />,
        active: bboxCreationMode === "center",
        onSelect: () => onSetBboxCreationMode("center"),
      },
    );
  }
  if (canContinuous) {
    quickActions.push({
      id: "continuous",
      label: continuousEnabled ? "关闭连续创建" : "开启连续创建",
      shortLabel: continuousEnabled ? "退出连续创建" : "连续创建",
      icon: <Layers className="size-3.5" />,
      active: continuousEnabled,
      onSelect: () => onSetContinuousEnabled?.(!continuousEnabled),
    });
  }
  if (isTrackTool) {
    quickActions.push({
      id: "track-auto-advance",
      label: config.video.trackContinueAutoAdvance ? "关闭续写后自动前进" : "开启续写后自动前进",
      shortLabel: "续写自动前进",
      icon: <ChevronRight className="size-3.5" />,
      active: config.video.trackContinueAutoAdvance,
      onSelect: () =>
        onUpdateConfig({
          video: { trackContinueAutoAdvance: !config.video.trackContinueAutoAdvance },
        }),
    });
  }

  const summarySecondary = (() => {
    if (!isVideo && tool === "box") {
      return bboxCreationMode === "corner" ? "角点" : "中心";
    }
    if (!isVideo && (tool === "polygon" || tool === "polyline")) {
      return `吸附 ${config.image.snapThresholdPx}px`;
    }
    if (isTrackTool) {
      return VIDEO_PREDICT_SHORT[videoPredict];
    }
    return null;
  })();

  return (
    <ContextToolbar
      key={`${stageKind}:${activeKey}`}
      id="geometry"
      label={meta.label}
      panelSize="compact"
      summaryLabel={`${meta.label}常用设置`}
      summaryTitle={`${meta.label} · 悬停或点击展开常用设置`}
      summary={
        <>
          {renderIcon(15)}
          <span className="font-medium">{meta.label}</span>
          {summarySecondary && (
            <span className="text-xs leading-none tabular-nums text-muted-foreground">
              {summarySecondary}
            </span>
          )}
          {canContinuous && continuousEnabled && (
            <span className="rounded-full bg-primary/10 px-1.5 py-0.5 text-xs font-medium leading-none text-primary">
              连续{continuousClassName ? ` · ${continuousClassName}` : ""}
            </span>
          )}
        </>
      }
      quickActions={quickActions}
    >
      {(close) => (
        <div className="flex min-w-0 flex-col gap-3" data-testid="geometry-toolbar-content">
          <ToolPanelHeader
            icon={renderIcon(16)}
            title={meta.label}
            hotkey={meta.hotkey}
            badge={canContinuous && continuousEnabled ? "连续创建" : undefined}
            badgeTone="info"
            closeAriaLabel={`收起 ${meta.label} 设置`}
            onClose={close}
          />

          {!isVideo && tool === "box" && (
            <ToolPanelSection title="绘制起点" hint="按住 Alt 可临时从中心展开" first>
              <SegmentedControl
                value={bboxCreationMode}
                disabled={readOnly}
                aria-label="画框起点"
                data-testid="bbox-creation-mode"
                onValueChange={(next) => {
                  if (next !== null) onSetBboxCreationMode(next);
                }}
              >
                <SegmentedControlItem value="corner">角点</SegmentedControlItem>
                <SegmentedControlItem value="center">中心</SegmentedControlItem>
              </SegmentedControl>
            </ToolPanelSection>
          )}

          {canContinuous && (
            <ToolPanelSection title="创建流" first={tool !== "box"}>
              <ToolSwitchRow
                label="连续创建"
                description="画完自动落框并保持当前工具，无需重复选类别"
                checked={continuousEnabled}
                onCheckedChange={(next) => onSetContinuousEnabled?.(next)}
                disabled={readOnly}
                testId="continuous-creation-toggle"
              />
              {continuousEnabled && continuousClasses.length > 0 && onPickContinuousClass && (
                <label className="flex flex-col gap-1">
                  <span className="text-xs text-muted-foreground">连续创建类别</span>
                  <select
                    aria-label="连续创建类别"
                    value={continuousClassName ?? ""}
                    disabled={readOnly}
                    onChange={(event) => onPickContinuousClass(event.target.value)}
                    className={TOOLBAR_SELECT_CLASS}
                  >
                    {!continuousClassName && (
                      <option value="" disabled hidden>
                        请选择类别
                      </option>
                    )}
                    {continuousClasses.map((cls) => (
                      <option key={cls} value={cls}>
                        {cls}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </ToolPanelSection>
          )}

          {!isVideo && (tool === "box" || tool === "rotated-box") && (
            <ToolPanelSection title="画框后行为" scope="preference">
              <select
                aria-label="画框后行为"
                aria-describedby="geometry-after-box-hint"
                value={continuousEnabled ? "reuse_active" : config.image.afterBoxCreate}
                disabled={readOnly || continuousEnabled}
                onChange={(event) =>
                  onUpdateConfig({
                    image: {
                      afterBoxCreate: event.target.value as "pick_class" | "reuse_active",
                    },
                  })
                }
                className={TOOLBAR_SELECT_CLASS}
              >
                <option value="pick_class">弹出选择类别</option>
                <option value="reuse_active">直接沿用当前类别</option>
              </select>
              <p id="geometry-after-box-hint" className="m-0 text-xs text-muted-foreground">
                {continuousEnabled
                  ? "当前由「连续创建」接管，关闭连续创建后恢复此偏好设置。"
                  : "修改会同步更新工作台设置中的「画框后行为」。"}
              </p>
            </ToolPanelSection>
          )}

          {!isVideo && (tool === "polygon" || tool === "polyline" || tool === "select") && (
            <>
              <ToolPanelSection title="辅助精度" scope="preference" first={tool === "select"}>
                <ToolParamSlider
                  label="吸附阈值"
                  value={config.image.snapThresholdPx}
                  min={4}
                  max={16}
                  step={1}
                  unit="px"
                  disabled={readOnly}
                  onChange={(next) =>
                    onUpdateConfig({ image: { snapThresholdPx: Math.round(next) } })
                  }
                />
                {tool === "select" && (
                  <ToolSwitchRow
                    label="选中自动聚焦"
                    description="键盘循环或点选画布外对象时自动居中放大"
                    checked={config.common.focusSelectionEnabled}
                    onCheckedChange={(next) =>
                      onUpdateConfig({ common: { focusSelectionEnabled: next } })
                    }
                  />
                )}
              </ToolPanelSection>

              <ToolPanelSection
                title="控制点大小"
                scope={controlPointsLocked ? "locked" : "preference"}
              >
                <ToolParamSlider
                  label="手柄半径"
                  value={config.image.controlPointsSize}
                  min={2}
                  max={20}
                  step={1}
                  unit="px"
                  disabled={controlPointsLocked}
                  onChange={(next) =>
                    onUpdateConfig({ image: { controlPointsSize: Math.round(next) } })
                  }
                />
              </ToolPanelSection>
            </>
          )}

          {isTrackTool && (
            <ToolPanelSection title="续写与参考框预测" scope="preference" first>
              <ToolSwitchRow
                label="续写后自动前进"
                description="跨网格帧续写完一条轨迹后自动选中同帧下一条待续轨迹"
                checked={config.video.trackContinueAutoAdvance}
                onCheckedChange={(next) =>
                  onUpdateConfig({ video: { trackContinueAutoAdvance: next } })
                }
              />
              <label className="flex flex-col gap-1">
                <span className="text-xs text-muted-foreground">参考框运动预测（本机实验）</span>
                <select
                  aria-label="参考框运动预测"
                  value={videoPredict}
                  onChange={(event) => {
                    const next = event.target.value as VideoReferenceSetting;
                    setVideoPredict(next);
                    writeVideoReferenceSetting(next);
                  }}
                  className={TOOLBAR_SELECT_CLASS}
                >
                  <option value="off">关（最近关键帧）</option>
                  <option value="linear">恒速外推（前两关键帧）</option>
                  <option value="kalman-stable">卡尔曼 · 平稳</option>
                  <option value="kalman-agile">卡尔曼 · 灵敏</option>
                </select>
              </label>
            </ToolPanelSection>
          )}

          {isVideo && !isTrackTool && (
            <ToolPanelSection title="浏览与选择" scope="preference" first>
              <ToolSwitchRow
                label="选中自动聚焦"
                description="键盘循环或点选画布外对象时自动居中放大"
                checked={config.common.focusSelectionEnabled}
                onCheckedChange={(next) =>
                  onUpdateConfig({ common: { focusSelectionEnabled: next } })
                }
              />
            </ToolPanelSection>
          )}

          <ToolPanelFooter hint={meta.hint}>
            {canContinuous && continuousEnabled && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => onSetContinuousEnabled?.(false)}
              >
                退出连续创建
              </Button>
            )}
          </ToolPanelFooter>
        </div>
      )}
    </ContextToolbar>
  );
}
