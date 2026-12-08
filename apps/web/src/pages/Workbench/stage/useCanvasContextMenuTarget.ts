import { useCallback, useState, type KeyboardEvent } from "react";
import { openCanvasMenuFromKey, useCanvasContextMenu } from "./useCanvasContextMenu";

export function useCanvasContextMenuTarget<TTarget = string | null>(initialTarget: TTarget) {
  const menu = useCanvasContextMenu();
  const [target, setTarget] = useState<TTarget>(initialTarget);

  const openFor = useCallback(
    (x: number, y: number, nextTarget: TTarget) => {
      setTarget(nextTarget);
      menu.openAt(x, y);
    },
    [menu.openAt],
  );

  const close = useCallback(() => {
    menu.close();
    setTarget(initialTarget);
  }, [initialTarget, menu.close]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>, keyboardTarget: TTarget) => {
      openCanvasMenuFromKey(event, (x, y) => {
        setTarget(keyboardTarget);
        menu.openAt(x, y);
      });
    },
    [menu.openAt],
  );

  return {
    open: menu.open,
    x: menu.x,
    y: menu.y,
    target,
    openFor,
    close,
    handleKeyDown,
  };
}
