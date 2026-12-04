export type SwitchSize = "sm" | "default";

export const switchTrackClass =
  "peer group/switch inline-flex shrink-0 items-center rounded-full border border-transparent bg-input transition-colors aria-checked:bg-primary disabled:cursor-not-allowed disabled:opacity-50 data-[size=default]:h-[1.15rem] data-[size=default]:w-8 data-[size=sm]:h-3.5 data-[size=sm]:w-6";

export const switchThumbClass =
  "pointer-events-none block rounded-full bg-background ring-0 transition-transform group-data-[size=default]/switch:size-4 group-data-[size=sm]/switch:size-3 group-aria-checked/switch:translate-x-[calc(100%-2px)] rtl:group-aria-checked/switch:-translate-x-[calc(100%-2px)] dark:bg-foreground dark:group-aria-checked/switch:bg-primary-foreground";
