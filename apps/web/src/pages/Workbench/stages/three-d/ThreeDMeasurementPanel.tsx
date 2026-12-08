import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { Icon } from "@/components/ui/Icon";
import {
  formatMeasurementMeters,
  summarizeMeasurement,
  type MeasurementAnchor,
  type MeasurementPath,
} from "./geometry/measurement";

const BTN =
  "appearance-none px-2.5 py-1 rounded-sm border border-border bg-background text-foreground cursor-pointer text-sm hover:border-strong hover:text-foreground disabled:text-muted-foreground/65 disabled:cursor-not-allowed disabled:opacity-65";
const RESET_BTN =
  "appearance-none shrink-0 px-2 py-px rounded-sm border border-border bg-background text-muted-foreground cursor-pointer text-sm hover:border-strong hover:text-foreground";
const ICON_BTN =
  "shrink-0 inline-flex items-center justify-center px-1 py-0.5 rounded-sm border border-border bg-background text-muted-foreground cursor-pointer hover:border-strong hover:text-foreground";
const MEASUREMENT_PANEL =
  "absolute top-3 right-3 z-local-4 flex w-[288px] max-h-[calc(100%-72px)] flex-col gap-2 overflow-auto rounded-md border border-border bg-card p-2.5 text-xs text-foreground shadow-sm";
const MEASUREMENT_ROW = "flex items-start justify-between gap-2 py-2";
const MEASUREMENT_VALUE_GRID = "grid grid-cols-2 gap-x-3 gap-y-1 text-muted-foreground";
const MEASUREMENT_ACTIONS = "flex shrink-0 items-center gap-1";

export interface ThreeDMeasurementPanelProps {
  measurementDraft: MeasurementAnchor[];
  measurementDraftSummary: ReturnType<typeof summarizeMeasurement>;
  completedMeasurements: MeasurementPath[];
  onCompleteMeasurement: () => void;
  onClearDraft: () => void;
  onClearAll: () => void;
  onToggleVisible: (id: string) => void;
  onDeleteMeasurement: (id: string) => void;
}

export function ThreeDMeasurementPanel({
  measurementDraft,
  measurementDraftSummary,
  completedMeasurements,
  onCompleteMeasurement,
  onClearDraft,
  onClearAll,
  onToggleVisible,
  onDeleteMeasurement,
}: ThreeDMeasurementPanelProps) {
  return (
    <ScrollArea
      as="aside"
      className={MEASUREMENT_PANEL}
      aria-label="点云测量"
      data-testid="measurement-panel"
    >
      <div className="flex items-center justify-between gap-2">
        <div>
          <div className="text-sm font-semibold">点云测量</div>
          <div className="text-muted-foreground">结果仅保留在当前任务会话</div>
        </div>
        {completedMeasurements.length > 0 && (
          <button type="button" className={RESET_BTN} onClick={onClearAll}>
            全部清除
          </button>
        )}
      </div>

      <div className={MEASUREMENT_ROW} data-testid="measurement-draft">
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium">当前测量 · {measurementDraft.length} 个锚点</div>
          {measurementDraft.length === 0 ? (
            <div className="mt-1 text-muted-foreground">在主点云中依次单击真实点。</div>
          ) : measurementDraft.length === 1 ? (
            <div className="mt-1 text-muted-foreground">继续选择第二个点以形成距离。</div>
          ) : (
            <div className={`${MEASUREMENT_VALUE_GRID} mt-1`}>
              <span>三维总长</span>
              <span>{formatMeasurementMeters(measurementDraftSummary.distance3d)}</span>
              <span>水平总长</span>
              <span>{formatMeasurementMeters(measurementDraftSummary.horizontalDistance)}</span>
              <span>首尾高差</span>
              <span>{formatMeasurementMeters(measurementDraftSummary.elevationChange, true)}</span>
            </div>
          )}
          <div className="mt-2 flex gap-1.5">
            <button
              type="button"
              className={BTN}
              disabled={measurementDraft.length < 2}
              onClick={onCompleteMeasurement}
            >
              完成当前
            </button>
            <button
              type="button"
              className={BTN}
              disabled={measurementDraft.length === 0}
              onClick={onClearDraft}
            >
              取消草稿
            </button>
          </div>
        </div>
      </div>

      {completedMeasurements.map((measurement, index) => {
        const summary = summarizeMeasurement(measurement.anchors);
        return (
          <div
            key={measurement.id}
            className={MEASUREMENT_ROW}
            data-testid={`measurement-item-${measurement.id}`}
          >
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium">
                测量 {index + 1} · {summary.segmentCount} 段
              </div>
              <div className={`${MEASUREMENT_VALUE_GRID} mt-1`}>
                <span>三维总长</span>
                <span>{formatMeasurementMeters(summary.distance3d)}</span>
                <span>水平总长</span>
                <span>{formatMeasurementMeters(summary.horizontalDistance)}</span>
                <span>首尾高差</span>
                <span>{formatMeasurementMeters(summary.elevationChange, true)}</span>
              </div>
            </div>
            <div className={MEASUREMENT_ACTIONS}>
              <button
                type="button"
                className={ICON_BTN}
                aria-label={measurement.visible ? `隐藏测量 ${index + 1}` : `显示测量 ${index + 1}`}
                onClick={() => onToggleVisible(measurement.id)}
              >
                <Icon name={measurement.visible ? "eye" : "eyeOff"} size={13} />
              </button>
              <button
                type="button"
                className={ICON_BTN}
                aria-label={`删除测量 ${index + 1}`}
                onClick={() => onDeleteMeasurement(measurement.id)}
              >
                <Icon name="trash" size={13} />
              </button>
            </div>
          </div>
        );
      })}
    </ScrollArea>
  );
}
