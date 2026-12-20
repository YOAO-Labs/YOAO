import { useEffect } from "react";

import { asFrame, isRunning, type PlaybackDockModel } from "./playbackDockModel";

export interface UsePlaybackShortcutsOptions {
  model: PlaybackDockModel | null;
  enabled: boolean;
  allowArrowStep?: boolean;
  handleSpace?: boolean;
}

const INTERACTIVE_SELECTOR =
  'input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"], [role="combobox"], [role="listbox"], button';

export function usePlaybackShortcuts({
  model,
  enabled,
  allowArrowStep = true,
  handleSpace = true,
}: UsePlaybackShortcutsOptions) {
  useEffect(() => {
    if (!enabled || !model) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      ) {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (
        (target instanceof Element && target.closest(INTERACTIVE_SELECTOR)) ||
        target?.isContentEditable
      )
        return;

      const maxFrame = model.axis.frameCount - 1;
      const selectedObject = model.lanes.find((lane) => lane.kind === "object" && lane.selected);

      if (event.key === " " && handleSpace) {
        event.preventDefault();
        if (event.repeat) return;
        if (isRunning(model.phase)) {
          model.commands.pause();
        } else if (model.playBlockedReason === null && model.error?.stopsPlayback !== true) {
          model.commands.play();
        }
        return;
      }

      if (event.key === "ArrowLeft" && allowArrowStep) {
        event.preventDefault();
        model.commands.step(-1);
        return;
      }

      if (event.key === "ArrowRight" && allowArrowStep) {
        event.preventDefault();
        model.commands.step(1);
        return;
      }

      if (event.key === ",") {
        event.preventDefault();
        model.commands.seekKeyframe(-1);
        return;
      }

      if (event.key === ".") {
        event.preventDefault();
        model.commands.seekKeyframe(1);
        return;
      }

      if (event.key === "[" || event.key === "]") {
        if (selectedObject?.kind === "object" && selectedObject.segments.length > 0) {
          event.preventDefault();
          const boundarySet = new Set<number>();
          for (const seg of selectedObject.segments) {
            boundarySet.add(seg.from);
            boundarySet.add(seg.to);
          }
          const boundaries = [...boundarySet].sort((a, b) => a - b);
          const cur = model.frame;
          const target =
            event.key === "]"
              ? boundaries.find((frame) => frame > cur)
              : [...boundaries].reverse().find((frame) => frame < cur);
          if (target !== undefined) {
            model.commands.seek(asFrame(target));
          }
        }
        return;
      }

      if (event.key === "Home") {
        event.preventDefault();
        if (selectedObject?.kind === "object" && selectedObject.keyframes.length > 0) {
          model.commands.seek(selectedObject.keyframes[0]);
        } else if (selectedObject?.kind === "object" && selectedObject.segments.length > 0) {
          model.commands.seek(selectedObject.segments[0].from);
        } else {
          model.commands.seek(asFrame(0));
        }
        return;
      }

      if (event.key === "End") {
        event.preventDefault();
        if (selectedObject?.kind === "object" && selectedObject.keyframes.length > 0) {
          model.commands.seek(selectedObject.keyframes[selectedObject.keyframes.length - 1]);
        } else if (selectedObject?.kind === "object" && selectedObject.segments.length > 0) {
          model.commands.seek(selectedObject.segments[selectedObject.segments.length - 1].to);
        } else {
          model.commands.seek(asFrame(maxFrame));
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [allowArrowStep, enabled, handleSpace, model]);
}
