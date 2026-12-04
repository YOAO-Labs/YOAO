import { useId, useState } from "react";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
} from "@/components/shadcn/ui/alert-dialog";
import { Label } from "@/components/shadcn/ui/label";
import { Textarea } from "@/components/shadcn/ui/textarea";
import { Icon } from "@/components/ui/Icon";
import { cn } from "@/lib/utils";

import { useDecisionDialogStore, type QueuedDecisionDialog } from "./decisionDialog";

const REQUIRED_INPUT_MESSAGE = "请填写此项";

const DANGER_MEDIA_CLASS = "bg-status-danger-soft text-status-danger";
const DANGER_ACTION_CLASS =
  "border-status-danger/30 text-status-danger enabled:hover:bg-status-danger-soft";

export default function ActiveDecisionDialog({ entry }: { entry: QueuedDecisionDialog }) {
  const { request, settled } = entry;
  const settle = useDecisionDialogStore((s) => s.settle);
  const dispose = useDecisionDialogStore((s) => s.dispose);
  const [value, setValue] = useState(request.initialValue ?? "");
  const [error, setError] = useState<string | null>(null);
  const inputId = useId();
  const errorId = useId();

  const isDanger = request.tone === "danger";
  const settleCancel = () => settle(request.kind === "confirm" ? false : null);

  const submitInput = (cancel: () => void) => {
    const text = value.trim();
    const problem =
      request.required && !text ? REQUIRED_INPUT_MESSAGE : (request.validate?.(text) ?? null);
    if (problem) {
      setError(problem);
      cancel();
    } else {
      settle(text);
    }
  };

  return (
    <AlertDialog
      open={!settled}
      onOpenChange={(open, details) => {
        if (open) return;
        if (request.kind === "choice") settle(details.returnValue ?? null);
        else if (details.returnValue !== "confirm") settleCancel();
        else if (request.kind === "input") submitInput(details.cancel);
        else settle(request.kind === "confirm" ? true : null);
      }}
      onDismissAttempt={({ reason }) => {
        if (reason === "outside-press") settleCancel();
      }}
      onOpenChangeComplete={(open) => {
        if (!open) dispose();
      }}
    >
      <AlertDialogContent
        size={request.kind === "input" ? "default" : "sm"}
        className="border-border bg-card"
        initialFocus={`[data-decision-focus="${request.defaultFocus}"]`}
      >
        <AlertDialogHeader>
          {request.icon ? (
            <AlertDialogMedia className={isDanger ? DANGER_MEDIA_CLASS : "text-muted-foreground"}>
              <Icon name={request.icon} />
            </AlertDialogMedia>
          ) : null}
          <AlertDialogTitle>{request.title}</AlertDialogTitle>
          {request.description ? (
            <AlertDialogDescription>{request.description}</AlertDialogDescription>
          ) : null}
        </AlertDialogHeader>
        {request.details ? (
          <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
            {request.details}
          </div>
        ) : null}
        {request.kind === "input" ? (
          <div className="grid gap-2">
            <Label htmlFor={inputId}>
              {request.label}
              {request.required ? <span className="text-status-danger">*</span> : null}
            </Label>
            <Textarea
              id={inputId}
              data-decision-focus="input"
              value={value}
              placeholder={request.placeholder}
              maxLength={request.maxLength}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : undefined}
              onChange={(event) => {
                setValue(event.target.value);
                setError(null);
              }}
            />
            <div className="flex items-start justify-between gap-3">
              {error ? (
                <p
                  id={errorId}
                  role="alert"
                  className="text-xs font-medium text-status-danger workbench:text-sm"
                >
                  {error}
                </p>
              ) : (
                <span className="flex-1" />
              )}
              {request.maxLength !== undefined ? (
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                  {value.length}/{request.maxLength}
                </span>
              ) : null}
            </div>
            {request.presets && request.presets.length > 0 ? (
              <div className="flex flex-col gap-1.5 pt-0.5" data-testid="decision-dialog-presets">
                <span className="text-2xs font-medium text-muted-foreground workbench:text-xs">
                  快捷预设标签：
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {request.presets.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      className="cursor-pointer appearance-none rounded-md border border-border bg-muted/50 px-2 py-0.5 text-2xs text-muted-foreground transition-colors hover:border-strong hover:bg-accent hover:text-foreground active:scale-95 workbench:text-sm"
                      onClick={() => {
                        setValue((prev) => {
                          const trimmed = prev.trim();
                          if (!trimmed) return preset;
                          if (trimmed.includes(preset)) return prev;
                          return `${trimmed}；${preset}`;
                        });
                        setError(null);
                      }}
                    >
                      + {preset}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
        <AlertDialogFooter>
          {request.kind === "choice" ? (
            request.options?.map((option) => (
              <AlertDialogAction
                key={option.key}
                value={option.key}
                data-decision-focus="option"
                data-agent-confirm={option.tone === "danger" ? option.label : undefined}
                variant="outline"
                className={cn(option.tone === "danger" && DANGER_ACTION_CLASS)}
              >
                {option.label}
              </AlertDialogAction>
            ))
          ) : request.kind === "alert" ? (
            <AlertDialogAction data-decision-focus="confirm">
              {request.confirmLabel}
            </AlertDialogAction>
          ) : (
            <>
              <AlertDialogCancel data-decision-focus="cancel">
                {request.cancelLabel}
              </AlertDialogCancel>
              <AlertDialogAction
                variant={isDanger ? "outline" : "default"}
                className={isDanger ? DANGER_ACTION_CLASS : undefined}
                data-decision-focus="confirm"
                data-agent-confirm={isDanger ? request.title : undefined}
              >
                {request.confirmLabel}
              </AlertDialogAction>
            </>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
