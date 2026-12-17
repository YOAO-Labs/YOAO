import { Fragment, type ComponentProps } from "react";
import {
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
} from "@/components/shadcn/ui/dropdown-menu";
import { Icon } from "@/components/ui/Icon";
import { OpenMenuSurface } from "@/components/ui/OpenMenuSurface";
import type { DockTool } from "./ToolDock";
import {
  WorkbenchToolIcon,
  type WorkbenchToolAccentGroup,
} from "@/components/ui/WorkbenchToolIcon";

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
  ...props
}: Pick<
  ComponentProps<typeof OpenMenuSurface>,
  "id" | "trigger" | "open" | "initialFocus" | "onClose" | "onCloseComplete" | "onMountedChange"
> & {
  tools: DockTool[];
  activeId: string;
  video: boolean;
}) {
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
      <DropdownMenuRadioGroup
        value={activeId}
        onValueChange={(id) => tools.find((tool) => tool.id === id)?.onSelect()}
      >
        {tools.map((tool, index) => (
          <Fragment key={tool.id}>
            {(index === 0 || tools[index - 1].group !== tool.group) && (
              <>
                {index > 0 && <DropdownMenuSeparator />}
                <div className="px-2 py-1.5 text-sm font-medium text-muted-foreground">
                  {GROUP_LABELS[tool.group]}
                </div>
              </>
            )}
            <DropdownMenuRadioItem
              value={tool.id}
              label={tool.label}
              disabled={!!tool.disabledReason}
              aria-label={tool.label}
              aria-describedby={tool.disabledReason ? `dock-tool-reason-${tool.id}` : undefined}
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
          </Fragment>
        ))}
      </DropdownMenuRadioGroup>
    </OpenMenuSurface>
  );
}
