import { OverlayScrollbars, type PartialOptions } from "overlayscrollbars";
import { getCspNonce } from "./cspNonce";

OverlayScrollbars.nonce(getCspNonce());

const options = {
  scrollbars: { theme: "os-theme-yoao", autoHide: "leave", clickScroll: "instant" },
} satisfies PartialOptions;

export function mountOverlayScrollbars(target: HTMLElement) {
  if (!CSS.supports("scrollbar-width: none") && !CSS.supports("selector(::-webkit-scrollbar)")) {
    return;
  }
  return OverlayScrollbars({ target, elements: { viewport: target } }, options).destroy;
}
