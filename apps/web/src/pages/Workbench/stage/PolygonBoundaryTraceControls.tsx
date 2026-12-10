import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { CopyableError } from "@/components/ui/CopyableError";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import type { usePolygonBoundaryTrace } from "./usePolygonBoundaryTrace";
import type { BoundaryDirection } from "./shared/geometry/polygonBoundaryTrace";

export function PolygonBoundaryTraceControls({
  controller,
  onBegin,
}: {
  controller: ReturnType<typeof usePolygonBoundaryTrace>;
  onBegin: () => void;
}) {
  const { trace, cancel, choose, confirm } = controller;
  return (
    <div
      data-workbench-polygon-trace
      data-testid="polygon-boundary-trace"
      className="absolute left-3 top-14 z-local-overlay max-w-full rounded-2xl border border-border/60 bg-card/95 p-2.5 text-sm text-foreground shadow-sm backdrop-blur-md"
      onKeyDown={(event) => {
        if (event.key === "Escape" && trace) {
          event.preventDefault();
          event.stopPropagation();
          cancel();
        }
      }}
    >
      {!trace ? (
        <Button size="xs" onClick={onBegin}>
          <Icon name="polygon" size={12} />
          沿已有边界
        </Button>
      ) : (
        <div className="flex max-w-xs flex-col gap-2">
          <div className="flex items-center justify-between gap-3">
            <span className="font-medium">沿已有边界</span>
            <Button size="xs" variant="ghost" onClick={cancel}>
              取消追踪
            </Button>
          </div>
          <p role="status" className="m-0 text-xs text-muted-foreground">
            {trace.paths
              ? "选择路径后确认追加；Esc 取消预览。"
              : trace.source
                ? "在同一条边界上点击终点。"
                : "在已保存的多边形边界上点击起点。"}
          </p>
          {trace.paths && (
            <>
              <SegmentedControl
                aria-label="边界路径"
                value={trace.direction}
                onValueChange={(next) => {
                  if (next !== null) choose(next);
                }}
                disabled={trace.busy}
                className="flex-wrap"
              >
                {(["clockwise", "counterclockwise"] as BoundaryDirection[]).map((direction) => {
                  const paths = trace.paths!;
                  const shorter =
                    direction === "clockwise"
                      ? paths.clockwise.length <= paths.counterclockwise.length
                      : paths.counterclockwise.length < paths.clockwise.length;
                  return (
                    <SegmentedControlItem key={direction} value={direction}>
                      {direction === "clockwise" ? "顺时针" : "逆时针"} ·{" "}
                      {paths[direction].points.length} 点{shorter ? " · 较短" : ""}
                    </SegmentedControlItem>
                  );
                })}
              </SegmentedControl>
              <Button
                size="xs"
                variant="primary"
                disabled={trace.busy}
                onClick={() => void confirm()}
              >
                {trace.busy ? "正在核验来源…" : "确认追加"}
              </Button>
            </>
          )}
          {trace.error && (
            <p role="alert" className="m-0 text-sm text-status-danger">
              <CopyableError message={trace.error} />
            </p>
          )}
        </div>
      )}
    </div>
  );
}
