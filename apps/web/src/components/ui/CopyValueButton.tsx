import { useEffect, useRef, useState } from "react";

import { useAppMotion } from "@/components/motion/MotionRuntimeContext";
import { copyToClipboard } from "@/lib/clipboard";

import { Button } from "./Button";
import { Icon } from "./Icon";
import { useToastStore } from "./Toast";
import { Tooltip } from "./Tooltip";

const COPY_FEEDBACK_MS = 2000;

interface CopyValueButtonProps {
  value?: string | null;
  kind?: "hash" | "id";
  label?: string;
}

export function CopyValueButton({ value, kind = "hash", label }: CopyValueButtonProps) {
  const pushToast = useToastStore((state) => state.push);
  const appMotion = useAppMotion();
  const [copied, setCopied] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const resetTimerRef = useRef<number | null>(null);
  const action = kind === "hash" ? "复制哈希" : "复制 ID";

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current);
    };
  }, []);

  if (!value) return <span className="text-muted-foreground">—</span>;

  return (
    <>
      <Tooltip name={action} side="top">
        <Button
          type="button"
          size="xs"
          variant="ghost"
          className="size-6 shrink-0 p-0 align-middle text-muted-foreground hover:text-foreground pointer-coarse:size-11"
          aria-label={label ?? action}
          data-copied={copied ? "true" : undefined}
          onPointerDown={(event) => event.stopPropagation()}
          onMouseDown={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
          onKeyUp={(event) => event.stopPropagation()}
          onClick={async (event) => {
            event.preventDefault();
            event.stopPropagation();
            const ok = await copyToClipboard(value);
            const msg = ok ? `已${action}` : "复制失败，请检查浏览器剪贴板权限";
            if (ok) {
              setCopied(true);
              if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current);
              resetTimerRef.current = window.setTimeout(() => {
                setCopied(false);
                setStatusMessage("");
                resetTimerRef.current = null;
              }, COPY_FEEDBACK_MS);
            }
            setStatusMessage(msg);
            pushToast({
              msg,
              kind: ok ? "success" : "error",
            });
          }}
        >
          {appMotion ? (
            <appMotion.CopyFeedbackIcon
              copied={copied}
              size={12}
              checkClassName="text-status-positive"
            />
          ) : (
            <span
              key={copied ? "copied" : "copy"}
              className="sc-copy-icon-glyph inline-flex items-center justify-center"
              aria-hidden="true"
            >
              <Icon
                name={copied ? "check" : "copy"}
                size={12}
                className={copied ? "text-status-positive" : undefined}
              />
            </span>
          )}
        </Button>
      </Tooltip>
      <span role="status" className="sr-only">
        {statusMessage}
      </span>
    </>
  );
}
