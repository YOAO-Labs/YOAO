import { useId, useRef, useState } from "react";
import { ArrowDown, ArrowUp, ChevronDown, Link2, Plus, Trash2, X } from "lucide-react";
import { Button } from "@/components/shadcn/ui/button";
import { Input } from "@/components/shadcn/ui/input";
import { listStyles } from "@/components/ui/listStyles";
import { cn } from "@/lib/utils";
import { keypointColorByIndex } from "@/pages/Workbench/stage/ImageStageShapes";
import type { KeypointNode, KeypointSchema } from "@/types";
import { SELECT_CONTROL_CLASS } from "./settingsPrimitives";

const EMPTY: KeypointSchema = { nodes: [], edges: [] };
const DRAG_THRESHOLD = 0.02;
const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

export function keypointNodePos(
  node: KeypointNode,
  i: number,
  total: number,
): { x: number; y: number } {
  if (node.x != null && node.y != null) return { x: node.x, y: node.y };
  const angle = (i / Math.max(total, 1)) * Math.PI * 2 - Math.PI / 2;
  return { x: 0.5 + 0.36 * Math.cos(angle), y: 0.5 + 0.36 * Math.sin(angle) };
}

export function KeypointSchemaEditor({
  value,
  onChange,
}: {
  value: KeypointSchema | null | undefined;
  onChange: (next: KeypointSchema) => void;
}) {
  const idPrefix = useId();
  const schema = value ?? EMPTY;
  const { nodes, edges } = schema;

  const svgRef = useRef<SVGSVGElement>(null);
  const [linkFrom, setLinkFrom] = useState<number | null>(null);
  const [edgeFrom, setEdgeFrom] = useState<string>("0");
  const [edgeTo, setEdgeTo] = useState<string>("1");
  const dragRef = useRef<{ idx: number; moved: boolean; startX: number; startY: number } | null>(
    null,
  );

  const patchNode = (idx: number, patch: Partial<KeypointNode>) => {
    onChange({
      nodes: nodes.map((n, i) => (i === idx ? { ...n, ...patch } : n)),
      edges,
    });
  };

  const addNode = () => {
    const i = nodes.length;
    const pos = keypointNodePos({ name: "" }, i, i + 1);
    onChange({
      nodes: [
        ...nodes,
        { name: `node_${i + 1}`, color: keypointColorByIndex(i), x: pos.x, y: pos.y },
      ],
      edges,
    });
  };

  const removeNode = (idx: number) => {
    const nextNodes = nodes.filter((_, i) => i !== idx);
    const nextEdges = edges
      .filter(([i, j]) => i !== idx && j !== idx)
      .map(([i, j]) => [i > idx ? i - 1 : i, j > idx ? j - 1 : j] as [number, number]);
    onChange({ nodes: nextNodes, edges: nextEdges });
    if (linkFrom === idx) setLinkFrom(null);
  };

  const moveNode = (idx: number, dir: -1 | 1) => {
    const j = idx + dir;
    if (j < 0 || j >= nodes.length) return;
    const nextNodes = nodes.slice();
    [nextNodes[idx], nextNodes[j]] = [nextNodes[j], nextNodes[idx]];
    const swap = (k: number) => (k === idx ? j : k === j ? idx : k);
    const nextEdges = edges.map(([i, k]) => [swap(i), swap(k)] as [number, number]);
    onChange({ nodes: nextNodes, edges: nextEdges });
  };

  const addEdge = (a: number, b: number) => {
    if (a === b || a < 0 || b < 0 || a >= nodes.length || b >= nodes.length) return;
    const exists = edges.some(([i, j]) => (i === a && j === b) || (i === b && j === a));
    if (exists) return;
    onChange({ nodes, edges: [...edges, [a, b]] });
  };

  const removeEdge = (idx: number) => {
    onChange({ nodes, edges: edges.filter((_, i) => i !== idx) });
  };

  const toNorm = (clientX: number, clientY: number) => {
    const svg = svgRef.current;
    if (!svg) return null;
    const rect = svg.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    return {
      x: clamp01((clientX - rect.left) / rect.width),
      y: clamp01((clientY - rect.top) / rect.height),
    };
  };

  const onNodePointerDown = (i: number, e: React.PointerEvent) => {
    e.preventDefault();
    (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
    const p = toNorm(e.clientX, e.clientY);
    dragRef.current = { idx: i, moved: false, startX: p?.x ?? 0, startY: p?.y ?? 0 };
  };

  const onSvgPointerMove = (e: React.PointerEvent) => {
    const d = dragRef.current;
    if (!d) return;
    const p = toNorm(e.clientX, e.clientY);
    if (!p) return;
    if (!d.moved && Math.hypot(p.x - d.startX, p.y - d.startY) > DRAG_THRESHOLD) d.moved = true;
    if (d.moved) patchNode(d.idx, { x: p.x, y: p.y });
  };

  const onNodePointerUp = (i: number, e: React.PointerEvent) => {
    const d = dragRef.current;
    dragRef.current = null;
    (e.currentTarget as Element).releasePointerCapture?.(e.pointerId);
    if (!d || d.moved) return;
    if (linkFrom == null) setLinkFrom(i);
    else if (linkFrom !== i) {
      addEdge(linkFrom, i);
      setLinkFrom(null);
    } else setLinkFrom(null);
  };

  return (
    <div className={listStyles.surface}>
      <div className="grid grid-cols-1 lg:grid-cols-[18rem_minmax(0,1fr)]">
        <div className="flex flex-col gap-2.5 border-b border-border p-3 lg:border-e lg:border-b-0">
          <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
            <span>骨骼预览画布</span>
            <span className="tabular-nums">
              {nodes.length} 节点 · {edges.length} 连线
            </span>
          </div>
          <svg
            ref={svgRef}
            viewBox="0 0 100 100"
            role="img"
            aria-label="骨骼模板画布"
            data-testid="keypoint-canvas"
            className="aspect-square w-full touch-none rounded-md border border-border bg-muted text-foreground"
            onPointerMove={onSvgPointerMove}
            onPointerUp={() => {
              dragRef.current = null;
            }}
            onClick={(e) => {
              if (e.target === svgRef.current) setLinkFrom(null);
            }}
          >
            {edges.map(([i, j], idx) => {
              const a = nodes[i];
              const b = nodes[j];
              if (!a || !b) return null;
              const pa = keypointNodePos(a, i, nodes.length);
              const pb = keypointNodePos(b, j, nodes.length);
              return (
                <line
                  key={`edge-${idx}`}
                  x1={pa.x * 100}
                  y1={pa.y * 100}
                  x2={pb.x * 100}
                  y2={pb.y * 100}
                  stroke="currentColor"
                  strokeWidth={1.2}
                  strokeLinecap="round"
                  className="cursor-pointer text-muted-foreground hover:opacity-60"
                  onClick={(e) => {
                    e.stopPropagation();
                    removeEdge(idx);
                  }}
                >
                  <title>点击删除连线</title>
                </line>
              );
            })}
            {nodes.map((n, i) => {
              const p = keypointNodePos(n, i, nodes.length);
              const isLink = linkFrom === i;
              return (
                <g key={`node-${i}`}>
                  <circle
                    cx={p.x * 100}
                    cy={p.y * 100}
                    r={isLink ? 3.8 : 2.9}
                    fill={n.color ?? keypointColorByIndex(i)}
                    stroke={isLink ? "currentColor" : "var(--sc-card)"}
                    strokeWidth={isLink ? 1.2 : 0.8}
                    className="cursor-grab"
                    data-testid={`keypoint-node-${i}`}
                    onPointerDown={(e) => onNodePointerDown(i, e)}
                    onPointerUp={(e) => onNodePointerUp(i, e)}
                  >
                    <title>{n.sublabel ? `${n.name} · ${n.sublabel}` : n.name}</title>
                  </circle>
                  <text
                    x={p.x * 100 + 4.2}
                    y={p.y * 100 + 1.3}
                    fontSize={3.6}
                    fill="currentColor"
                    className="pointer-events-none select-none"
                  >
                    {i + 1}
                  </text>
                </g>
              );
            })}
          </svg>
          <p className="text-xs text-muted-foreground">
            {nodes.length === 0
              ? "在右侧新增节点后，可拖动调整位置或在下方管理连线。"
              : linkFrom != null
                ? `已选中节点 ${linkFrom + 1}，点击另一节点完成连线。`
                : "可拖动节点调整位置，点击两节点连线，或在右侧管理连线。"}
          </p>
        </div>

        <div className="flex min-w-0 flex-col">
          <div className="flex items-center justify-between border-b border-border bg-muted/50 px-3 py-2 text-xs font-medium text-muted-foreground">
            <span className="tabular-nums">关键点节点 ({nodes.length})</span>
            <span className="hidden sm:inline">操作</span>
          </div>

          {nodes.length === 0 ? (
            <div className={listStyles.empty}>
              <p className="text-sm font-medium text-foreground">尚无关键点节点</p>
              <p className="mt-1 text-xs text-muted-foreground">
                点击下方「新增节点」定义骨架结构。
              </p>
            </div>
          ) : (
            <ul className="divide-y divide-border" aria-label="关键点节点列表">
              {nodes.map((node, index) => (
                <li
                  key={index}
                  className="flex flex-wrap items-center gap-2 px-3 py-2 transition-colors hover:bg-muted/40 sm:grid sm:grid-cols-[2rem_minmax(0,1fr)_minmax(0,8rem)_auto]"
                >
                  <span className="w-5 text-end text-xs text-muted-foreground tabular-nums sm:w-auto">
                    {index + 1}
                  </span>

                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <label
                      className="relative inline-flex size-5 shrink-0 cursor-pointer items-center justify-center overflow-hidden rounded-sm border border-strong focus-within:outline-2 focus-within:outline-offset-1 focus-within:outline-ring"
                      title={`节点 ${index + 1} 颜色`}
                    >
                      <svg
                        aria-hidden="true"
                        className="pointer-events-none size-full"
                        viewBox="0 0 16 16"
                      >
                        <rect
                          width="16"
                          height="16"
                          fill={node.color ?? keypointColorByIndex(index)}
                        />
                      </svg>
                      <input
                        type="color"
                        aria-label={`节点 ${index + 1} 颜色`}
                        value={node.color ?? keypointColorByIndex(index)}
                        onChange={(e) => patchNode(index, { color: e.target.value })}
                        className="absolute inset-0 size-full cursor-pointer opacity-0"
                      />
                    </label>
                    <Input
                      aria-label={`节点 ${index + 1} 名称`}
                      value={node.name}
                      placeholder="节点名"
                      onChange={(e) => patchNode(index, { name: e.target.value })}
                      className="h-(--sc-ctrl-h-sm) min-w-0 flex-1 font-mono text-xs"
                    />
                  </div>

                  <Input
                    aria-label={`节点 ${index + 1} 子标签`}
                    value={node.sublabel ?? ""}
                    placeholder="子标签"
                    onChange={(e) => patchNode(index, { sublabel: e.target.value || null })}
                    className="h-(--sc-ctrl-h-sm) w-28 sm:w-full"
                  />

                  <div className="ms-auto flex items-center gap-0.5 sm:ms-0">
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      aria-label={`上移节点 ${node.name || index + 1}`}
                      title="上移"
                      disabled={index === 0}
                      onClick={() => moveNode(index, -1)}
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <ArrowUp aria-hidden="true" />
                    </Button>
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      aria-label={`下移节点 ${node.name || index + 1}`}
                      title="下移"
                      disabled={index === nodes.length - 1}
                      onClick={() => moveNode(index, 1)}
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <ArrowDown aria-hidden="true" />
                    </Button>
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      aria-label={`删除节点 ${node.name || index + 1}`}
                      title="删除节点"
                      onClick={() => removeNode(index)}
                      className="text-muted-foreground hover:bg-status-danger-soft hover:text-status-danger"
                    >
                      <Trash2 aria-hidden="true" />
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}

          <div className="mt-auto space-y-2.5 border-t border-border bg-muted/20 px-3 py-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Button type="button" size="sm" variant="outline" onClick={addNode}>
                <Plus aria-hidden="true" />
                新增节点
              </Button>

              {nodes.length >= 2 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs text-muted-foreground">连线：</span>
                  <div className="relative">
                    <select
                      aria-label="连线起点节点"
                      id={`${idPrefix}-from`}
                      value={edgeFrom}
                      onChange={(e) => setEdgeFrom(e.target.value)}
                      className={cn(
                        SELECT_CONTROL_CLASS,
                        "h-(--sc-ctrl-h-xs) w-auto appearance-none pe-6 text-xs",
                      )}
                    >
                      {nodes.map((n, i) => (
                        <option key={i} value={String(i)}>
                          {i + 1}. {n.name}
                        </option>
                      ))}
                    </select>
                    <ChevronDown
                      aria-hidden="true"
                      className="pointer-events-none absolute top-1/2 right-1.5 size-3 -translate-y-1/2 text-muted-foreground"
                    />
                  </div>
                  <span aria-hidden="true" className="text-xs text-muted-foreground">
                    —
                  </span>
                  <div className="relative">
                    <select
                      aria-label="连线终点节点"
                      id={`${idPrefix}-to`}
                      value={edgeTo}
                      onChange={(e) => setEdgeTo(e.target.value)}
                      className={cn(
                        SELECT_CONTROL_CLASS,
                        "h-(--sc-ctrl-h-xs) w-auto appearance-none pe-6 text-xs",
                      )}
                    >
                      {nodes.map((n, i) => (
                        <option key={i} value={String(i)}>
                          {i + 1}. {n.name}
                        </option>
                      ))}
                    </select>
                    <ChevronDown
                      aria-hidden="true"
                      className="pointer-events-none absolute top-1/2 right-1.5 size-3 -translate-y-1/2 text-muted-foreground"
                    />
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => addEdge(Number(edgeFrom), Number(edgeTo))}
                  >
                    <Link2 aria-hidden="true" />
                    连接
                  </Button>
                </div>
              )}
            </div>

            {edges.length > 0 && (
              <ul className="flex flex-wrap items-center gap-1.5" aria-label="已有骨骼连线">
                {edges.map(([a, b], idx) => {
                  const nameA = nodes[a]?.name ?? `#${a + 1}`;
                  const nameB = nodes[b]?.name ?? `#${b + 1}`;
                  return (
                    <li
                      key={`${a}-${b}-${idx}`}
                      className="inline-flex h-(--sc-ctrl-h-xs) items-center gap-1 rounded-md border border-border bg-card ps-2 pe-1 text-xs text-foreground"
                    >
                      <span className="font-mono tabular-nums">
                        {a + 1}:{nameA} — {b + 1}:{nameB}
                      </span>
                      <button
                        type="button"
                        aria-label={`删除连线 ${nameA} 到 ${nameB}`}
                        onClick={() => removeEdge(idx)}
                        className="inline-flex size-4 items-center justify-center rounded-sm text-muted-foreground hover:text-status-danger focus-visible:outline-2 focus-visible:outline-ring"
                      >
                        <X aria-hidden="true" className="size-3" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
