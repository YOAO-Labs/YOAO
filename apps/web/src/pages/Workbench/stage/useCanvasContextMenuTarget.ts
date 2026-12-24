import { useCallback, useState, type KeyboardEvent } from "react";
import { openCanvasMenuFromKey, useCanvasContextMenu } from "./useCanvasContextMenu";

export function useCanvasContextMenuTarget<TTarget = string | null>(initialTarget: TTarget) {
  const { open, x, y, openAt, close: closeMenu } = useCanvasContextMenu();
  const [target, setTarget] = useState<TTarget>(initialTarget);

  const openFor = useCallback(
    (x: number, y: number, nextTarget: TTarget) => {
      setTarget(nextTarget);
      openAt(x, y);
    },
    [openAt],
  );

  const close = useCallback(() => {
    closeMenu();
    setTarget(initialTarget);
  }, [initialTarget, closeMenu]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>, keyboardTarget: TTarget) => {
      openCanvasMenuFromKey(event, (x, y) => {
        setTarget(keyboardTarget);
        openAt(x, y);
      });
    },
    [openAt],
  );

  return {
    open,
    x,
    y,
    target,
    openFor,
    close,
    handleKeyDown,
  };
}
