import { createElement, useCallback, useLayoutEffect, useRef } from "react";
import type { HTMLAttributes, Ref } from "react";
import { mountOverlayScrollbars } from "@/lib/overlayScrollbars";

type ViewportTag =
  | "div"
  | "main"
  | "section"
  | "aside"
  | "nav"
  | "ol"
  | "ul"
  | "pre"
  | "p"
  | "dd"
  | "span";
type ScrollAreaProps<T extends ViewportTag> = HTMLAttributes<HTMLElementTagNameMap[T]> & {
  as?: T;
  ref?: Ref<HTMLElementTagNameMap[T]>;
};

export function ScrollArea<T extends ViewportTag = "div">({
  as,
  ref,
  children,
  ...props
}: ScrollAreaProps<T>) {
  const viewport = useRef<HTMLElementTagNameMap[T]>(null);
  const attach = useCallback(
    (node: HTMLElementTagNameMap[T] | null) => {
      viewport.current = node;
      if (typeof ref === "function") return ref(node);
      if (ref) ref.current = node;
    },
    [ref],
  );
  useLayoutEffect(() => mountOverlayScrollbars(viewport.current!), [as]);

  return createElement(
    as ?? "div",
    { ...props, ref: attach, "data-overlayscrollbars-initialize": "" },
    <>{children}</>,
  );
}
