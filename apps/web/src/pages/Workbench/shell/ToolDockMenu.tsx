import { Fragment, type ComponentProps } from "react";
import {
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/shadcn/ui/dropdown-menu";
import { Icon } from "@/components/ui/Icon";
import { OpenMenuSurface } from "@/components/ui/OpenMenuSurface";
import type { DockItem, DockTool } from "./ToolDock";
import { InteractivePresetMenuItems } from "./ToolDockPresetMenu";
import {
  InteractivePresetIcon,
  WorkbenchToolIcon,
  type WorkbenchToolAccentGroup,
} from "@/components/ui/WorkbenchToolIcon";
import type {
  ActiveInteractivePreset,
  ProjectInteractivePreset,
} from "../state/interactivePresets";

function resolveMenuAccentGroup(group: DockTool["group"]): WorkbenchToolAccentGroup {
  if (group === "ai" || group === "sam") return "ai";
  if (group === "track") return "track";
  return "draw";
}

const GROUP_LABELS: Record<DockTool["group"], string> = {
  select: "选择",
  draw: "绘制",
  ai: "AI 工具",
  view: "视图",
  frame: "单帧工具",
  sam: "SAM 工具",
  track: "轨迹工具",
};

export default function ToolDockMenu({
  tools,
  activeId,
  video,
  trigger,
  interactivePresets,
  activeInteractivePreset,
  presetHotkeys,
  onSelectInteractivePreset,
  onExitInteractivePreset,
  ...props
}: Pick<
  ComponentProps<typeof OpenMenuSurface>,
  "id" | "trigger" | "open" | "initialFocus" | "onClose" | "onCloseComplete" | "onMountedChange"
> & {
  tools: DockItem[];
  activeId: string;
  video: boolean;
  interactivePresets?: readonly ProjectInteractivePreset[];
  activeInteractivePreset?: ActiveInteractivePreset | null;
  presetHotkeys?: Readonly<Record<string, string>>;
  onSelectInteractivePreset?: (backendId: string, modeId: string) => void;
  onExitInteractivePreset?: () => void;
}) {
  const presets = interactivePresets ?? [];
  const groups: Array<{ group: DockItem["group"]; items: DockItem[] }> = [];
  for (const item of tools) {
    const last = groups[groups.length - 1];
    if (last && last.group === item.group) {
      last.items.push(item);
    } else {
      groups.push({ group: item.group, items: [item] });
    }
  }

  return (
    <OpenMenuSurface
      trigger={trigger}
      anchor={trigger}
      side="right"
      align="start"
      data-workbench-video-tool-command={video ? "" : undefined}
      aria-label="更多工具"
      data-testid="tool-dock-menu"
      className="z-overlay-high w-64"
      {...props}
    >
      {groups.map((section, sectionIndex) => {
        const regularTools = section.items.filter((item): item is DockTool => item.kind === "tool");
        const hasPresetEntry = section.items.some((item) => item.kind === "preset-menu");
        return (
          <Fragment key={`${section.group}-${sectionIndex}`}>
            {sectionIndex > 0 && <DropdownMenuSeparator />}
            <div className="px-2 py-1.5 text-sm font-medium text-muted-foreground">
              {GROUP_LABELS[section.group]}
            </div>
            {regularTools.length > 0 && (
              <DropdownMenuRadioGroup
                value={activeId}
                onValueChange={(id) => regularTools.find((tool) => tool.id === id)?.onSelect()}
              >
                {regularTools.map((tool) => (
                  <DropdownMenuRadioItem
                    key={tool.id}
                    value={tool.id}
                    label={tool.label}
                    disabled={!!tool.disabledReason}
                    aria-label={tool.label}
                    aria-describedby={
                      tool.disabledReason ? `dock-tool-reason-${tool.id}` : undefined
                    }
                    data-testid={`tool-overflow-item-${tool.id}`}
                    data-workbench-video-tool-command={video ? "" : undefined}
                  >
                    {tool.glyph ? (
                      <WorkbenchToolIcon
                        id={tool.glyph}
                        group={resolveMenuAccentGroup(tool.group)}
                        size={16}
                      />
                    ) : (
                      <Icon name={tool.icon} size={16} />
                    )}
                    <span className="min-w-0 flex-1">
                      <span className="block">{tool.label}</span>
                      {tool.disabledReason && (
                        <span
                          id={`dock-tool-reason-${tool.id}`}
                          className="block text-sm text-muted-foreground"
                        >
                          {tool.disabledReason}
                        </span>
                      )}
                    </span>
                    {tool.hotkey && (
                      <kbd className="ml-auto font-mono text-xs leading-none tracking-widest text-muted-foreground">
                        {tool.hotkey}
                      </kbd>
                    )}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            )}
            {hasPresetEntry && presets.length > 0 && onSelectInteractivePreset && (
              <DropdownMenuSub>
                <DropdownMenuSubTrigger
                  data-testid="tool-overflow-item-tool-dock-presets"
                  data-workbench-video-tool-command={video ? "" : undefined}
                >
                  {activeInteractivePreset ? (
                    <InteractivePresetIcon
                      icon={activeInteractivePreset.mode.icon}
                      fallbackToolId={activeInteractivePreset.toolId}
                      group="ai"
                      size={16}
                    />
                  ) : (
                    <Icon name="sparkles" size={16} />
                  )}
                  <span className="min-w-0 flex-1 truncate">
                    {activeInteractivePreset ? activeInteractivePreset.mode.label : "AI 预设"}
                  </span>
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="z-overlay-high w-72">
                  <InteractivePresetMenuItems
                    presets={presets}
                    activePreset={activeInteractivePreset ?? null}
                    presetHotkeys={presetHotkeys}
                    video={video}
                    onSelectPreset={onSelectInteractivePreset}
                    onExitPreset={onExitInteractivePreset}
                  />
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            )}
          </Fragment>
        );
      })}
    </OpenMenuSurface>
  );
}
