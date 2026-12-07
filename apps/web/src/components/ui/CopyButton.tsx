import { useEffect, useRef, useState, type ReactNode } from "react";

import { useAppMotion } from "@/components/motion/MotionRuntimeContext";
import { copyToClipboard } from "@/lib/clipboard";
import { Button } from "./Button";
import { Icon } from "./Icon";
import { useToastStore } from "./Toast";

const COPY_FEEDBACK_MS = 2000;

interface CopyButtonProps {
  value: string;
  label: string;
  children?: ReactNode;
  className?: string;
  title?: string;
  successMessage?: string;
  disabled?: boolean;
}

export function CopyButton({
  value,
  label,
  children,
  className,
  title = label,
  successMessage = "已复制",
  disabled,
}: CopyButtonProps) {
  const pushToast = useToastStore((state) => state.push);
  const appMotion = useAppMotion();
  const [copied, setCopied] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const resetTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current);
    };
  }, []);

  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        aria-label={label}
        title={title}
        data-copied={copied ? "true" : undefined}
        className={className}
        disabled={disabled}
        onPointerDown={(event) => event.stopPropagation()}
        onMouseDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
        onKeyUp={(event) => event.stopPropagation()}
        onClick={async (event) => {
          event.preventDefault();
          event.stopPropagation();
          const ok = await copyToClipboard(value);
          if (ok) {
            setCopied(true);
            setStatusMessage(successMessage);
            if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current);
            resetTimerRef.current = window.setTimeout(() => {
              setCopied(false);
              setStatusMessage("");
              resetTimerRef.current = null;
            }, COPY_FEEDBACK_MS);
          } else {
            setStatusMessage("复制失败，请检查浏览器剪贴板权限");
          }
          pushToast({
            msg: ok ? successMessage : "复制失败，请检查浏览器剪贴板权限",
            kind: ok ? "success" : "error",
          });
        }}
      >
        {children}
        {appMotion ? (
          <appMotion.CopyFeedbackIcon
            copied={copied}
            size={12}
            copyClassName="shrink-0 text-muted-foreground"
            checkClassName="shrink-0 text-status-positive"
          />
        ) : (
          <span
            key={copied ? "copied" : "copy"}
            className="sc-copy-icon-glyph inline-flex shrink-0 items-center justify-center"
            aria-hidden="true"
          >
            <Icon
              name={copied ? "check" : "copy"}
              size={12}
              className={
                copied ? "shrink-0 text-status-positive" : "shrink-0 text-muted-foreground"
              }
            />
          </span>
        )}
      </Button>
      <span role="status" className="sr-only">
        {statusMessage}
      </span>
    </>
  );
}
