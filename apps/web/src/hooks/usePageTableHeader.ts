import { useLayoutEffect, useRef, type RefObject } from "react";

export function pageTableHeaderOffset(
  pageTop: number,
  tableTop: number,
  tableHeight: number,
  headerHeight: number,
): number {
  return Math.max(0, Math.min(pageTop - tableTop, tableHeight - headerHeight));
}

export function usePageTableHeader<Header extends HTMLElement = HTMLDivElement>(
  pageRef: RefObject<HTMLElement | null> | undefined,
  tableRef: RefObject<HTMLElement | null>,
) {
  const headerRef = useRef<Header | null>(null);
  useLayoutEffect(() => {
    const header = headerRef.current;
    const table = tableRef.current;
    const page = pageRef ? pageRef.current : table?.closest("main");
    if (!page || !table || !header) return;
    const originalTransform = header.style.transform;
    let frame: number | null = null;
    const measure = () => {
      const offset = pageTableHeaderOffset(
        page.getBoundingClientRect().top + page.clientTop,
        table.getBoundingClientRect().top + table.clientTop,
        table.clientHeight,
        header.offsetHeight,
      );
      header.style.transform = `translateY(${offset}px)`;
    };
    const schedule = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        measure();
      });
    };
    measure();
    page.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    observer?.observe(page);
    observer?.observe(table);
    observer?.observe(header);
    for (const child of page.children) observer?.observe(child);
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      page.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      observer?.disconnect();
      header.style.transform = originalTransform;
    };
  });
  return headerRef;
}
