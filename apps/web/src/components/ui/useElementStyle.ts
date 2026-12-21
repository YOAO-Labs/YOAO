import { useCallback, useLayoutEffect, useRef } from "react";
import type { CSSProperties, MutableRefObject, Ref } from "react";

const UNITLESS_NUMBER_PROPS = new Set([
  "animationIterationCount",
  "aspectRatio",
  "borderImageOutset",
  "borderImageSlice",
  "borderImageWidth",
  "boxFlex",
  "boxFlexGroup",
  "boxOrdinalGroup",
  "columnCount",
  "columns",
  "flex",
  "flexGrow",
  "flexNegative",
  "flexOrder",
  "flexPositive",
  "flexShrink",
  "fontWeight",
  "gridArea",
  "gridColumn",
  "gridColumnEnd",
  "gridColumnStart",
  "gridRow",
  "gridRowEnd",
  "gridRowStart",
  "lineClamp",
  "lineHeight",
  "opacity",
  "order",
  "orphans",
  "scale",
  "tabSize",
  "widows",
  "zIndex",
  "zoom",
]);

function toKebabCase(name: string) {
  return name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

function serializeStyleValue(name: string, value: string | number) {
  if (typeof value === "number" && value !== 0 && !UNITLESS_NUMBER_PROPS.has(name)) {
    return `${value}px`;
  }
  return String(value);
}

function setRef<T>(ref: Ref<T> | undefined, value: T | null) {
  if (!ref) return;
  if (typeof ref === "function") {
    ref(value);
  } else {
    (ref as MutableRefObject<T | null>).current = value;
  }
}

function applyElementStyle<T extends HTMLElement | SVGElement>(
  element: T,
  style: CSSProperties | undefined,
  appliedKeys: Set<string>,
): Set<string> {
  const nextKeys = new Set(Object.keys(style ?? {}));
  for (const key of appliedKeys) {
    if (!nextKeys.has(key)) {
      element.style.removeProperty(key.startsWith("--") ? key : toKebabCase(key));
    }
  }

  if (style) {
    for (const [key, rawValue] of Object.entries(style)) {
      const value = rawValue as string | number | null | undefined;
      const propertyName = key.startsWith("--") ? key : toKebabCase(key);
      if (value == null || value === "") {
        element.style.removeProperty(propertyName);
      } else {
        element.style.setProperty(propertyName, serializeStyleValue(key, value));
      }
    }
  }

  return nextKeys;
}

export function useElementStyle<T extends HTMLElement | SVGElement>(
  style: CSSProperties | undefined,
  forwardedRef?: Ref<T>,
) {
  const elementRef = useRef<T | null>(null);
  const styleRef = useRef<CSSProperties | undefined>(style);
  styleRef.current = style;
  const appliedKeysRef = useRef<Set<string>>(new Set());

  const ref = useCallback(
    (el: T | null) => {
      const previous = elementRef.current;
      if (previous !== el) {
        if (previous) {
          applyElementStyle(previous, undefined, appliedKeysRef.current);
        }
        elementRef.current = el;
        appliedKeysRef.current = new Set();
        if (el) {
          appliedKeysRef.current = applyElementStyle(el, styleRef.current, appliedKeysRef.current);
        }
      }
      setRef(forwardedRef, el);
    },
    [forwardedRef],
  );

  useLayoutEffect(() => {
    const element = elementRef.current;
    if (!element) return;
    appliedKeysRef.current = applyElementStyle(element, style, appliedKeysRef.current);
  }, [style]);

  return ref;
}
