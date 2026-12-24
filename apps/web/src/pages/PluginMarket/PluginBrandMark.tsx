import { useState, type ReactNode } from "react";

import { Icon, type IconName } from "@/components/ui/Icon";

import type { PluginCategory } from "./pluginMarketTypes";

export const PURPOSE_FALLBACK_ICONS: Readonly<Record<PluginCategory, IconName>> = {
  ui_theme: "brush",
  workbench_preset: "key",
  notification_channel: "bell",
  inference: "cpu",
  trainer: "brain",
  format_adapter: "layers",
};

type PluginBrandMarkSize = "sm" | "md" | "lg";

const BRAND_MARK_SIZE_SPECS: Readonly<
  Record<PluginBrandMarkSize, { containerClass: string; imageClass: string; iconSize: number }>
> = {
  sm: {
    containerClass: "size-6 rounded-md",
    imageClass: "size-5 rounded-sm",
    iconSize: 14,
  },
  md: {
    containerClass: "size-7 rounded-lg",
    imageClass: "size-6 rounded-md",
    iconSize: 20,
  },
  lg: {
    containerClass: "size-9 rounded-lg",
    imageClass: "size-7 rounded-md",
    iconSize: 22,
  },
};

export interface PluginBrandMarkProps {
  category: PluginCategory;
  iconSrc?: string | null;
  size?: PluginBrandMarkSize;
}

export function PluginBrandMark({
  category,
  iconSrc,
  size = "md",
}: PluginBrandMarkProps): ReactNode {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const normalizedSrc = iconSrc?.trim() || null;
  const showImage = Boolean(normalizedSrc && failedSrc !== normalizedSrc);
  const spec = BRAND_MARK_SIZE_SPECS[size];

  return (
    <span
      aria-hidden="true"
      className={`inline-flex shrink-0 items-center justify-center bg-foreground text-background dark:bg-secondary dark:text-foreground ${spec.containerClass}`}
    >
      {showImage && normalizedSrc ? (
        <img
          src={normalizedSrc}
          alt=""
          loading="lazy"
          className={`object-contain ${spec.imageClass}`}
          onError={() => setFailedSrc(normalizedSrc)}
        />
      ) : (
        <Icon name={PURPOSE_FALLBACK_ICONS[category]} size={spec.iconSize} />
      )}
    </span>
  );
}
