import { useCallback, useState, type KeyboardEvent } from "react";

type CanvasContextMenuState = {
  open: boolean;
  x: number;
  y: number;
};

export function openCanvasMenuFromKey(
  event: KeyboardEvent<HTMLElement>,
  openAt: (x: number, y: number) => void,
) {
  if (
    event.target !== event.currentTarget ||
    event.defaultPrevented ||
    event.nativeEvent.isComposing ||
    !(event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey))
  )
    return;
  event.preventDefault();
  event.stopPropagation();
  const rect = event.currentTarget.getBoundingClientRect();
  openAt(rect.left + rect.width / 2, rect.top + rect.height / 2);
}

export function useCanvasContextMenu() {
  const [state, setState] = useState<CanvasContextMenuState>({
    open: false,
    x: 0,
    y: 0,
  });

  const openAt = useCallback((x: number, y: number) => {
    setState({ open: true, x, y });
  }, []);

  const close = useCallback(() => {
    setState((cur) => (cur.open ? { ...cur, open: false } : cur));
  }, []);

  return {
    ...state,
    openAt,
    close,
  };
}
