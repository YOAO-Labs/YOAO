import { useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Icon } from "@/components/ui/Icon";
import { ReviewerMiniPanel } from "@/pages/Review/ReviewerMiniPanel";
import { Topbar } from "@/pages/Workbench/shell/Topbar";
import type { VideoSegment } from "@/api/videoTracker";
import type { TaskResponse } from "@/types";
import "@/styles/shadcn.css";

document.documentElement.dataset.theme = matchMedia("(prefers-color-scheme: dark)").matches
  ? "dark"
  : "light";

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});

const videoTask: TaskResponse = {
  id: "task-1036",
  project_id: "proj-video-dev",
  display_id: "T-1036",
  file_name: "tracking_scene.mp4",
  file_url: null,
  file_type: "video",
  tags: [],
  status: "in_progress",
  assignee_id: "user-annotator",
  assignee: {
    id: "user-annotator",
    name: "陈林",
    email: "annotator@example.com",
    role: "employee",
    avatar_initial: "陈",
    avatar_ref: null,
  },
  reviewer: null,
  is_labeled: false,
  overlap: 0,
  total_annotations: 4,
  total_predictions: 2,
  batch_id: "batch-1",
  sequence_order: 1,
  image_width: 1920,
  image_height: 1080,
  thumbnail_url: null,
  blurhash: null,
  video_metadata: null,
  submitted_at: null,
  reviewer_id: null,
  reviewer_claimed_at: null,
  reviewed_at: null,
  reject_reason: null,
  skip_reason: null,
  skipped_at: null,
  reopened_count: 0,
  last_reopened_at: null,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: null,
};

const segments: VideoSegment[] = [
  {
    id: "seg-1",
    start_frame: 0,
    end_frame: 120,
    work_start_frame: 0,
    work_end_frame: 120,
    segment_index: 0,
    status: "assigned",
    assignee_id: "user-annotator",
  },
];

const noop = () => {};

function Fixture() {
  const reviewMode = location.search.slice(1) === "review";
  const [activeSegmentId, setActiveSegmentId] = useState<string | null>(segments[0].id);
  const [trackerOpen, setTrackerOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);

  const layoutMenuSlot = (
    <button
      type="button"
      data-workbench-layout-control
      aria-label="布局"
      title="布局"
      aria-haspopup="dialog"
      aria-expanded={false}
      onClick={noop}
      className="inline-flex h-(--sc-ctrl-h-xs) shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 text-sm text-muted-foreground hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring @max-[1100px]:w-(--sc-ctrl-h-xs) @max-[1100px]:justify-center @max-[1100px]:p-0"
    >
      <span className="@max-[1100px]:hidden">布局</span>
      <Icon name="grid" size={14} className="hidden @max-[1100px]:block" />
      <Icon name="chevDown" size={12} className="@max-[1100px]:hidden" />
    </button>
  );

  return (
    <QueryClientProvider client={queryClient}>
      <Topbar
        projectName="真实城市交通追踪（截图）"
        projectDisplayId="P-VIDEO-DEV"
        task={reviewMode ? { ...videoTask, status: "review" } : videoTask}
        taskIdx={0}
        taskTotal={1}
        aiRunning={false}
        batchStatus="pre_annotated"
        isSubmitting={false}
        onShowHotkeys={noop}
        onBack={noop}
        onToggleSide={noop}
        sides={{ left: "open", right: "open" }}
        layoutMenuSlot={layoutMenuSlot}
        onRunAi={() => setAiOpen((open) => !open)}
        aiOpen={aiOpen}
        isVideoTask
        onToggleTracker={() => setTrackerOpen((open) => !open)}
        trackerOpen={trackerOpen}
        onPrev={noop}
        onNext={noop}
        onSubmit={noop}
        onSmartNextOpen={noop}
        onOpenWorkbenchSettings={noop}
        onSkip={noop}
        mode={reviewMode ? "review" : "annotate"}
        reviewInfoSlot={reviewMode ? <ReviewerMiniPanel /> : undefined}
        canUndo={true}
        canRedo={false}
        onUndo={noop}
        onRedo={noop}
        onApprove={reviewMode ? noop : undefined}
        onReject={reviewMode ? noop : undefined}
        videoSegments={segments}
        activeVideoSegmentId={activeSegmentId}
        onSelectVideoSegment={setActiveSegmentId}
      />
    </QueryClientProvider>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
