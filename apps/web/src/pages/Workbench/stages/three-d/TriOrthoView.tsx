import { useCallback, useEffect, useRef, useState } from "react";
import * as THREE from "three";

import { BOX_FRONT_FACE_EDGES, boxAxisWorldDir, psrToCorners } from "./geometry/box3d";
import { BOX_EDGES } from "./geometry/projection";
import {
  VIEW_AXES,
  frameOrtho,
  FRAME_MARGIN,
  TRI_ZOOM_DEFAULT,
  stepTriZoom,
  dragBody,
  dragHandle,
  dragRotation,
  isPointInProjectedQuad,
  type TriView,
  type Handle,
  type Psr,
} from "./geometry/triview";
import type { SceneBox } from "./PointCloudScene";

export interface TriSelected {
  center: [number, number, number];
  size: [number, number, number];
  rotation: [number, number, number];
  color: string;
}

const TRI_OVERLAY = "absolute inset-0 z-local-1";
const TRI_OVERLAY_INTERACTIVE =
  "pointer-events-auto focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";
const TRI_OVERLAY_INACTIVE = "pointer-events-none";
const TRI_ANGLE_HUD =
  "absolute left-1/2 top-1/2 z-local-3 min-w-[104px] flex items-baseline justify-center gap-[7px] px-2.5 py-1.5 -translate-x-1/2 -translate-y-1/2 border border-canvas-selection rounded-sm bg-black/56 shadow-[0_0_14px_var(--sc-canvas-selection)]/20 text-canvas-selection font-mono pointer-events-none before:absolute before:left-2 before:right-2 before:h-px before:top-1 before:bg-canvas-selection/45 before:content-[''] after:absolute after:left-2 after:right-2 after:h-px after:bottom-[3px] after:bg-canvas-selection/45 after:content-['']";
const TRI_ANGLE_LABEL = "text-xs text-muted-foreground";
const TRI_ANGLE_VALUE = "text-xs font-semibold text-canvas-selection";

interface TriOrthoViewProps {
  view: TriView;
  selected: TriSelected | null;
  overviewBox?: Psr | null;
  boxes?: readonly SceneBox[];
  frozen: Psr | null;
  editable: boolean;
  zoom: number;
  vicinityMargin?: number;
  showHeadingIndicator?: boolean;
  showEdgeDimensions?: boolean;
  onZoomChange: (zoom: number) => void;
  onSelectBox?: (id: string, opts?: { shift?: boolean }) => void;
  onOverviewPan?: (view: TriView, dU: number, dV: number) => void;
  onOverviewReset?: () => void;
  onDragStart: (startPsr: Psr) => void;
  onDragMove: (psr: Psr) => void;
  onDragEnd: (psr: Psr) => void;
  onDragCancel?: () => void;
}

type Grab = Handle | "rot" | "body";

const HANDLE_TOL = 9;
const ROT_TOL = 10;
const HANDLE_SZ = 6;
const KNOB_EXT = 22;
const KNOB_R = 4;
const RESIZE_ORDER: Handle[] = ["ne", "nw", "se", "sw", "e", "w", "n", "s"];
const ROT_SIGN: Record<TriView, 1 | -1> = { top: 1, side: -1, front: 1 };
const CURSOR: Record<Handle, string> = {
  e: "ew-resize",
  w: "ew-resize",
  n: "ns-resize",
  s: "ns-resize",
  ne: "nesw-resize",
  sw: "nesw-resize",
  nw: "nwse-resize",
  se: "nwse-resize",
};
const ANGLE_LABEL: Record<TriView, string> = {
  top: "Yaw",
  side: "Pitch",
  front: "Roll",
};
const DEG = Math.PI / 180;
const WHEEL_ZOOM_THRESHOLD = 80;

function shortestAngleDelta(current: number, start: number) {
  let delta = current - start;
  while (delta > Math.PI) delta -= Math.PI * 2;
  while (delta < -Math.PI) delta += Math.PI * 2;
  return delta;
}

function formatSignedDeg(rad: number, whole = false) {
  const deg = (rad * 180) / Math.PI;
  const abs = Math.abs(deg);
  const text = whole ? String(Math.round(abs)) : abs >= 10 ? abs.toFixed(1) : abs.toFixed(2);
  return `${deg >= 0 ? "+" : "-"}${text}°`;
}

const VIEW_DIM_LABELS: Record<TriView, { uLabel: string; vLabel: string }> = {
  top: { uLabel: "L", vLabel: "W" },
  side: { uLabel: "L", vLabel: "H" },
  front: { uLabel: "W", vLabel: "H" },
};

function drawDimPill(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  cssW: number,
  cssH: number,
) {
  ctx.save();
  ctx.font = "600 10px ui-monospace, SFMono-Regular, Menlo, monospace";
  const textW = ctx.measureText(text).width;
  const padX = 4;
  const boxW = textW + padX * 2;
  const boxH = 15;
  const clampedX = Math.max(boxW / 2 + 4, Math.min(cssW - boxW / 2 - 4, x));
  const clampedY = Math.max(boxH / 2 + 4, Math.min(cssH - boxH / 2 - 4, y));
  ctx.fillStyle = "rgba(0, 0, 0, 0.68)";
  ctx.fillRect(clampedX - boxW / 2, clampedY - boxH / 2, boxW, boxH);
  ctx.fillStyle = "#ffffff";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, clampedX, clampedY + 0.5);
  ctx.restore();
}

function projectBox(
  view: TriView,
  selected: TriSelected,
  ref: Psr,
  cssW: number,
  cssH: number,
  zoom: number,
  vicinityMargin: number,
) {
  const { u, v } = VIEW_AXES[view];
  const { halfW } = frameOrtho(ref.size, view, cssW / cssH, vicinityMargin, zoom);
  const s = cssW / 2 / halfW;
  const refU = boxAxisWorldDir(ref.rotation, u);
  const refV = boxAxisWorldDir(ref.rotation, v);
  const refC = new THREE.Vector3(ref.center[0], ref.center[1], ref.center[2]);
  const boxU = boxAxisWorldDir(selected.rotation, u);
  const boxV = boxAxisWorldDir(selected.rotation, v);
  const boxC = new THREE.Vector3(selected.center[0], selected.center[1], selected.center[2]);
  const hu = selected.size[u] / 2;
  const hv = selected.size[v] / 2;

  const toScreen = (w: THREE.Vector3): [number, number] => {
    const d = w.clone().sub(refC);
    return [cssW / 2 + d.dot(refU) * s, cssH / 2 - d.dot(refV) * s];
  };
  const at = (su: number, sv: number) =>
    toScreen(
      boxC
        .clone()
        .addScaledVector(boxU, su * hu)
        .addScaledVector(boxV, sv * hv),
    );
  const ne = at(1, 1);
  const nw = at(-1, 1);
  const sw = at(-1, -1);
  const se = at(1, -1);
  const mid = (a: [number, number], b: [number, number]): [number, number] => [
    (a[0] + b[0]) / 2,
    (a[1] + b[1]) / 2,
  ];
  const center = toScreen(boxC);
  const handlePts: Record<Handle, [number, number]> = {
    ne,
    nw,
    sw,
    se,
    e: mid(ne, se),
    w: mid(nw, sw),
    n: mid(ne, nw),
    s: mid(se, sw),
  };
  const eMid = handlePts.e;
  const dx = eMid[0] - center[0];
  const dy = eMid[1] - center[1];
  const len = Math.hypot(dx, dy) || 1;
  const rotKnob: [number, number] = [
    eMid[0] + (dx / len) * KNOB_EXT,
    eMid[1] + (dy / len) * KNOB_EXT,
  ];
  return { s, center, corners: [ne, nw, sw, se] as [number, number][], handlePts, rotKnob };
}

function hitTest(px: number, py: number, proj: ReturnType<typeof projectBox>): Grab | null {
  const [kx, ky] = proj.rotKnob;
  if (Math.abs(px - kx) <= ROT_TOL && Math.abs(py - ky) <= ROT_TOL) return "rot";
  for (const h of RESIZE_ORDER) {
    const [hx, hy] = proj.handlePts[h];
    if (Math.abs(px - hx) <= HANDLE_TOL && Math.abs(py - hy) <= HANDLE_TOL) return h;
  }
  if (isPointInProjectedQuad(px, py, proj.corners)) return "body";
  return null;
}

export function TriOrthoView({
  view,
  selected,
  overviewBox = null,
  boxes = [],
  frozen,
  editable,
  zoom,
  vicinityMargin = FRAME_MARGIN,
  showHeadingIndicator = true,
  showEdgeDimensions = true,
  onZoomChange,
  onSelectBox,
  onOverviewPan,
  onOverviewReset,
  onDragStart,
  onDragMove,
  onDragEnd,
  onDragCancel,
}: TriOrthoViewProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [angleHud, setAngleHud] = useState<{ label: string; value: string } | null>(null);
  const overviewHitBoxesRef = useRef<
    { id: string; x0: number; y0: number; x1: number; y1: number; area: number }[]
  >([]);
  const dragRef = useRef<
    | {
        kind: "resize";
        handle: Handle;
        startPsr: Psr;
        s0: number;
        startX: number;
        startY: number;
        last: Psr;
      }
    | {
        kind: "body";
        startPsr: Psr;
        s0: number;
        startX: number;
        startY: number;
        moved: boolean;
        last: Psr;
      }
    | {
        kind: "rot";
        startPsr: Psr;
        cxC: number;
        cyC: number;
        startAng: number;
        sign: 1 | -1;
        last: Psr;
      }
    | {
        kind: "pan";
        s0: number;
        startX: number;
        startY: number;
        lastX: number;
        lastY: number;
        moved: boolean;
      }
    | null
  >(null);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const parent = canvas?.parentElement;
    if (!canvas || !parent) return;
    const cssW = parent.clientWidth;
    const cssH = parent.clientHeight;
    if (!cssW || !cssH) return;

    const dpr = window.devicePixelRatio || 1;
    const pixelW = Math.round(cssW * dpr);
    const pixelH = Math.round(cssH * dpr);
    if (canvas.width !== pixelW) canvas.width = pixelW;
    if (canvas.height !== pixelH) canvas.height = pixelH;
    const styleW = `${cssW}px`;
    const styleH = `${cssH}px`;
    if (canvas.style.width !== styleW) canvas.style.width = styleW;
    if (canvas.style.height !== styleH) canvas.style.height = styleH;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    overviewHitBoxesRef.current = [];
    if (!selected) {
      if (!overviewBox || boxes.length === 0) return;
      const { u, v } = VIEW_AXES[view];
      const { halfW } = frameOrtho(overviewBox.size, view, cssW / cssH, 0, zoom);
      const s = cssW / 2 / halfW;
      const refU = overviewBox.center[u];
      const refV = overviewBox.center[v];
      for (const box of boxes) {
        const corners = psrToCorners(box.center, box.size, box.rotation);
        const projected = corners.map(
          (corner) =>
            [
              cssW / 2 + (corner.getComponent(u) - refU) * s,
              cssH / 2 - (corner.getComponent(v) - refV) * s,
            ] as [number, number],
        );
        let x0 = Infinity;
        let y0 = Infinity;
        let x1 = -Infinity;
        let y1 = -Infinity;
        for (const [px, py] of projected) {
          if (px < x0) x0 = px;
          if (py < y0) y0 = py;
          if (px > x1) x1 = px;
          if (py > y1) y1 = py;
        }
        if (x1 < 0 || x0 > cssW || y1 < 0 || y0 > cssH) continue;
        ctx.save();
        ctx.strokeStyle = box.color;
        ctx.globalAlpha = 0.85;
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        for (const [i, j] of BOX_EDGES) {
          ctx.moveTo(projected[i][0], projected[i][1]);
          ctx.lineTo(projected[j][0], projected[j][1]);
        }
        ctx.stroke();
        if (showHeadingIndicator) {
          ctx.globalAlpha = 1;
          ctx.lineWidth = 2;
          ctx.beginPath();
          for (const [i, j] of BOX_FRONT_FACE_EDGES) {
            ctx.moveTo(projected[i][0], projected[i][1]);
            ctx.lineTo(projected[j][0], projected[j][1]);
          }
          ctx.stroke();
        }
        ctx.restore();
        const pad = 4;
        overviewHitBoxesRef.current.push({
          id: box.id,
          x0: x0 - pad,
          y0: y0 - pad,
          x1: x1 + pad,
          y1: y1 + pad,
          area: Math.max(1, (x1 - x0) * (y1 - y0)),
        });
      }
      return;
    }

    const ref = frozen ?? selected;
    const proj = projectBox(view, selected, ref, cssW, cssH, zoom, vicinityMargin);
    const [a, b, c, d] = proj.corners;
    ctx.strokeStyle = selected.color;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(a[0], a[1]);
    ctx.lineTo(b[0], b[1]);
    ctx.lineTo(c[0], c[1]);
    ctx.lineTo(d[0], d[1]);
    ctx.closePath();
    ctx.stroke();

    if (showHeadingIndicator) {
      ctx.save();
      ctx.strokeStyle = selected.color;
      if (view === "front") {
        ctx.globalAlpha = 0.45;
        ctx.lineWidth = 1.25;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(a[0], a[1]);
        ctx.lineTo(c[0], c[1]);
        ctx.moveTo(b[0], b[1]);
        ctx.lineTo(d[0], d[1]);
        ctx.stroke();
      } else {
        ctx.lineWidth = 2.75;
        ctx.beginPath();
        ctx.moveTo(a[0], a[1]);
        ctx.lineTo(d[0], d[1]);
        ctx.stroke();

        const eMid = proj.handlePts.e;
        const ux = eMid[0] - proj.center[0];
        const uy = eMid[1] - proj.center[1];
        const uLen = Math.hypot(ux, uy) || 1;
        const nx = ux / uLen;
        const ny = uy / uLen;
        const px = -ny;
        const py = nx;
        const tipX = eMid[0] + nx * 13;
        const tipY = eMid[1] + ny * 13;
        const baseX = eMid[0] + nx * 7;
        const baseY = eMid[1] + ny * 7;
        ctx.lineWidth = 1.75;
        ctx.beginPath();
        ctx.moveTo(eMid[0], eMid[1]);
        ctx.lineTo(tipX, tipY);
        ctx.moveTo(baseX + px * 4.5, baseY + py * 4.5);
        ctx.lineTo(tipX, tipY);
        ctx.lineTo(baseX - px * 4.5, baseY - py * 4.5);
        ctx.stroke();
      }
      ctx.restore();
    }

    if (showEdgeDimensions) {
      const { u, v } = VIEW_AXES[view];
      const labels = VIEW_DIM_LABELS[view];
      const sMid = proj.handlePts.s;
      const wMid = proj.handlePts.w;
      const sx = sMid[0] - proj.center[0];
      const sy = sMid[1] - proj.center[1];
      const sLen = Math.hypot(sx, sy) || 1;
      drawDimPill(
        ctx,
        `${labels.uLabel} ${selected.size[u].toFixed(2)}m`,
        sMid[0] + (sx / sLen) * 16,
        sMid[1] + (sy / sLen) * 16,
        cssW,
        cssH,
      );
      const wx = wMid[0] - proj.center[0];
      const wy = wMid[1] - proj.center[1];
      const wLen = Math.hypot(wx, wy) || 1;
      drawDimPill(
        ctx,
        `${labels.vLabel} ${selected.size[v].toFixed(2)}m`,
        wMid[0] + (wx / wLen) * 24,
        wMid[1] + (wy / wLen) * 24,
        cssW,
        cssH,
      );
    }

    if (!editable) return;
    ctx.fillStyle = selected.color;
    for (const h of RESIZE_ORDER) {
      const [hx, hy] = proj.handlePts[h];
      ctx.fillRect(hx - HANDLE_SZ / 2, hy - HANDLE_SZ / 2, HANDLE_SZ, HANDLE_SZ);
    }
    ctx.beginPath();
    ctx.moveTo(proj.center[0], proj.center[1]);
    ctx.lineTo(proj.rotKnob[0], proj.rotKnob[1]);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(proj.rotKnob[0], proj.rotKnob[1], KNOB_R, 0, Math.PI * 2);
    ctx.fill();
  }, [
    view,
    selected,
    overviewBox,
    boxes,
    frozen,
    editable,
    zoom,
    vicinityMargin,
    showHeadingIndicator,
    showEdgeDimensions,
  ]);

  useEffect(() => {
    draw();
  }, [draw]);

  useEffect(() => {
    const parent = canvasRef.current?.parentElement;
    if (!parent) return;
    const ro = new ResizeObserver(() => draw());
    ro.observe(parent);
    return () => ro.disconnect();
  }, [draw]);

  const propsRef = useRef({
    view,
    selected,
    overviewBox,
    editable,
    zoom,
    vicinityMargin,
    onZoomChange,
    onSelectBox,
    onOverviewPan,
    onOverviewReset,
    onDragStart,
    onDragMove,
    onDragEnd,
    onDragCancel,
  });
  propsRef.current = {
    view,
    selected,
    overviewBox,
    editable,
    zoom,
    vicinityMargin,
    onZoomChange,
    onSelectBox,
    onOverviewPan,
    onOverviewReset,
    onDragStart,
    onDragMove,
    onDragEnd,
    onDragCancel,
  };
  const wheelDeltaRef = useRef({ value: 0, sign: 0 });

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const hitOverviewBox = (px: number, py: number): string | null => {
      let hitId: string | null = null;
      let hitArea = Infinity;
      for (const box of overviewHitBoxesRef.current) {
        if (px >= box.x0 && px <= box.x1 && py >= box.y0 && py <= box.y1 && box.area < hitArea) {
          hitArea = box.area;
          hitId = box.id;
        }
      }
      return hitId;
    };

    const onMove = (e: MouseEvent) => {
      const dr = dragRef.current;
      if (!dr) return;
      const { view, onDragMove, onOverviewPan } = propsRef.current;
      if (dr.kind === "pan") {
        const dx = e.clientX - dr.startX;
        const dy = e.clientY - dr.startY;
        if (!dr.moved && Math.hypot(dx, dy) < 3) return;
        dr.moved = true;
        canvas.style.cursor = "grabbing";
        const stepX = e.clientX - dr.lastX;
        const stepY = e.clientY - dr.lastY;
        dr.lastX = e.clientX;
        dr.lastY = e.clientY;
        onOverviewPan?.(view, -stepX / dr.s0, stepY / dr.s0);
        return;
      }
      let psr: Psr;
      if (dr.kind === "resize") {
        const dU = (e.clientX - dr.startX) / dr.s0;
        const dV = -(e.clientY - dr.startY) / dr.s0;
        psr = dragHandle(dr.startPsr, view, dr.handle, dU, dV);
      } else if (dr.kind === "body") {
        const dx = e.clientX - dr.startX;
        const dy = e.clientY - dr.startY;
        if (!dr.moved && Math.hypot(dx, dy) < 2) return;
        dr.moved = true;
        psr = dragBody(dr.startPsr, view, dx / dr.s0, -dy / dr.s0);
      } else {
        const ang = Math.atan2(-(e.clientY - dr.cyC), e.clientX - dr.cxC);
        let delta = dr.sign * shortestAngleDelta(ang, dr.startAng);
        if (e.shiftKey) delta = Math.round(delta / DEG) * DEG;
        psr = dragRotation(dr.startPsr, view, delta);
        setAngleHud({ label: ANGLE_LABEL[view], value: formatSignedDeg(delta, e.shiftKey) });
      }
      dr.last = psr;
      onDragMove(psr);
    };
    const onUp = (e: MouseEvent) => {
      const dr = dragRef.current;
      if (!dr) return;
      dragRef.current = null;
      setAngleHud(null);
      canvas.style.cursor = "default";
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      if (dr.kind === "pan") {
        if (!dr.moved) {
          const rect = canvas.getBoundingClientRect();
          const hitId = hitOverviewBox(e.clientX - rect.left, e.clientY - rect.top);
          if (hitId) propsRef.current.onSelectBox?.(hitId, { shift: e.shiftKey });
        }
        return;
      }
      if (dr.kind === "body" && !dr.moved) {
        propsRef.current.onDragCancel?.();
        return;
      }
      propsRef.current.onDragEnd(dr.last);
    };

    const onDown = (e: MouseEvent) => {
      if (e.button !== 0) return;
      const { view, selected, overviewBox, editable, zoom, vicinityMargin, onDragStart } =
        propsRef.current;
      if (!selected) {
        if (!overviewBox) return;
        const rect = canvas.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        canvas.focus({ preventScroll: true });
        const { halfW } = frameOrtho(overviewBox.size, view, rect.width / rect.height, 0, zoom);
        const s0 = rect.width / 2 / halfW;
        e.preventDefault();
        dragRef.current = {
          kind: "pan",
          s0,
          startX: e.clientX,
          startY: e.clientY,
          lastX: e.clientX,
          lastY: e.clientY,
          moved: false,
        };
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
        return;
      }
      canvas.focus({ preventScroll: true });
      if (!editable) return;
      const rect = canvas.getBoundingClientRect();
      const proj = projectBox(
        view,
        selected,
        selected,
        rect.width,
        rect.height,
        zoom,
        vicinityMargin,
      );
      const grab = hitTest(e.clientX - rect.left, e.clientY - rect.top, proj);
      if (!grab) return;
      e.preventDefault();
      const startPsr: Psr = {
        center: selected.center,
        size: selected.size,
        rotation: selected.rotation,
      };
      if (grab === "rot") {
        const cxC = rect.left + proj.center[0];
        const cyC = rect.top + proj.center[1];
        const startAng = Math.atan2(-(e.clientY - cyC), e.clientX - cxC);
        dragRef.current = {
          kind: "rot",
          startPsr,
          cxC,
          cyC,
          startAng,
          sign: ROT_SIGN[view],
          last: startPsr,
        };
        setAngleHud({ label: ANGLE_LABEL[view], value: "+0.00°" });
      } else if (grab === "body") {
        dragRef.current = {
          kind: "body",
          startPsr,
          s0: proj.s,
          startX: e.clientX,
          startY: e.clientY,
          moved: false,
          last: startPsr,
        };
        canvas.style.cursor = "grabbing";
        setAngleHud(null);
      } else {
        dragRef.current = {
          kind: "resize",
          handle: grab,
          startPsr,
          s0: proj.s,
          startX: e.clientX,
          startY: e.clientY,
          last: startPsr,
        };
        setAngleHud(null);
      }
      onDragStart(startPsr);
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    };

    const onDoubleClick = () => {
      const { selected, overviewBox, onOverviewReset } = propsRef.current;
      if (!selected && overviewBox) onOverviewReset?.();
    };

    const onHover = (e: MouseEvent) => {
      const { view, selected, overviewBox, editable, zoom, vicinityMargin } = propsRef.current;
      if (dragRef.current) return;
      if (!selected) {
        if (!overviewBox) return;
        const rect = canvas.getBoundingClientRect();
        const hitId = hitOverviewBox(e.clientX - rect.left, e.clientY - rect.top);
        canvas.style.cursor = hitId ? "pointer" : "grab";
        return;
      }
      if (!editable) return;
      const rect = canvas.getBoundingClientRect();
      const proj = projectBox(
        view,
        selected,
        selected,
        rect.width,
        rect.height,
        zoom,
        vicinityMargin,
      );
      const grab = hitTest(e.clientX - rect.left, e.clientY - rect.top, proj);
      canvas.style.cursor =
        grab === "rot" ? "grab" : grab === "body" ? "move" : grab ? CURSOR[grab] : "default";
    };

    const onWheel = (e: WheelEvent) => {
      const { selected, overviewBox, zoom, onZoomChange } = propsRef.current;
      if ((!selected && !overviewBox) || dragRef.current) return;
      e.preventDefault();
      canvas.focus({ preventScroll: true });
      const linePx = 16;
      const pagePx = canvas.parentElement?.clientHeight ?? 240;
      const delta = e.deltaY * (e.deltaMode === 1 ? linePx : e.deltaMode === 2 ? pagePx : 1);
      if (!Number.isFinite(delta) || delta === 0) return;
      const sign = Math.sign(delta);
      if (wheelDeltaRef.current.sign !== sign) {
        wheelDeltaRef.current = { value: 0, sign };
      }
      wheelDeltaRef.current.value += delta;
      if (Math.abs(wheelDeltaRef.current.value) < WHEEL_ZOOM_THRESHOLD) return;
      wheelDeltaRef.current.value -= sign * WHEEL_ZOOM_THRESHOLD;
      onZoomChange(stepTriZoom(zoom, sign < 0 ? 1 : -1));
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const { selected, overviewBox, zoom, onZoomChange } = propsRef.current;
      if ((!selected && !overviewBox) || dragRef.current) return;
      const direction = e.key === "+" || e.key === "=" ? 1 : e.key === "-" ? -1 : null;
      if (direction !== null && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        e.stopImmediatePropagation();
        onZoomChange(stepTriZoom(zoom, direction));
      } else if (e.code === "Digit0" && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        e.stopImmediatePropagation();
        onZoomChange(TRI_ZOOM_DEFAULT);
      }
    };

    canvas.addEventListener("mousedown", onDown);
    canvas.addEventListener("dblclick", onDoubleClick);
    canvas.addEventListener("mousemove", onHover);
    canvas.addEventListener("wheel", onWheel, { passive: false });
    canvas.addEventListener("keydown", onKeyDown);
    return () => {
      canvas.removeEventListener("mousedown", onDown);
      canvas.removeEventListener("dblclick", onDoubleClick);
      canvas.removeEventListener("mousemove", onHover);
      canvas.removeEventListener("wheel", onWheel);
      canvas.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, []);

  const interactive = Boolean(selected || overviewBox);

  return (
    <>
      <canvas
        ref={canvasRef}
        tabIndex={interactive ? 0 : -1}
        aria-label={`${view === "top" ? "俯视" : view === "side" ? "侧视" : "正视"}${selected ? "精修" : "概览"}视图，缩放 ${Math.round(zoom * 100)}%`}
        className={`${TRI_OVERLAY} ${interactive ? TRI_OVERLAY_INTERACTIVE : TRI_OVERLAY_INACTIVE}`}
      />
      {angleHud && (
        <div className={TRI_ANGLE_HUD} aria-hidden="true">
          <span className={TRI_ANGLE_LABEL}>Δ{angleHud.label}</span>
          <span className={TRI_ANGLE_VALUE}>{angleHud.value}</span>
        </div>
      )}
    </>
  );
}

export default TriOrthoView;
