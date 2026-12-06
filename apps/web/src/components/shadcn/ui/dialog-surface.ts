import type { ComponentProps } from "react";
import type { Drawer } from "@ui-sdk/react/drawer";

export type DialogSurfaceRole = "modal" | "palette";

export function dialogContainer(container?: Element | DocumentFragment | null) {
  return container ?? globalThis.document?.fullscreenElement ?? globalThis.document?.body;
}

export const DIALOG_BACKDROP_CLASS =
  "fixed inset-0 z-modal m-0 h-full w-full border-0 bg-black/50 p-0 sc-dialog-backdrop";

export const DRAWER_BACKDROP_CLASS =
  "fixed inset-0 z-modal m-0 h-full w-full border-0 bg-black/50 p-0";

export const SHEET_PHYSICS = {
  response: 0.38,
  dampingRatio: 0.84,
  momentumDampingRatio: 0.78,
} satisfies NonNullable<ComponentProps<typeof Drawer>["physics"]>;
