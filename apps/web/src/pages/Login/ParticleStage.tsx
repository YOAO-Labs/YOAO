import { useEffect, useRef, useState } from "react";
import {
  Cursor,
  CursorContainer,
  CursorFollow,
  CursorProvider,
} from "@animate-ui/react/primitives/cursor";
import { Icon } from "@/components/ui/Icon";
import { scenes } from "./particleModels";
import { startStage, type HoveredSubject } from "./particleRenderer";
import styles from "./LoginPage.module.css";

export function ParticleStage() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const anchor = useRef<HTMLButtonElement>(null);
  const stage = useRef<ReturnType<typeof startStage>>(undefined);
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);
  const [hovered, setHovered] = useState<HoveredSubject | null>(null);
  const [dragging, setDragging] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(() =>
    typeof matchMedia === "function"
      ? matchMedia("(prefers-reduced-motion: reduce)").matches
      : false,
  );

  useEffect(() => {
    if (!canvas.current || !anchor.current) return;
    const instance = startStage({
      canvas: canvas.current,
      anchor: anchor.current,
      onSceneChange: setIndex,
      onPauseChange: setPaused,
      onReducedMotionChange: setReducedMotion,
      onHoverChange: setHovered,
      onDraggingChange: setDragging,
    });
    stage.current = instance;
    return () => instance?.destroy();
  }, []);

  const scene = scenes[index];
  const sceneMode = scene.annotation === "segment" ? "分割" : "标注";
  const isCity = scene.name === "街区";
  const isStreet = scene.name === "路口";
  const rotatable = isCity || isStreet;
  const cursorLabel = dragging
    ? "旋转中"
    : (hovered?.label ??
      (isStreet
        ? "拖动调整视角"
        : isCity
          ? "拖拽 360° 旋转"
          : `${scene.name} · ${scene.dimension} ${sceneMode}`));

  const bindBadgeRef = (el: HTMLDivElement | null) => {
    if (!el) return;
    if (hovered) el.style.setProperty("--cursor-accent", hovered.color);
    else el.style.removeProperty("--cursor-accent");
  };

  const hasActions = !reducedMotion || rotatable;

  return (
    <>
      <canvas ref={canvas} className={styles.canvas} aria-hidden="true" />
      <div className={styles.stage}>
        <div className={styles.stageInteractive}>
          <button
            ref={anchor}
            type="button"
            className={styles.stageSurface}
            data-rotatable={rotatable ? "true" : undefined}
            data-scene={scene.name}
            aria-label={
              isStreet
                ? "路口，3D 标注，拖动或按 Shift 加方向键调整视角，悬停标注，点击取消或清空，左右方向键切换场景"
                : isCity
                  ? `${scene.name}，${scene.dimension} ${sceneMode}，拖拽或按 Shift 加方向键 360 度旋转，悬停生成持续高亮，点击取消或清空，左右方向键切换场景`
                  : `${scene.name}，${scene.dimension} ${sceneMode}，悬停自动生成持续标注框，点击取消或清空，左右方向键切换场景`
            }
            aria-keyshortcuts={
              isStreet
                ? "ArrowLeft ArrowRight Shift+ArrowLeft Shift+ArrowRight Shift+ArrowUp Shift+ArrowDown"
                : isCity
                  ? "ArrowLeft ArrowRight Shift+ArrowLeft Shift+ArrowRight"
                  : "ArrowLeft ArrowRight"
            }
            onKeyDown={(event) => {
              if (
                isStreet &&
                event.shiftKey &&
                (event.key === "ArrowUp" || event.key === "ArrowDown")
              ) {
                event.preventDefault();
                stage.current?.rotate(0, event.key === "ArrowUp" ? 0.12 : -0.12);
                return;
              }
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
              event.preventDefault();
              if (rotatable && event.shiftKey) {
                const step = isStreet ? 0.18 : Math.PI / 4;
                stage.current?.rotate(event.key === "ArrowRight" ? step : -step);
                return;
              }
              stage.current?.advance(event.key === "ArrowRight" ? 1 : -1);
            }}
            onClick={(event) => stage.current?.select(event.nativeEvent)}
          />
          <CursorProvider>
            <CursorContainer className={styles.cursorLayer}>
              <Cursor>
                <svg
                  className={styles.cursorSvg}
                  xmlns="http://www.w3.org/2000/svg"
                  viewBox="0 0 40 40"
                  aria-hidden="true"
                >
                  <path
                    fill="currentColor"
                    d="M1.8 4.4 7 36.2c.3 1.8 2.6 2.3 3.6.8l3.9-5.7c1.7-2.5 4.5-4.1 7.5-4.3l6.9-.5c1.8-.1 2.5-2.4 1.1-3.5L5 2.5c-1.4-1.1-3.5 0-3.3 1.9Z"
                  />
                </svg>
              </Cursor>
              <CursorFollow side="bottom" sideOffset={20} align="end" alignOffset={12}>
                <div
                  ref={bindBadgeRef}
                  className={styles.cursorBadge}
                  data-tone={hovered ? "active" : "idle"}
                >
                  {hovered && <span className={styles.cursorDot} aria-hidden="true" />}
                  <span>{cursorLabel}</span>
                </div>
              </CursorFollow>
            </CursorContainer>
          </CursorProvider>
        </div>
        <div className={styles.stageControls} role="group" aria-label="粒子场景切换">
          <div className={styles.stageDots}>
            {scenes.map((item, i) => {
              const active = i === index;
              const mode = item.annotation === "segment" ? "分割" : "标注";
              return (
                <button
                  key={item.name}
                  type="button"
                  className={styles.stageDotBtn}
                  data-active={active ? "true" : undefined}
                  aria-label={`切换到${item.name}（${item.dimension} ${mode}）`}
                  aria-current={active ? "true" : undefined}
                  onClick={() => stage.current?.goTo(i)}
                >
                  <span className={styles.stageDot} aria-hidden="true" />
                </button>
              );
            })}
          </div>
          {hasActions && <span className={styles.stageDivider} aria-hidden="true" />}
          {!reducedMotion && (
            <button
              type="button"
              className={styles.stageControlBtn}
              aria-label={paused ? "播放背景动画" : "暂停背景动画"}
              onClick={() => stage.current?.togglePause()}
            >
              <Icon name={paused ? "play" : "pause"} size={12} />
            </button>
          )}
          {rotatable && (
            <button
              type="button"
              className={styles.stageControlBtn}
              aria-label={isStreet ? "恢复路口监控视角" : "旋转街区视角 45 度"}
              title={isStreet ? "恢复路口监控视角" : "旋转街区视角 45 度"}
              onClick={() =>
                isStreet ? stage.current?.resetView() : stage.current?.rotate(Math.PI / 4)
              }
            >
              <Icon name="rotate-ccw" size={12} />
            </button>
          )}
        </div>
      </div>
    </>
  );
}
