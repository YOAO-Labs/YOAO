import { useEffect, useRef, useState } from "react";
import { scenes } from "./particleModels";
import { startStage } from "./particleRenderer";
import styles from "./LoginPage.module.css";

export function ParticleStage() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const stage = useRef<ReturnType<typeof startStage>>(undefined);
  const [index, setIndex] = useState(0);
  useEffect(() => {
    if (!canvas.current) return;
    const instance = startStage(canvas.current, setIndex);
    stage.current = instance;
    return () => instance?.destroy();
  }, []);

  const scene = scenes[index];
  return (
    <button
      type="button"
      className={styles.stage}
      aria-label={`${scene.name}，${scene.dimension} ${scene.annotation === "segment" ? "分割" : "标注"}`}
      aria-keyshortcuts="ArrowLeft ArrowRight"
      onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        stage.current?.advance(event.key === "ArrowRight" ? 1 : -1);
      }}
      onClick={(event) => stage.current?.select(event.nativeEvent)}
    >
      <canvas ref={canvas} aria-hidden="true" />
    </button>
  );
}
