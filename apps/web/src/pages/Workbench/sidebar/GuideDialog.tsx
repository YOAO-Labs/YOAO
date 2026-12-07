import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { lazy, Suspense, useRef, type RefObject } from "react";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/shadcn/ui/dialog";
import { Button } from "@/components/ui/Button";
import { CopyableError } from "@/components/ui/CopyableError";
import { Icon } from "@/components/ui/Icon";
import { useGuideAssets } from "@/hooks/useGuideAssets";
import {
  WORKBENCH_DIALOG_CONTENT_CLASS,
  workbenchDialogOverlayClass,
} from "../shell/workbenchDialogClasses";

const GuideMarkdownView = lazy(() => import("@/components/markdown/GuideMarkdownView"));

export default function GuideDialog({
  open,
  onOpenChange,
  backdropBlur,
  triggerRef,
  projectId,
  projectName,
  scopeKey,
  guide: trimmed,
  guideRead,
  saveError,
  isSaving,
  confirmRead,
  retryRead,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  backdropBlur: boolean;
  triggerRef: RefObject<HTMLButtonElement | null>;
  projectId: string;
  projectName?: string;
  scopeKey: string;
  guide: string;
  guideRead: boolean;
  saveError: string | null;
  isSaving: boolean;
  confirmRead: () => Promise<void>;
  retryRead: () => Promise<void>;
}) {
  const dialogContentRef = useRef<HTMLDivElement>(null);
  const { resolveImage, imageScope } = useGuideAssets(projectId);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        ref={dialogContentRef}
        showCloseButton={false}
        initialFocus="content"
        finalFocus={() => triggerRef.current}
        data-testid="wb-guide-dialog"
        data-workbench-guide=""
        className={WORKBENCH_DIALOG_CONTENT_CLASS}
        overlayProps={{
          className: workbenchDialogOverlayClass(backdropBlur),
          "data-testid": "wb-guide-overlay",
          "data-workbench-guide": "",
        }}
      >
        <header className="flex shrink-0 items-start justify-between gap-4 border-b border-border px-(--sc-pad-panel) py-(--sc-pad-panel-bar-y)">
          <div className="flex min-w-0 flex-col gap-1">
            <DialogTitle className="text-md font-semibold leading-6 text-foreground">
              标注指引
            </DialogTitle>
            <DialogDescription className="text-sm text-muted-foreground">
              {projectName ? `项目：${projectName}` : "当前项目的标注规则与示例"}
            </DialogDescription>
          </div>
          <DialogClose
            aria-label="关闭指引"
            title="关闭指引"
            data-testid="wb-guide-close"
            className="inline-flex size-8 shrink-0 items-center justify-center rounded-md border-0 bg-transparent text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            <Icon name="x" size={16} />
          </DialogClose>
        </header>
        <ScrollArea className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-(--sc-pad-panel)">
          <div className="mx-auto w-full max-w-3xl">
            <Suspense
              fallback={
                <p role="status" className="text-sm text-muted-foreground">
                  加载指引正文…
                </p>
              }
            >
              <GuideMarkdownView
                content={trimmed}
                resolveImage={resolveImage}
                imageScope={JSON.stringify([scopeKey, imageScope])}
                modalContainerRef={dialogContentRef}
              />
            </Suspense>
          </div>
        </ScrollArea>

        <footer
          data-testid="wb-guide-footer"
          className="flex shrink-0 flex-col gap-3 border-t border-border bg-card px-(--sc-pad-panel) py-(--sc-pad-panel-bar-y) md:flex-row md:items-center md:justify-between"
        >
          <div className="min-w-0 text-sm text-muted-foreground">
            {guideRead ? "已确认阅读当前版本" : "阅读完整指引后确认，指南更新后需重新确认"}
            {saveError && (
              <p role="alert" className="mt-1 text-sm text-status-danger">
                <CopyableError message={saveError} />
              </p>
            )}
          </div>
          <div className="flex shrink-0 items-center justify-end gap-2">
            {saveError && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => void retryRead()}
                disabled={isSaving}
                data-testid="wb-guide-retry"
              >
                {isSaving ? "保存中…" : "重试"}
              </Button>
            )}
            <Button
              type="button"
              variant="primary"
              size="sm"
              onClick={() => void confirmRead()}
              disabled={guideRead || isSaving}
              data-testid="wb-guide-confirm"
            >
              {isSaving ? "保存中…" : guideRead ? "已确认阅读" : "确认已阅读"}
            </Button>
          </div>
        </footer>
      </DialogContent>
    </Dialog>
  );
}
