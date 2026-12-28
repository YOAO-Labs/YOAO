import { useEffect } from "react";
import { registerDesktopUnsavedGuard } from "@/api/desktopBridge";

export function useUnsavedWarning(dirty: boolean, message = "你有未保存的修改,确定离开吗?") {
  useEffect(() => {
    if (!dirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = message;
      return message;
    };
    window.addEventListener("beforeunload", handler);
    const unregisterDesktop = registerDesktopUnsavedGuard(() => true);
    return () => {
      window.removeEventListener("beforeunload", handler);
      unregisterDesktop();
    };
  }, [dirty, message]);
}
