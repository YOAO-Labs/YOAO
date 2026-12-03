import { Toaster as Sonner } from "sonner";

import { useTheme } from "@/hooks/useTheme";
import styles from "./sonner.module.css";

export function Toaster() {
  const { resolved } = useTheme();

  return (
    <Sonner
      theme={resolved}
      className={styles.toaster}
      position="top-right"
      richColors
      containerAriaLabel="通知"
      toastOptions={{
        closeButtonAriaLabel: "关闭通知",
        classNames: {
          content: "min-w-0",
          title: "max-h-40 overflow-auto whitespace-pre-wrap break-words",
          description: "max-h-40 overflow-auto whitespace-pre-wrap break-words",
          actionButton: "shrink-0",
        },
      }}
    />
  );
}
