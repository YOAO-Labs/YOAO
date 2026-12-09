import { useEffect } from "react";

import { asFrame, isRunning, type PlaybackDockModel } from "./playbackDockModel";

export interface UsePlaybackShortcutsOptions {
  model: PlaybackDockModel | null;
  enabled: boolean;
  allowArrowStep?: boolean;
}

const INTERACTIVE_SELECTOR =
  'input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"], [role="combobox"], [role="listbox"], button';

export function usePlaybackShortcuts({
  model,
  enabled,
  allowArrowStep = true,
}: UsePlaybackShortcutsOptions) {
  useEffect(() => {
    if (!enabled || !model) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      ) {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (target?.closest(INTERACTIVE_SELECTOR) || target?.isContentEditable) return;

      const maxFrame = model.axis.frameCount - 1;
      const selectedObject = model.lanes.find((lane) => lane.kind === "object" && lane.selected);

      if (event.key === " ") {
        event.preventDefault();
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

      if (event.key === "Home") {
        event.preventDefault();
        if (selectedObject?.kind === "object" && selectedObject.keyframes.length > 0) {
          model.commands.seek(selectedObject.keyframes[0]);
        } else {
          model.commands.seek(asFrame(0));
        }
        return;
      }

      if (event.key === "End") {
        event.preventDefault();
        if (selectedObject?.kind === "object" && selectedObject.keyframes.length > 0) {
          model.commands.seek(selectedObject.keyframes[selectedObject.keyframes.length - 1]);
        } else {
          model.commands.seek(asFrame(maxFrame));
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [allowArrowStep, enabled, model]);
}
