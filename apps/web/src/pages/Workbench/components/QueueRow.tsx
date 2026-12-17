import { useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef } from "react";
import { cn } from "@/lib/utils";

export const QUEUE_ROW_HEIGHT = 32;

export interface QueueRowProps extends ComponentPropsWithoutRef<"div"> {
  selected?: boolean;
  tone?: "default" | "danger";
}

export function QueueRow({
  selected = false,
  tone = "default",
  className,
  ...props
}: QueueRowProps) {
  return (
    <div
      {...props}
      className={cn(
        "group/row relative ml-3.5 mr-3.5 flex h-[32px] min-w-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-sm pl-1.5 pr-0.5 transition-colors duration-150 @min-[240px]:ml-4 @min-[240px]:mr-3.5 @min-[240px]:gap-1.5 @min-[240px]:pl-2 @min-[240px]:pr-1",
        selected
          ? "border border-transparent bg-selected ring-1 ring-inset ring-strong/50 before:pointer-events-none before:absolute before:inset-y-1.5 before:left-0 before:w-0.5 before:rounded-full before:bg-foreground before:content-[''] hover:bg-accent"
          : tone === "danger"
            ? "bg-status-danger-soft before:pointer-events-none before:absolute before:inset-y-1.5 before:left-0 before:w-0.5 before:rounded-full before:bg-status-danger before:content-['']"
            : "hover:bg-accent hover:before:pointer-events-none hover:before:absolute hover:before:inset-y-1.5 hover:before:left-0 hover:before:w-0.5 hover:before:rounded-full hover:before:bg-muted-foreground/60 hover:before:content-['']",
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
      if (!(node instanceof Text) || width <= 0) {
        setCompact(null);
        return;
      }
      const range = document.createRange();
      if (typeof range.getBoundingClientRect !== "function") {
        setCompact(null);
        return;
      }
      range.setStart(node, 0);
      range.setEnd(node, node.length);
      setCompact(
        range.getBoundingClientRect().width > width
          ? fitMiddle(node, width - dots.getBoundingClientRect().width)
          : null,
      );
    };
    const observer = new ResizeObserver(update);
    observer.observe(box);
    observer.observe(full);
    let cancelled = false;
    void document.fonts?.ready.then(() => {
      if (!cancelled) update();
    });
    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [line]);
  return (
    <span
      className={cn("relative flex min-w-0 overflow-hidden whitespace-pre", className)}
      title={text}
    >
      <span ref={source} className={cn("min-w-0 overflow-hidden", compact !== null && "opacity-0")}>
        {line}
      </span>
      <span ref={marker} aria-hidden className="pointer-events-none invisible absolute">
        …
      </span>
      {compact !== null && (
        <span aria-hidden className="pointer-events-none absolute inset-x-0 top-0">
          {compact}
        </span>
      )}
    </span>
  );
}
