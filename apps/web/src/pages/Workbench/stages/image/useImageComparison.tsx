import { useMemo, useState } from "react";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import {
  DEFAULT_MEDIA_ENHANCE_ADVANCED,
  isMediaEnhancementActive,
  resolveMediaEnhanceFullParams,
  useMediaEnhanceParams,
  type MediaEnhanceFullParams,
} from "../../stage/shared/mediaImageEnhancer";
import type { ActivePluginHeatmap } from "../../state/useWorkbenchPluginBridge";

const original = resolveMediaEnhanceFullParams("", DEFAULT_MEDIA_ENHANCE_ADVANCED);
const itemClass = "h-(--sc-ctrl-h-xs) px-(--sc-ctrl-px-md) text-sm leading-none";
type View = "original" | "enhanced" | "heatmap";

interface ComparisonChoice {
  image: string;
  results: string | null;
  view: View;
  filter: MediaEnhanceFullParams;
}

export function useImageComparison(
  image: string | null,
  cssFilter: string,
  locked: boolean,
  heatmaps: readonly ActivePluginHeatmap[] | undefined,
) {
  const filter = useMediaEnhanceParams(cssFilter);
  const enhanced = isMediaEnhancementActive(filter);
  const results = useMemo(() => {
    if (!image || !heatmaps?.length) return null;
    const visible = heatmaps.filter(({ display }) => display.visible && display.opacity > 0);
    return visible.length ? JSON.stringify(visible.map((item) => item.resultRef)) : null;
  }, [image, heatmaps]);
  const [choice, setChoice] = useState<ComparisonChoice | null>(null);
  const canBypass = !locked || !enhanced;
  const defaultView = results ? "heatmap" : enhanced ? "enhanced" : "original";
  if (
    choice &&
    (choice.image !== image ||
      choice.results !== results ||
      (choice.view === "original" && (!canBypass || choice.filter !== filter)) ||
      (choice.view === "enhanced" && !enhanced))
  ) {
    setChoice(null);
  }
  const view = choice?.view ?? defaultView;
  const control =
    image && (results || (enhanced && !locked)) ? (
      <SegmentedControl<View>
        aria-label="画面对照"
        value={view}
        onValueChange={(next) => {
          if (next) setChoice(next === defaultView ? null : { image, results, view: next, filter });
        }}
        className="shadow-sm"
      >
        {canBypass && (
          <SegmentedControlItem value="original" className={itemClass}>
            原图
          </SegmentedControlItem>
        )}
        {enhanced && (
          <SegmentedControlItem value="enhanced" className={itemClass}>
            {locked ? "底图" : "增强"}
          </SegmentedControlItem>
        )}
        {results && (
          <SegmentedControlItem value="heatmap" className={itemClass}>
            热图
          </SegmentedControlItem>
        )}
      </SegmentedControl>
    ) : null;

  return {
    control,
    mediaEnhance: view === "original" ? original : filter,
    heatmaps: results ? heatmaps : undefined,
    showHeatmaps: view === "heatmap",
  };
}
