export function dialogContainer(container?: Element | DocumentFragment | null) {
  return container ?? globalThis.document?.fullscreenElement ?? globalThis.document?.body;
}

export const DIALOG_BACKDROP_CLASS =
  "fixed inset-0 z-modal m-0 h-full w-full border-0 bg-black/50 p-0 motion-safe:transition-opacity motion-safe:duration-200 data-starting-style:opacity-0 data-ending-style:opacity-0";
