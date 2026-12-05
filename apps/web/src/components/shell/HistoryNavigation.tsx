import { useLayoutEffect, useRef } from "react";
import { useLocation, useNavigate, useNavigationType } from "react-router-dom";
import { Button } from "@/components/shadcn/ui/button";
import { Icon } from "@/components/ui/Icon";

type HistoryBounds = { canGoBack: boolean; canGoForward: boolean };

export function HistoryNavigation() {
  const { key } = useLocation();
  const action = useNavigationType();
  const navigate = useNavigate();
  const { history, navigation } = window as Window & { navigation?: HistoryBounds };
  const index: number | undefined = history.state?.idx;
  const previousBase = useRef<number | undefined>(undefined);
  const endBase = Math.max(0, history.length - 1 - (index ?? 0));
  const base =
    action === "PUSH"
      ? endBase
      : (history.state?.yoaoHistoryBase ?? previousBase.current ?? endBase);

  useLayoutEffect(() => {
    if (navigation || index === undefined) return;
    previousBase.current = base;
    if (history.state.yoaoHistoryBase !== base) {
      history.replaceState({ ...history.state, yoaoHistoryBase: base }, "");
    }
  }, [base, history, index, key, navigation]);

  const canGoBack = navigation?.canGoBack ?? (index !== undefined && index > 0);
  const canGoForward =
    navigation?.canGoForward ?? (index !== undefined && base + index < history.length - 1);
  return (
    <div
      role="group"
      aria-label="浏览历史"
      className="flex shrink-0 items-center gap-0.5 text-muted-foreground motion-reduce:[&_button]:transition-none"
    >
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label="后退"
        title="后退"
        disabled={!canGoBack}
        onClick={() => navigate(-1)}
      >
        <Icon name="arrowLeft" aria-hidden="true" className="rtl:rotate-180" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label="前进"
        title="前进"
        disabled={!canGoForward}
        onClick={() => navigate(1)}
      >
        <Icon name="arrowRight" aria-hidden="true" className="rtl:rotate-180" />
      </Button>
    </div>
  );
}
