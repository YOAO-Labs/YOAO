import { lazy, useEffect, useRef, useState } from "react";

import { AfterFirstOpen } from "@/components/ui/AfterFirstOpen";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { useOnboardingProjectState } from "@/hooks/useOnboardingProjectState";
import { annotationGuideVersion, isGuideSeen, markGuideSeen } from "@/utils/annotationGuide";

const GuideDialog = lazy(() => import("./GuideDialog"));

export interface GuidePanelProps {
  projectId: string;
  userId?: string | null;
  guideVersion?: string;
  content: string | null | undefined;
  projectName?: string;
  backdropBlur?: boolean;
}

export function guidePanelScopeKey({
  projectId,
  userId,
  guideVersion,
  content,
}: Pick<GuidePanelProps, "projectId" | "userId" | "guideVersion" | "content">): string {
  const version = guideVersion ?? annotationGuideVersion(content);
  return `${userId ?? "anonymous"}:${projectId}:${version}`;
}

export function GuidePanel({
  projectId,
  userId,
  guideVersion,
  content,
  projectName,
  backdropBlur = true,
}: GuidePanelProps) {
  const trimmed = (content ?? "").trim();
  const version = guideVersion ?? annotationGuideVersion(content);
  const scopeKey = guidePanelScopeKey({ projectId, userId, guideVersion, content });
  const {
    markGuideRead,
    retry,
    saveError,
    isSaving,
    guideRead: serverGuideRead,
  } = useOnboardingProjectState(projectId, version);
  const [open, setOpen] = useState(false);
  const [confirmed, setConfirmed] = useState(() => isGuideSeen(userId, projectId, version));
  const scopeRef = useRef(scopeKey);
  const triggerRef = useRef<HTMLButtonElement>(null);

  scopeRef.current = scopeKey;
  useEffect(() => {
    scopeRef.current = scopeKey;
    setOpen(false);
    setConfirmed(isGuideSeen(userId, projectId, version));
  }, [projectId, scopeKey, userId, version]);

  const guideRead = serverGuideRead || confirmed || isGuideSeen(userId, projectId, version);

  const confirmRead = async () => {
    const requestScope = scopeKey;
    const ok = await markGuideRead();
    if (scopeRef.current !== requestScope || !ok) return;
    markGuideSeen(userId, projectId, version);
    setConfirmed(true);
  };

  const retryRead = async () => {
    const requestScope = scopeKey;
    const ok = await retry();
    if (scopeRef.current !== requestScope || !ok) return;
    markGuideSeen(userId, projectId, version);
    setConfirmed(true);
  };

  if (!trimmed) return null;

  return (
    <>
      <div className="relative flex shrink-0 items-center">
        <Button
          ref={triggerRef}
          variant="ghost"
          size="sm"
          type="button"
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen(true)}
          aria-label="标注指引"
          title="标注指引"
          data-workbench-guide-trigger=""
          data-testid="wb-guide-trigger"
          className="h-(--sc-ctrl-h-xs) gap-1.5 px-2 text-muted-foreground hover:text-foreground @max-[700px]:w-7 @max-[700px]:p-0"
        >
          <Icon name="book" size={14} />
          <span className="@max-[700px]:hidden">标注指引</span>
        </Button>
        {!guideRead && (
          <span
            role="status"
            aria-label="未读"
            title="有未读标注指引"
            data-testid="wb-guide-unread"
            className="pointer-events-none absolute -right-0.5 top-0 size-2 rounded-full bg-status-info ring-2 ring-card"
          />
        )}
      </div>
      <AfterFirstOpen open={open}>
        <GuideDialog
          open={open}
          onOpenChange={setOpen}
          backdropBlur={backdropBlur}
          triggerRef={triggerRef}
          projectName={projectName}
          projectId={projectId}
          scopeKey={scopeKey}
          guide={trimmed}
          guideRead={guideRead}
          saveError={saveError}
          isSaving={isSaving}
          confirmRead={confirmRead}
          retryRead={retryRead}
        />
      </AfterFirstOpen>
    </>
  );
}
