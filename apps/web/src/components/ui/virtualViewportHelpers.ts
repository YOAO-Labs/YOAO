import {
  measureElement as defaultMeasureElement,
  observeElementRect,
  type Rect,
  type Virtualizer,
} from "@tanstack/react-virtual";

export function observeNonZeroElementRect<
  TScrollElement extends Element,
  TItemElement extends Element,
>(instance: Virtualizer<TScrollElement, TItemElement>, cb: (rect: Rect) => void) {
  return observeElementRect(instance, (rect) => {
    if (rect.height > 0) {
      cb(rect);
    }
  });
}

export function createSafeMeasureElement<
  TScrollElement extends Element,
  TItemElement extends Element,
>(fallbackSize: (index: number) => number) {
  return (
    element: TItemElement,
    entry: ResizeObserverEntry | undefined,
    instance: Virtualizer<TScrollElement, TItemElement>,
  ): number => {
    const measured = defaultMeasureElement(element, entry, instance);
    if (measured > 0) return measured;
    const rawIndex = element.getAttribute("data-index");
    const index = rawIndex === null ? 0 : Number(rawIndex);
    return fallbackSize(Number.isFinite(index) ? index : 0);
  };
}
