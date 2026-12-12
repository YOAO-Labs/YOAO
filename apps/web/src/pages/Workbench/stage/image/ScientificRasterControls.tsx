import { useState } from "react";
import { SlidersHorizontal } from "lucide-react";
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/shadcn/ui/popover";
import type { ClientTiffDisplay } from "../clientTileFallback.protocol";

export interface ScientificRasterControlProps {
  readonly display: ClientTiffDisplay;
  readonly bandCount: number;
  readonly onChange: (display: ClientTiffDisplay) => void;
  readonly onReset: () => void;
}

const controlClass =
  "h-(--sc-ctrl-h-sm) min-w-0 rounded-sm border border-border bg-background px-(--sc-ctrl-px-sm-icon) text-xs leading-none text-foreground focus-visible:outline-2 focus-visible:outline-ring";

function RasterNumber({
  label,
  value,
  min,
  max,
  onCommit,
}: {
  label: string;
  value: number;
  min?: number;
  max?: number;
  onCommit: (value: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <label className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
      {label}
      <input
        type="number"
        className={controlClass}
        value={draft ?? value}
        min={min}
        max={max}
        step="any"
        onChange={(event) => setDraft(event.currentTarget.value)}
        onBlur={(event) => {
          const next = event.currentTarget.valueAsNumber;
          if (Number.isFinite(next) && event.currentTarget.validity.valid) onCommit(next);
          setDraft(null);
        }}
        onKeyDown={(event) => {
          if (event.key !== "Escape") event.stopPropagation();
          if (event.key === "Enter") event.currentTarget.blur();
        }}
      />
    </label>
  );
}

export function ScientificRasterControls({
  display,
  bandCount,
  onChange,
  onReset,
}: ScientificRasterControlProps) {
  return (
    <div className="absolute top-3 right-3 z-local-overlay">
      <Popover>
        <PopoverTrigger
          type="button"
          className="inline-flex h-(--sc-ctrl-h-sm) items-center gap-(--sc-ctrl-gap-sm) rounded-sm border border-border bg-card px-(--sc-ctrl-px-sm-icon) text-xs leading-none font-medium text-foreground hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
        >
          <SlidersHorizontal className="size-3.5" aria-hidden="true" />
          TIFF 显示
        </PopoverTrigger>
        <PopoverContent align="end" className="w-64">
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <PopoverTitle className="text-xs">TIFF 显示</PopoverTitle>
              <button type="button" className={controlClass} onClick={onReset}>
                重置
              </button>
            </div>
            <PopoverDescription className="text-xs">
              仅调整显示，不改变原始数据。
            </PopoverDescription>
            {display.kind === "scalar16" ? (
              <div className="grid grid-cols-2 gap-2">
                <RasterNumber
                  label="窗位"
                  value={display.windowCenter}
                  min={0}
                  max={65535}
                  onCommit={(windowCenter) => onChange({ ...display, windowCenter })}
                />
                <RasterNumber
                  label="窗宽"
                  value={display.windowWidth}
                  min={1}
                  max={65535}
                  onCommit={(windowWidth) => onChange({ ...display, windowWidth })}
                />
              </div>
            ) : (
              <>
                {bandCount > 1 && (
                  <div className="grid grid-cols-3 gap-2">
                    {(["红色波段", "绿色波段", "蓝色波段"] as const).map((label, channel) => (
                      <label
                        className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground"
                        key={label}
                      >
                        {label}
                        <select
                          value={display.rgbIndices[channel]}
                          className={controlClass}
                          onChange={(event) => {
                            const rgbIndices: [number, number, number] = [...display.rgbIndices];
                            rgbIndices[channel] = Number(event.currentTarget.value);
                            onChange({ ...display, rgbIndices });
                          }}
                          onKeyDown={(event) => {
                            if (event.key !== "Escape") event.stopPropagation();
                          }}
                        >
                          {Array.from({ length: bandCount }, (_, band) => (
                            <option key={band} value={band}>
                              {band + 1}
                            </option>
                          ))}
                        </select>
                      </label>
                    ))}
                  </div>
                )}
                <div className="grid grid-cols-2 gap-2">
                  <RasterNumber
                    label="显示下限"
                    value={display.min}
                    onCommit={(min) => {
                      if (min < display.max) onChange({ ...display, min });
                    }}
                  />
                  <RasterNumber
                    label="显示上限"
                    value={display.max}
                    onCommit={(max) => {
                      if (max > display.min) onChange({ ...display, max });
                    }}
                  />
                </div>
              </>
            )}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}
