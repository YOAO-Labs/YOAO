export function isWorkbenchInteractionBlocked(event: Event): boolean {
  if (typeof document === "undefined") return false;
  const selector =
    "[data-workbench-settings], [data-workbench-guide], [data-workbench-hotkeys], [data-workbench-tool-menu], [data-workbench-ai-toolbar], [data-workbench-context-toolbar], [data-workbench-context-primary], [data-workbench-track-context], [data-workbench-tracker-review], [data-workbench-video-tool-confirm], [data-workbench-discussion], [data-workbench-issue-navigation], [data-workbench-issue-create], [data-workbench-polygon-trace], [data-shell-popover], [data-modal]";
  const triggerSelector =
    "[data-workbench-tool-menu-trigger], [data-workbench-context-toolbar-trigger], [data-workbench-guide-trigger], [data-shell-popover-trigger]";
  return (
    event.composedPath().some((target) => {
      if (!(target instanceof Element)) return false;
      if (target.matches(selector)) return true;
      if (target.matches("[data-workbench-context-quick-tools]")) {
        return (
          !(event instanceof KeyboardEvent) ||
          ["Enter", " ", "Escape", "ArrowDown"].includes(event.key)
        );
      }
      if (target.matches("[data-workbench-video-tool-command]")) {
        return (
          !(event instanceof KeyboardEvent) ||
          (target.getAttribute("role") === "radio" &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            /^[a-z]$/i.test(event.key)) ||
          ["Enter", " ", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"].includes(
            event.key,
          )
        );
      }
      return (
        target.matches(triggerSelector) &&
        (!(event instanceof KeyboardEvent) || ["Enter", " ", "ArrowDown"].includes(event.key))
      );
    }) ||
    document.querySelector(
      '[data-modal][data-open], [data-workbench-tool-menu][data-open], [data-workbench-tool-menu-trigger][aria-expanded="true"], [data-workbench-discussion][data-state="open"], [data-workbench-issue-create][data-state="open"], [data-workbench-polygon-slice][data-state="open"], [data-shell-popover]',
    ) !== null
  );
}
