import { useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef } from "react";
import { cn } from "@/lib/utils";

export const QUEUE_ROW_HEIGHT = 32;

export function QueueRow({ className, ...props }: ComponentPropsWithoutRef<"div">) {
  return (
    <div
      {...props}
      className={cn(
        "relative flex h-[32px] min-w-0 cursor-pointer items-center gap-1 whitespace-nowrap border-b border-border px-1 hover:bg-muted",
        className,
      )}
    />
  );
}

function fitMiddle(node: Text, room: number) {
  if (room <= 0) return "…";
  const range = document.createRange();
  const width = (start: number, end: number) => {
    range.setStart(node, start);
    range.setEnd(node, end);
    return range.getBoundingClientRect().width;
  };
  const fitEdge = (suffix: boolean, budget: number) => {
    let fit = 0;
    let max = node.length;
    while (fit < max) {
      const n = Math.ceil((fit + max) / 2);
      const w = suffix ? width(node.length - n, node.length) : width(0, n);
      if (w <= budget) fit = n;
      else max = n - 1;
    }
    return fit;
  };
  const first = width(0, 1);
  const last = width(node.length - 1, node.length);
  const tailRoom = first <= room ? Math.min(room - first, Math.max(room / 2, last)) : room;
  const tail = node.length - fitEdge(true, tailRoom);
  const head = fitEdge(false, room - width(tail, node.length));
  return `${node.data.slice(0, head)}…${node.data.slice(tail)}`;
}

export function QueueText({ text, className }: { text: string; className?: string }) {
  const line = text.replace(/[\r\n\t]/g, " ");
  const source = useRef<HTMLSpanElement>(null);
  const marker = useRef<HTMLSpanElement>(null);
  const [compact, setCompact] = useState<string | null>(null);
  useLayoutEffect(() => {
    const full = source.current!;
    const dots = marker.current!;
    const box = full.parentElement!;
    const update = () => {
      const width = box.getBoundingClientRect().width;
      const node = full.firstChild;
      setCompact(
        node instanceof Text && width > 0 && full.getBoundingClientRect().width > width
          ? fitMiddle(node, width - dots.getBoundingClientRect().width)
          : null,
      );
    };
    const observer = new ResizeObserver(update);
    observer.observe(box);
    observer.observe(full);
    update();
    return () => observer.disconnect();
  }, [line]);
  return (
    <span
      className={cn("relative flex min-w-0 overflow-hidden whitespace-pre", className)}
      title={text}
    >
      <span ref={source} className={cn("shrink-0", compact !== null && "opacity-0")}>
        {line}
      </span>
      <span ref={marker} aria-hidden className="invisible absolute">
        …
      </span>
      {compact !== null && (
        <span aria-hidden className="absolute inset-x-0">
          {compact}
        </span>
      )}
    </span>
  );
}
