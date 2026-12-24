import { useState, type CSSProperties } from "react";
import { motion, useReducedMotion, type Transition } from "motion/react";
import type { InferenceUiModeIcon } from "@/api/ml-backends";
import styles from "./WorkbenchToolIcon.module.css";

export type WorkbenchToolAccentGroup = "draw" | "ai" | "track" | "threed";

export const WORKBENCH_TOOL_ICON_IDS = [
  "box",
  "rotated-box",
  "polygon",
  "polyline",
  "keypoint",
  "mask",
  "smart-point",
  "smart-box",
  "smart-scribble",
  "exemplar",
  "magic-box",
  "text-prompt",
  "track",
  "polygon-track",
  "polyline-track",
  "mask-track",
  "3d-box",
  "3d-box-track",
  "3d-point-mask",
  "3d-measure",
] as const;

export type WorkbenchToolIconId = (typeof WORKBENCH_TOOL_ICON_IDS)[number];

const WORKBENCH_TOOL_ICON_ID_SET: ReadonlySet<string> = new Set(WORKBENCH_TOOL_ICON_IDS);

export function isWorkbenchToolIconId(id: string): id is WorkbenchToolIconId {
  return WORKBENCH_TOOL_ICON_ID_SET.has(id);
}

export function cameraTrackIconId(tool: string): WorkbenchToolIconId | null {
  switch (tool) {
    case "box":
      return "track";
    case "polygon":
      return "polygon-track";
    case "rotated-box":
    case "keypoint":
      return tool;
    default:
      return null;
  }
}

const ACCENT_BY_GROUP: Record<WorkbenchToolAccentGroup, string> = {
  draw: "var(--sc-stage-image)",
  ai: "var(--sc-status-info)",
  track: "var(--sc-stage-video)",
  threed: "var(--sc-stage-threed)",
};

const EASE_OUT: [number, number, number, number] = [0.22, 1, 0.36, 1];
const ACTION_T: Transition = { duration: 0.56, ease: EASE_OUT };

function starPath(cx: number, cy: number, r = 4, k = 0.28): string {
  const pts: string[] = [];
  for (let i = 0; i < 8; i++) {
    const a = ((-90 + i * 45) * Math.PI) / 180;
    const rad = i % 2 ? r * k : r;
    pts.push(`${+(cx + rad * Math.cos(a)).toFixed(2)} ${+(cy + rad * Math.sin(a)).toFixed(2)}`);
  }
  return `M${pts[0]}L${pts.slice(1).join("L")}Z`;
}

function regularHexPoints(cx: number, cy: number, r: number): Array<[number, number]> {
  const pts: Array<[number, number]> = [];
  for (let i = 0; i < 6; i++) {
    const a = (i * 60 * Math.PI) / 180;
    pts.push([+(cx + r * Math.cos(a)).toFixed(2), +(cy + r * Math.sin(a)).toFixed(2)]);
  }
  return pts;
}

function pointsToPath(pts: Array<[number, number]>, close = true): string {
  return `M${pts[0][0]} ${pts[0][1]}${pts
    .slice(1)
    .map(([x, y]) => `L${x} ${y}`)
    .join("")}${close ? "Z" : ""}`;
}

export interface WorkbenchToolIconProps {
  id: WorkbenchToolIconId;
  group: WorkbenchToolAccentGroup;
  size?: number;
  active?: boolean;
  hovered?: boolean;
  className?: string;
}

export function StaticToolIcon({
  id,
  group = id.startsWith("3d-") ? "threed" : "draw",
  size = 15,
  className,
}: Pick<WorkbenchToolIconProps, "id" | "size" | "className"> & {
  group?: WorkbenchToolAccentGroup;
}) {
  return <WorkbenchToolIcon id={id} group={group} size={size} className={className} />;
}

const HOSTED_PLUGIN_SVG_ICON_URL_RE = /^\/api\/v1\/plugins\/icons\/[0-9a-f]{64}\.svg$/;

export function isHostedPluginSvgIconUrl(url: string | null | undefined): url is string {
  return typeof url === "string" && HOSTED_PLUGIN_SVG_ICON_URL_RE.test(url);
}

export interface InteractivePresetIconProps {
  icon: InferenceUiModeIcon;
  fallbackToolId: WorkbenchToolIconId;
  group?: WorkbenchToolAccentGroup;
  size?: number;
  active?: boolean;
  hovered?: boolean;
  className?: string;
}

export function InteractivePresetIcon({
  icon,
  fallbackToolId,
  group = "ai",
  size = 18,
  active = false,
  hovered = false,
  className,
}: InteractivePresetIconProps) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  if (icon.kind === "host") {
    const hostId = isWorkbenchToolIconId(icon.id) ? icon.id : fallbackToolId;
    return (
      <WorkbenchToolIcon
        id={hostId}
        group={group}
        size={size}
        active={active}
        hovered={hovered}
        className={className}
      />
    );
  }

  const iconUrl = icon.icon_url;
  if (!isHostedPluginSvgIconUrl(iconUrl) || failedUrl === iconUrl) {
    return (
      <WorkbenchToolIcon
        id={fallbackToolId}
        group={group}
        size={size}
        active={active}
        hovered={hovered}
        className={className}
      />
    );
  }

  const maskStyle = {
    "--preset-icon-size": `${size}px`,
    "--preset-icon-url": `url("${iconUrl}")`,
  } as CSSProperties;

  return (
    <span
      aria-hidden="true"
      data-preset-icon-kind="plugin_svg"
      data-preset-icon-url={iconUrl}
      className={`${styles.presetMaskHost} ${className ?? ""}`}
      // eslint-disable-next-line no-restricted-syntax -- runtime hosted monochrome SVG URL and icon pixel size
      style={maskStyle}
    >
      <span className={styles.presetMaskGlyph} data-preset-icon-mask="" />
      <img
        src={iconUrl}
        alt=""
        aria-hidden="true"
        data-preset-icon-probe=""
        className={styles.presetMaskProbe}
        onLoad={() => setFailedUrl(null)}
        onError={() => setFailedUrl(iconUrl)}
      />
    </span>
  );
}

export function WorkbenchToolIcon({
  id,
  group,
  size = 18,
  active = false,
  hovered = false,
  className,
}: WorkbenchToolIconProps) {
  const reduced = useReducedMotion();
  const play = !reduced && hovered;

  const ink = "currentColor";
  const accent = active
    ? "color-mix(in oklab, currentColor 62%, transparent)"
    : ACCENT_BY_GROUP[group];
  const bgCut = active ? "var(--sc-primary)" : "var(--sc-card)";

  const renderGlyph = () => {
    switch (id) {
      case "box":
        return (
          <g>
            <motion.rect
              x={4}
              y={4}
              width={16}
              height={16}
              fill="none"
              stroke={ink}
              className="[transform-origin:4px_4px]"
              animate={play ? { scale: [0.05, 1] } : { scale: 1 }}
              transition={ACTION_T}
            />
            <rect x={2.5} y={2.5} width={3} height={3} fill={accent} stroke="none" />
            <motion.rect
              x={18.5}
              y={18.5}
              width={3}
              height={3}
              fill={accent}
              stroke="none"
              animate={play ? { x: [-16, 0], y: [-16, 0] } : { x: 0, y: 0 }}
              transition={ACTION_T}
            />
          </g>
        );

      case "rotated-box":
        return (
          <motion.g
            className="[transform-origin:12px_12px]"
            animate={play ? { rotate: [0, 45, 45, 0] } : { rotate: 0 }}
            transition={{ duration: 0.9, times: [0, 0.45, 0.72, 1], ease: EASE_OUT }}
          >
            <rect x={6} y={6} width={12} height={12} fill="none" stroke={ink} />
            <path
              d="M2 12H22M12 2V22"
              fill="none"
              stroke={accent}
              strokeWidth={1.35}
              strokeDasharray="2 2.2"
              strokeLinecap="butt"
            />
            <rect x={10.75} y={10.75} width={2.5} height={2.5} fill={accent} stroke="none" />
          </motion.g>
        );

      case "polygon": {
        const hex = regularHexPoints(12, 12, 9);
        return (
          <g>
            <motion.path
              d={pointsToPath(hex, true)}
              fill="none"
              stroke={ink}
              animate={play ? { pathLength: [0, 1] } : { pathLength: 1 }}
              transition={{ duration: 0.62, ease: EASE_OUT }}
            />
            {hex.map(([x, y], idx) => (
              <motion.rect
                key={idx}
                x={+(x - 1.4).toFixed(2)}
                y={+(y - 1.4).toFixed(2)}
                width={2.8}
                height={2.8}
                fill={accent}
                stroke="none"
                className="origin-center [transform-box:fill-box]"
                animate={
                  play ? { scale: [0, 1.25, 1], opacity: [0, 1, 1] } : { scale: 1, opacity: 1 }
                }
                transition={{ duration: 0.24, delay: idx * 0.085, ease: EASE_OUT }}
              />
            ))}
          </g>
        );
      }

      case "polyline": {
        const pts: Array<[number, number]> = [
          [4, 19],
          [9, 6],
          [15, 18],
          [20, 5],
        ];
        return (
          <g>
            <motion.path
              d={pointsToPath(pts, false)}
              fill="none"
              stroke={ink}
              animate={play ? { pathLength: [0, 1] } : { pathLength: 1 }}
              transition={{ duration: 0.56, ease: EASE_OUT }}
            />
            {pts.map(([x, y], idx) => (
              <motion.rect
                key={idx}
                x={x - 1.5}
                y={y - 1.5}
                width={3}
                height={3}
                fill={accent}
                stroke="none"
                className="origin-center [transform-box:fill-box]"
                animate={
                  play ? { scale: [0, 1.3, 1], opacity: [0, 1, 1] } : { scale: 1, opacity: 1 }
                }
                transition={{ duration: 0.22, delay: idx * 0.12, ease: EASE_OUT }}
              />
            ))}
          </g>
        );
      }

      case "keypoint": {
        const armRest = "M5 9L12 8L19 9";
        const armPose = "M5 5L12 8L19 12";
        const legRest = "M8 21L12 14L16 21";
        const legPose = "M6 20L12 14L18 21";
        const poseTransition: Transition = {
          duration: 0.85,
          times: [0, 0.42, 0.7, 1],
          ease: EASE_OUT,
        };
        return (
          <g>
            <path d="M12 5.5V14" fill="none" stroke={ink} />
            <motion.path
              d={armRest}
              fill="none"
              stroke={ink}
              animate={play ? { d: [armRest, armPose, armPose, armRest] } : { d: armRest }}
              transition={poseTransition}
            />
            <motion.path
              d={legRest}
              fill="none"
              stroke={ink}
              animate={play ? { d: [legRest, legPose, legPose, legRest] } : { d: legRest }}
              transition={poseTransition}
            />
            <rect x={10.4} y={2.4} width={3.2} height={3.2} fill={accent} stroke="none" />
            <rect x={10.7} y={12.7} width={2.6} height={2.6} fill={accent} stroke="none" />
            <motion.rect
              x={3.7}
              y={7.7}
              width={2.6}
              height={2.6}
              fill={accent}
              stroke="none"
              animate={play ? { y: [0, -4, -4, 0] } : { y: 0 }}
              transition={poseTransition}
            />
            <motion.rect
              x={17.7}
              y={7.7}
              width={2.6}
              height={2.6}
              fill={accent}
              stroke="none"
              animate={play ? { y: [0, 3, 3, 0] } : { y: 0 }}
              transition={poseTransition}
            />
            <motion.rect
              x={6.7}
              y={19.7}
              width={2.6}
              height={2.6}
              fill={accent}
              stroke="none"
              animate={play ? { x: [0, -2, -2, 0], y: [0, -1, -1, 0] } : { x: 0, y: 0 }}
              transition={poseTransition}
            />
            <motion.rect
              x={14.7}
              y={19.7}
              width={2.6}
              height={2.6}
              fill={accent}
              stroke="none"
              animate={play ? { x: [0, 2, 2, 0] } : { x: 0 }}
              transition={poseTransition}
            />
          </g>
        );
      }

      case "mask":
        return (
          <g>
            <motion.path
              d="M4.5 8.5L18.5 4.5L5.5 18.5L19.5 14.5"
              fill="none"
              stroke={ink}
              strokeWidth={2.15}
              animate={play ? { pathLength: [0, 1] } : { pathLength: 1 }}
              transition={{ duration: 0.56, ease: EASE_OUT }}
            />
            <motion.path
              d="M7.5 20.5L20 17"
              fill="none"
              stroke={accent}
              strokeWidth={1.6}
              animate={
                play ? { pathLength: [0, 1], opacity: [0.2, 1] } : { pathLength: 1, opacity: 1 }
              }
              transition={{ duration: 0.34, delay: 0.24, ease: EASE_OUT }}
            />
          </g>
        );

      case "smart-point":
        return (
          <g>
            <motion.path
              d="M3 8.5V3H8.5M15.5 3H21V8.5M21 15.5V21H15.5M8.5 21H3V15.5"
              fill="none"
              stroke={ink}
              className="[transform-origin:12px_12px]"
              animate={
                play ? { scale: [0.2, 1.06, 1], opacity: [0.2, 1, 1] } : { scale: 1, opacity: 1 }
              }
              transition={ACTION_T}
            />
            <motion.path
              d="M12 2V5.5M12 18.5V22M2 12H5.5M18.5 12H22"
              fill="none"
              stroke={accent}
              className="[transform-origin:12px_12px]"
              animate={play ? { scale: [0.4, 1], opacity: [0, 1] } : { scale: 1, opacity: 1 }}
              transition={ACTION_T}
            />
            <motion.rect
              x={10.2}
              y={10.2}
              width={3.6}
              height={3.6}
              fill={accent}
              stroke="none"
              className="[transform-origin:12px_12px]"
              animate={play ? { scale: [1, 1.45, 1] } : { scale: 1 }}
              transition={{ duration: 0.36, ease: EASE_OUT }}
            />
          </g>
        );

      case "smart-box":
        return (
          <g>
            <motion.path
              d="M3 8V3H8M16 3H21V8M21 16V21H16M8 21H3V16"
              fill="none"
              stroke={ink}
              className="[transform-origin:3px_3px]"
              animate={play ? { scale: [0.25, 1] } : { scale: 1 }}
              transition={{ duration: 0.42, ease: EASE_OUT }}
            />
            <motion.polygon
              points="12,6 18,12 12,18 6,12"
              fill="none"
              stroke={accent}
              className="[transform-origin:12px_12px]"
              animate={
                play ? { scale: [0, 1.15, 1], opacity: [0, 1, 1] } : { scale: 1, opacity: 1 }
              }
              transition={{ duration: 0.4, delay: 0.18, ease: EASE_OUT }}
            />
          </g>
        );

      case "smart-scribble":
        return (
          <g>
            <motion.path
              d="M3 19L7 11L11 17L15 11L20 16"
              fill="none"
              stroke={ink}
              animate={play ? { pathLength: [0, 1] } : { pathLength: 1 }}
              transition={{ duration: 0.5, ease: EASE_OUT }}
            />
            <motion.path
              d={starPath(17, 6, 4.2, 0.28)}
              fill={accent}
              stroke="none"
              className="[transform-origin:17px_6px]"
              animate={play ? { scale: [0, 1.3, 1], rotate: [0, 45, 0] } : { scale: 1, rotate: 0 }}
              transition={{ duration: 0.36, delay: 0.22, ease: EASE_OUT }}
            />
          </g>
        );

      case "exemplar":
        return (
          <g>
            <motion.path
              d="M11 2H21V12"
              fill="none"
              stroke={accent}
              animate={
                play ? { x: [-6, 0], y: [6, 0], opacity: [0, 1] } : { x: 0, y: 0, opacity: 1 }
              }
              transition={{ duration: 0.44, delay: 0.14, ease: EASE_OUT }}
            />
            <motion.path
              d="M7 5.5H18V16.5"
              fill="none"
              stroke={accent}
              animate={
                play ? { x: [-3.5, 0], y: [3.5, 0], opacity: [0, 1] } : { x: 0, y: 0, opacity: 1 }
              }
              transition={{ duration: 0.4, delay: 0.06, ease: EASE_OUT }}
            />
            <rect x={3} y={9} width={12} height={12} fill="none" stroke={ink} />
            <motion.rect
              x={7.5}
              y={13.5}
              width={3}
              height={3}
              fill={accent}
              stroke="none"
              className="[transform-origin:9px_15px]"
              animate={play ? { scale: [1, 1.4, 1] } : { scale: 1 }}
              transition={{ duration: 0.32, ease: EASE_OUT }}
            />
          </g>
        );

      case "magic-box":
        return (
          <g>
            <rect
              x={2.5}
              y={2.5}
              width={19}
              height={19}
              fill="none"
              stroke={accent}
              strokeWidth={1.3}
              strokeDasharray="2.5 2.5"
              strokeLinecap="butt"
              opacity={0.75}
            />
            <motion.rect
              x={6.5}
              y={6.5}
              width={11}
              height={11}
              fill="none"
              stroke={ink}
              className="[transform-origin:12px_12px]"
              animate={play ? { scale: [1.65, 0.94, 1] } : { scale: 1 }}
              transition={ACTION_T}
            />
            {(
              [
                ["M2.5 2.5L5.5 5.5", 1.5, 1.5],
                ["M21.5 2.5L18.5 5.5", -1.5, 1.5],
                ["M21.5 21.5L18.5 18.5", -1.5, -1.5],
                ["M2.5 21.5L5.5 18.5", 1.5, -1.5],
              ] as const
            ).map(([d, dx, dy], idx) => (
              <motion.path
                key={idx}
                d={d}
                fill="none"
                stroke={accent}
                animate={play ? { x: [0, dx, 0], y: [0, dy, 0] } : { x: 0, y: 0 }}
                transition={ACTION_T}
              />
            ))}
          </g>
        );

      case "text-prompt":
        return (
          <g>
            <rect x={2} y={5} width={20} height={14} fill="none" stroke={ink} />
            <path d="M6 9H12M9 9V15" fill="none" stroke={ink} />
            <motion.path
              d="M15 9V15"
              fill="none"
              stroke={accent}
              animate={play ? { x: [-4, 0], opacity: [0.2, 1, 0.2, 1] } : { x: 0, opacity: 1 }}
              transition={{ duration: 0.62, ease: EASE_OUT }}
            />
            <motion.path
              d={starPath(20, 4, 3.6, 0.28)}
              fill={accent}
              stroke="none"
              className="[transform-origin:20px_4px]"
              animate={play ? { scale: [0, 1.3, 1], rotate: [0, 45, 0] } : { scale: 1, rotate: 0 }}
              transition={{ duration: 0.38, delay: 0.22, ease: EASE_OUT }}
            />
          </g>
        );

      case "track":
        return (
          <g>
            <rect
              x={3}
              y={10}
              width={11}
              height={11}
              fill="none"
              stroke={accent}
              strokeDasharray="2.2 2.2"
              strokeLinecap="butt"
              opacity={0.65}
            />
            <motion.rect
              x={6.5}
              y={6.5}
              width={11}
              height={11}
              fill={bgCut}
              stroke={accent}
              opacity={0.85}
              animate={play ? { x: [-3.5, 0], y: [3.5, 0] } : { x: 0, y: 0 }}
              transition={{ duration: 0.52, ease: EASE_OUT }}
            />
            <motion.rect
              x={10}
              y={3}
              width={11}
              height={11}
              fill={bgCut}
              stroke={ink}
              animate={play ? { x: [-7, 0], y: [7, 0] } : { x: 0, y: 0 }}
              transition={ACTION_T}
            />
          </g>
        );

      case "polygon-track": {
        const echoHex = pointsToPath(regularHexPoints(9, 14.5, 6.2), true);
        const frontHex = pointsToPath(regularHexPoints(14.5, 9, 6.2), true);
        return (
          <g>
            <path
              d={echoHex}
              fill="none"
              stroke={accent}
              strokeDasharray="2.2 2.2"
              strokeLinecap="butt"
              opacity={0.75}
            />
            <motion.path
              d={frontHex}
              fill={bgCut}
              stroke={ink}
              animate={play ? { x: [-5.5, 0], y: [5.5, 0] } : { x: 0, y: 0 }}
              transition={ACTION_T}
            />
          </g>
        );
      }

      case "polyline-track":
        return (
          <g>
            <path
              d="M3 20L8 11L13 18L18 10"
              fill="none"
              stroke={accent}
              strokeDasharray="2.2 2.2"
              strokeLinecap="butt"
              opacity={0.75}
            />
            <motion.path
              d="M6 14L11 5L16 12L21 4"
              fill="none"
              stroke={ink}
              animate={play ? { x: [-3, 0], y: [6, 0] } : { x: 0, y: 0 }}
              transition={ACTION_T}
            />
          </g>
        );

      case "mask-track":
        return (
          <g>
            <polygon
              points="3,14 6,14 6,11 13,11 13,18 10,18 10,21 3,21"
              fill="none"
              stroke={accent}
              strokeDasharray="2.2 2.2"
              strokeLinecap="butt"
              opacity={0.75}
            />
            <motion.polygon
              points="11,6 14,6 14,3 21,3 21,10 18,10 18,13 11,13"
              fill={bgCut}
              stroke={ink}
              animate={play ? { x: [-8, 0], y: [8, 0] } : { x: 0, y: 0 }}
              transition={ACTION_T}
            />
          </g>
        );

      case "3d-box":
        return (
          <motion.g
            className="[transform-origin:12px_21.5px]"
            animate={play ? { scaleY: [0.22, 1.05, 1] } : { scaleY: 1 }}
            transition={ACTION_T}
          >
            <polygon
              points="12,2.5 20.2,7.25 20.2,16.75 12,21.5 3.8,16.75 3.8,7.25"
              fill="none"
              stroke={ink}
            />
            <path d="M12 12V21.2M12 12L20 7.4M12 12L4 7.4" fill="none" stroke={accent} />
            <rect x={10.7} y={6} width={2.6} height={2.6} fill={accent} stroke="none" />
          </motion.g>
        );

      case "3d-box-track":
        return (
          <g>
            <motion.path
              d="M3 20L7 16L11 20L15 16"
              stroke={accent}
              animate={play ? { pathLength: [0, 1] } : { pathLength: 1 }}
              transition={ACTION_T}
            />
            <rect x={1.5} y={18.5} width={3} height={3} fill={accent} />
            <rect x={9.5} y={18.5} width={3} height={3} fill={accent} />
            <motion.g
              animate={play ? { x: [-5, 0], y: [3, 0] } : { x: 0, y: 0 }}
              transition={ACTION_T}
            >
              <path d="M15 2L21.5 5.75V13.25L15 17L8.5 13.25V5.75Z" stroke={ink} />
              <path d="M9 6L15 9.5L21 6M15 9.5V16.5" stroke={accent} />
            </motion.g>
          </g>
        );

      case "3d-point-mask":
        return (
          <g>
            <motion.path
              d="M12 3L21 10L12 21L3 14Z"
              fill="none"
              stroke={ink}
              animate={play ? { pathLength: [0, 1] } : { pathLength: 1 }}
              transition={{ duration: 0.48, ease: EASE_OUT }}
            />
            {[
              [10.8, 6.8, 0.14],
              [7.8, 10.8, 0.2],
              [13.8, 9.8, 0.26],
              [10.8, 13.8, 0.32],
              [7.0, 14.8, 0.38],
              [14.8, 13.8, 0.44],
            ].map(([x, y, delay], idx) => (
              <motion.rect
                key={idx}
                x={x}
                y={y}
                width={2.4}
                height={2.4}
                fill={accent}
                stroke="none"
                className="origin-center [transform-box:fill-box]"
                animate={
                  play ? { scale: [0, 1.4, 1], opacity: [0, 1, 1] } : { scale: 1, opacity: 1 }
                }
                transition={{ duration: 0.24, delay, ease: EASE_OUT }}
              />
            ))}
          </g>
        );

      case "3d-measure":
        return (
          <g>
            <motion.path
              d="M4.5 19.5L19.5 4.5"
              fill="none"
              stroke={ink}
              animate={play ? { pathLength: [0, 1] } : { pathLength: 1 }}
              transition={ACTION_T}
            />
            <motion.path
              d="M8.5 12.5L11.5 15.5M12.5 8.5L15.5 11.5"
              fill="none"
              stroke={accent}
              animate={
                play ? { opacity: [0, 1], pathLength: [0, 1] } : { opacity: 1, pathLength: 1 }
              }
              transition={{ duration: 0.32, delay: 0.26, ease: EASE_OUT }}
            />
            <rect x={3} y={18} width={3.2} height={3.2} fill={accent} stroke="none" />
            <motion.rect
              x={17.8}
              y={3}
              width={3.2}
              height={3.2}
              fill={accent}
              stroke="none"
              animate={play ? { x: [-14.8, 0], y: [15, 0] } : { x: 0, y: 0 }}
              transition={ACTION_T}
            />
          </g>
        );
    }
  };

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      strokeWidth={1.75}
      strokeLinecap="square"
      strokeLinejoin="miter"
      strokeMiterlimit={4}
      aria-hidden="true"
      data-tool-icon={id}
      className={`block shrink-0 overflow-visible ${className ?? ""}`}
    >
      {renderGlyph()}
    </svg>
  );
}
