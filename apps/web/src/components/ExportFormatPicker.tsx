import { Checkbox, CheckboxIndicator } from "@ui-sdk/react/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible";
import { Radio, RadioGroup, RadioIndicator } from "@ui-sdk/react/radio";
import { Icon } from "@/components/ui/Icon";
import { useState } from "react";
import type { FormatDescriptor } from "@/api/maskFormats";
import { FormatPluginMarketLink } from "@/components/mask-formats/FormatPluginMarketLink";
import type { ExportTarget, VideoFrameMode } from "@/api/projects";
import { cn } from "@/lib/utils";

const OPTION_BUTTON_CLASS =
  "flex min-w-0 appearance-none flex-row items-start gap-2.5 rounded-md border px-3 py-2.5 text-left text-xs font-normal leading-snug text-foreground";
const OPTION_BUTTON_IDLE_CLASS =
  "cursor-pointer border-border bg-card hover:border-border-strong hover:bg-accent";
const OPTION_BUTTON_ACTIVE_CLASS = "cursor-pointer border-strong bg-selected font-semibold";
const OPTION_LABEL_CLASS = "font-semibold text-inherit";

const FRAME_MODES: { value: VideoFrameMode; label: string; description: string }[] = [
  { value: "keyframes", label: "关键帧", description: "只导出人工 / 预测关键帧。" },
  { value: "all_frames", label: "所有帧", description: "按相邻有效关键帧线性插值展开。" },
];

function CheckCard({
  option,
  active,
  onToggle,
}: {
  option: FormatDescriptor;
  active: boolean;
  onToggle: () => void;
}) {
  const description =
    option.description ??
    (option.runtime === "remote" ? `格式插件 · ${option.adapter_version}` : "");
  return (
    <label
      className={cn(
        OPTION_BUTTON_CLASS,
        active ? OPTION_BUTTON_ACTIVE_CLASS : OPTION_BUTTON_IDLE_CLASS,
      )}
    >
      <Checkbox
        checked={active}
        onCheckedChange={() => onToggle()}
        className="mt-px flex size-4 flex-shrink-0 items-center justify-center rounded-sm border-[1.5px] border-border bg-card data-checked:border-primary data-checked:bg-primary data-checked:text-primary-foreground"
      >
        <CheckboxIndicator>
          <Icon name="check" size={12} />
        </CheckboxIndicator>
      </Checkbox>
      <span className="flex min-w-0 flex-col gap-1">
        <span className={OPTION_LABEL_CLASS}>{option.label}</span>
        {description && (
          <span className="text-xs font-normal text-muted-foreground">{description}</span>
        )}
      </span>
    </label>
  );
}

function groupFormats(formats: FormatDescriptor[]) {
  const entries: FormatDescriptor[][] = [];
  const groups = new Map<string, FormatDescriptor[]>();
  for (const format of formats) {
    const existing = format.group && groups.get(format.group);
    if (existing) {
      existing.push(format);
    } else {
      const members = [format];
      entries.push(members);
      if (format.group) groups.set(format.group, members);
    }
  }
  return entries;
}

export function ExportFormatPicker({
  formats,
  targets,
  toggleTarget,
  onBeforeNavigateToPlugins,
}: {
  formats: FormatDescriptor[];
  targets: ExportTarget[];
  toggleTarget: (id: ExportTarget) => void;
  onBeforeNavigateToPlugins?: () => void;
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const renderOption = (format: FormatDescriptor) => (
    <CheckCard
      key={format.format_id}
      option={format}
      active={targets.includes(format.format_id)}
      onToggle={() => toggleTarget(format.format_id)}
    />
  );
  return (
    <div className="flex flex-col gap-2">
      {groupFormats(formats).map((members) => {
        const first = members[0];
        const group = first.group;
        const builtin = first.source_tier === "builtin";
        if (!group || (builtin && members.length === 1)) return renderOption(first);
        const count = members.filter((member) => targets.includes(member.format_id)).length;
        const open = expanded[group] ?? (builtin && first === formats[0]);
        return (
          <Collapsible
            key={`group:${group}`}
            open={open}
            onOpenChange={(next) => setExpanded((prev) => ({ ...prev, [group]: next }))}
          >
            <CollapsibleTrigger className="flex w-full cursor-pointer appearance-none items-center gap-2 rounded-md border border-border bg-card px-3 py-2.5 text-left text-xs text-foreground hover:bg-muted">
              <Icon name={open ? "chevDown" : "chevRight"} size={14} />
              <span className="flex min-w-0 flex-1 flex-col gap-1">
                <span className={OPTION_LABEL_CLASS}>{first.group_label ?? group}</span>
                {first.group_description && (
                  <span className="text-xs font-normal text-muted-foreground">
                    {first.group_description}
                  </span>
                )}
              </span>
              <span className="rounded-full bg-secondary px-1.5 py-px text-xs font-semibold leading-none text-secondary-foreground">
                {count}/{members.length}
              </span>
            </CollapsibleTrigger>
            <CollapsiblePanel className="flex flex-col gap-1.5 pl-4 pt-1.5">
              {members.map(renderOption)}
            </CollapsiblePanel>
          </Collapsible>
        );
      })}
      <FormatPluginMarketLink onBeforeNavigate={onBeforeNavigateToPlugins} />
    </div>
  );
}

export function ExportFrameMode({
  videoFrameMode,
  setVideoFrameMode,
}: {
  videoFrameMode: VideoFrameMode;
  setVideoFrameMode: (mode: VideoFrameMode) => void;
}) {
  return (
    <section className="flex flex-col gap-2 border-t border-border pt-3">
      <div id="export-frame-mode-label" className="text-xs font-semibold text-foreground">
        视频轨迹 JSON 帧模式（单选）
      </div>
      <RadioGroup
        aria-labelledby="export-frame-mode-label"
        value={videoFrameMode}
        onValueChange={(next) => {
          if (next === "keyframes" || next === "all_frames") setVideoFrameMode(next);
        }}
        className="grid grid-cols-2 gap-2"
      >
        {FRAME_MODES.map((item) => {
          const on = videoFrameMode === item.value;
          return (
            <label
              key={item.value}
              className={cn(
                OPTION_BUTTON_CLASS,
                on ? OPTION_BUTTON_ACTIVE_CLASS : OPTION_BUTTON_IDLE_CLASS,
              )}
            >
              <Radio
                value={item.value}
                className="mt-px flex size-4 flex-shrink-0 items-center justify-center rounded-full border-[1.5px] border-border bg-card data-checked:border-[4px] data-checked:border-primary"
              >
                <RadioIndicator />
              </Radio>
              <span className="flex min-w-0 flex-col gap-1">
                <span className={OPTION_LABEL_CLASS}>{item.label}</span>
                <span className="text-xs font-normal text-muted-foreground">
                  {item.description}
                </span>
              </span>
            </label>
          );
        })}
      </RadioGroup>
    </section>
  );
}
