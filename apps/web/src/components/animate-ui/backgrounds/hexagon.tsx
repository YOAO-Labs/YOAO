import * as React from "react";
import { cn } from "@/lib/utils";
import styles from "./hexagon.module.css";

const range = (length: number) => Array.from({ length }, (_, i) => i);

export type HexagonBackgroundProps = React.ComponentProps<"div"> & {
  hexagonProps?: React.ComponentProps<"div">;
  hexagonSize?: number;
  hexagonMargin?: number;
};

export function HexagonBackground({
  className,
  children,
  hexagonProps,
  hexagonSize = 52,
  hexagonMargin = 2,
  style,
  ...props
}: HexagonBackgroundProps) {
  const hexagonWidth = hexagonSize;
  const hexagonHeight = hexagonSize * 1.1;
  const corner = hexagonHeight / 4;
  const side = Math.hypot(corner, hexagonWidth / 2);
  const rowSpacing = hexagonHeight - corner + (hexagonMargin * (2 * side - corner)) / hexagonWidth;
  const computedMarginTop = rowSpacing - hexagonHeight;
  const oddRowMarginLeft = -(hexagonSize / 2);
  const evenRowMarginLeft = hexagonMargin / 2;

  const containerRef = React.useRef<HTMLDivElement>(null);
  const [gridDimensions, setGridDimensions] = React.useState({
    rows: 4,
    columns: 7,
  });

  React.useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const update = () => {
      const { width, height } = container.getBoundingClientRect();
      if (width <= 0 || height <= 0) return;
      const rows = Math.ceil(height / rowSpacing) + 1;
      const columns = Math.ceil(width / hexagonWidth) + 1;
      setGridDimensions((prev) =>
        prev.rows === rows && prev.columns === columns ? prev : { rows, columns },
      );
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const resizeObserver = new ResizeObserver(update);
    resizeObserver.observe(container);
    return () => resizeObserver.disconnect();
  }, [rowSpacing, hexagonWidth]);

  return (
    <div
      ref={containerRef}
      data-slot="hexagon-background"
      className={cn(styles.root, className)}
      {...props}
      // eslint-disable-next-line no-restricted-syntax -- dynamic hexagon margin CSS custom property
      style={
        {
          "--hexagon-margin": `${hexagonMargin}px`,
          ...style,
        } as React.CSSProperties
      }
    >
      <div aria-hidden="true" className={styles.grid}>
        {range(gridDimensions.rows).map((rowIndex) => (
          <div
            key={rowIndex}
            className={styles.row}
            // eslint-disable-next-line no-restricted-syntax -- computed hexagonal row offset geometry
            style={{
              marginTop: computedMarginTop,
              marginLeft: ((rowIndex + 1) % 2 === 0 ? evenRowMarginLeft : oddRowMarginLeft) - 10,
            }}
          >
            {range(gridDimensions.columns).map((colIndex) => (
              <div
                key={colIndex}
                {...hexagonProps}
                // eslint-disable-next-line no-restricted-syntax -- computed hexagonal tile dimensions
                style={{
                  width: hexagonWidth,
                  height: hexagonHeight,
                  marginLeft: hexagonMargin,
                  ...hexagonProps?.style,
                }}
                className={cn(styles.hex, hexagonProps?.className)}
              />
            ))}
          </div>
        ))}
      </div>
      {children ? <div className={styles.content}>{children}</div> : null}
    </div>
  );
}
