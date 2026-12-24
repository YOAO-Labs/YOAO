import { type ComponentProps } from "react";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/shadcn/ui/dropdown-menu";
import { Icon } from "@/components/ui/Icon";
import { OpenMenuSurface } from "@/components/ui/OpenMenuSurface";
import { InteractivePresetIcon } from "@/components/ui/WorkbenchToolIcon";
import type {
  ActiveInteractivePreset,
  ProjectInteractivePreset,
} from "../state/interactivePresets";

export function InteractivePresetMenuItems({
  presets,
  activePreset,
  presetHotkeys,
  video,
  onSelectPreset,
  onExitPreset,
}: {
  presets: readonly ProjectInteractivePreset[];
  activePreset: ActiveInteractivePreset | null;
  presetHotkeys?: Readonly<Record<string, string>>;
  video: boolean;
  onSelectPreset: (backendId: string, modeId: string) => void;
  onExitPreset?: () => void;
}) {
  const showBackendName = new Set(presets.map((item) => item.backendId)).size > 1;

  return (
    <>
      {presets.map((preset) => {
        const isActive = activePreset?.key === preset.key;
        const hotkey = presetHotkeys?.[preset.key];
        const metaLine = showBackendName
          ? preset.mode.description
            ? `${preset.backendName} · ${preset.mode.description}`
            : preset.backendName
          : preset.mode.description;
        return (
          <DropdownMenuItem
            key={preset.key}
            value={preset.key}
            label={preset.mode.label}
            data-active={isActive || undefined}
            data-testid={`tool-dock-preset-item-${preset.key}`}
            data-workbench-video-tool-command={video ? "" : undefined}
            onSelect={() => onSelectPreset(preset.backendId, preset.mode.id)}
          >
            <InteractivePresetIcon
              icon={preset.mode.icon}
              fallbackToolId={preset.toolId}
              group="ai"
              size={16}
            />
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1.5">
                <span className="truncate font-medium">{preset.mode.label}</span>
                {isActive && <Icon name="check" size={12} className="shrink-0 text-primary" />}
              </span>
              {metaLine && (
                <span className="block truncate text-xs text-muted-foreground">{metaLine}</span>
              )}
            </span>
            {hotkey && (
              <kbd className="ml-auto font-mono text-xs leading-none tracking-widest text-muted-foreground">
                {hotkey}
              </kbd>
            )}
          </DropdownMenuItem>
        );
      })}
      {activePreset && onExitPreset && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            value="__exit_preset__"
            label="退出预设"
            data-testid="tool-dock-preset-exit"
            data-workbench-video-tool-command={video ? "" : undefined}
            onSelect={() => onExitPreset()}
          >
            <Icon name="x" size={14} />
            <span>退出预设</span>
          </DropdownMenuItem>
        </>
      )}
    </>
  );
}

export default function ToolDockPresetMenu({
  presets,
  activePreset,
  presetHotkeys,
  video,
  trigger,
  onSelectPreset,
  onExitPreset,
  ...props
}: Pick<
  ComponentProps<typeof OpenMenuSurface>,
  "id" | "trigger" | "open" | "initialFocus" | "onClose" | "onCloseComplete" | "onMountedChange"
> & {
  presets: readonly ProjectInteractivePreset[];
  activePreset: ActiveInteractivePreset | null;
  presetHotkeys?: Readonly<Record<string, string>>;
  video: boolean;
  onSelectPreset: (backendId: string, modeId: string) => void;
  onExitPreset?: () => void;
}) {
  return (
    <OpenMenuSurface
      trigger={trigger}
      anchor={trigger}
      side="right"
      align="start"
      data-workbench-video-tool-command={video ? "" : undefined}
      aria-label="AI 预设"
      data-testid="tool-dock-preset-menu"
      className="z-overlay-high w-72"
      {...props}
    >
      <div className="px-2 py-1.5 text-xs font-medium text-muted-foreground">AI 预设</div>
      <InteractivePresetMenuItems
        presets={presets}
        activePreset={activePreset}
        presetHotkeys={presetHotkeys}
        video={video}
        onSelectPreset={onSelectPreset}
        onExitPreset={onExitPreset}
      />
    </OpenMenuSurface>
  );
}
