import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { BatchResponse } from "@/api/batches";
import { AIInspectorPanel } from "@/pages/Workbench/shell/AIInspectorPanel";
import { TaskQueuePanel } from "@/pages/Workbench/shell/TaskQueuePanel";
import { VideoTrackSidebar } from "@/pages/Workbench/stage/VideoTrackSidebar";
import type { AiBox, PredictionSourceVisibility } from "@/pages/Workbench/state/transforms";
import type { Annotation, AnnotationResponse, TaskResponse } from "@/types";
import "@/styles/shadcn.css";

const batches: BatchResponse[] = [
  {
    id: "batch-1",
    project_id: "queues",
    dataset_id: null,
    display_id: "B-1",
    name: "第一批次",
    description: "",
    status: "annotating",
    priority: 0,
    deadline: null,
    assigned_user_ids: [],
    annotator_id: null,
    reviewer_id: null,
    annotator: null,
    reviewer: null,
    total_tasks: 2,
    completed_tasks: 0,
    review_tasks: 2,
    approved_tasks: 0,
    rejected_tasks: 0,
    progress_pct: 0,
    created_by: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: null,
    review_feedback: null,
    reviewed_at: null,
    reviewed_by: null,
    admin_locked: false,
    admin_lock_reason: null,
    admin_locked_at: null,
    admin_locked_by: null,
  },
];

const task: TaskResponse = {
  id: "t1",
  project_id: "queues",
  display_id: "T-1",
  file_name: "街景.png",
  file_url: null,
  file_type: "image",
  tags: [],
  status: "review",
  assignee_id: null,
  assignee: null,
  reviewer: null,
  is_labeled: true,
  overlap: 0,
  total_annotations: 12,
  total_predictions: 1,
  batch_id: null,
  sequence_order: null,
  image_width: 1000,
  image_height: 500,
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
const tasks = [
  task,
  {
    ...task,
    id: "t2",
    display_id: "TASK-2026-东区采集-042",
    file_name: "站台北侧_连续采集样本_第十二批次_夜间复核_0042.webp",
  },
];
const manual: Annotation = {
  id: "manual",
  cls: "车辆",
  source: "manual",
  conf: 1,
  x: 0.1,
  y: 0.2,
  w: 0.3,
  h: 0.4,
};
const prediction: AiBox = {
  ...manual,
  id: "ai",
  cls: "站台边缘等待区域中的通勤车辆",
  source: "prediction_based",
  predictionId: "p1",
  shapeIndex: 0,
  predictionSource: "external_import",
  conf: 0.91,
  attributes: { text: "站台北侧\n" + "连续文本识别结果".repeat(8) + "终点", weather: "小雨" },
};

const track: AnnotationResponse = {
  id: "track",
  task_id: task.id,
  project_id: task.project_id,
  user_id: null,
  source: "manual",
  annotation_type: "video_track_bbox",
  class_name: "连续穿过车站的通勤车辆",
  geometry: {
    type: "video_track_bbox",
    track_id: "track-站台北侧-0042",
    keyframes: [{ frame_index: 0, bbox: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 }, source: "prediction" }],
  },
  confidence: null,
  parent_prediction_id: null,
  parent_annotation_id: null,
  lead_time: null,
  is_active: true,
  ground_truth: false,
  created_at: task.created_at,
  updated_at: null,
};
const tracks: AnnotationResponse[] = [
  track,
  {
    ...track,
    id: "mask",
    annotation_type: "video_track_mask",
    class_name: "站台区域的分割掩码",
    geometry: {
      type: "video_track_mask",
      track_id: "mask-track",
      keyframes: [
        {
          frame_index: 0,
          source: "manual",
          mask: {
            encoding: "coco_rle_ref",
            size: [2, 3],
            object_key: "fixture/mask",
            sha256: "a".repeat(64),
            runs: 3,
            bytes: 12,
          },
        },
      ],
    },
  },
];
const video = location.search === "?video";

function Fixture() {
  const [taskId, selectTask] = useState(task.id);
  const [selectedBatchId, selectBatch] = useState<string | null>(null);
  const [selected, select] = useState<string | null>(null);
  const [candidates, setCandidates] = useState([prediction]);
  const [sourceVisibility, setSourceVisibility] = useState<PredictionSourceVisibility>({
    ml_backend: true,
    external_import: true,
  });
  const [annotations, setAnnotations] = useState([manual]);
  const [hiddenId, setHiddenId] = useState<string | null>(null);
  const visibleCandidates = candidates.filter((box) =>
    box.predictionSource === "external_import"
      ? sourceVisibility.external_import
      : sourceVisibility.ml_backend,
  );
  return (
    <div className="grid h-screen grid-cols-[minmax(0,9fr)_minmax(0,11fr)]">
      <TaskQueuePanel
        open
        floatingSection="queue"
        isOwner
        classes={[]}
        toolLabel="选择"
        toolIcon="rect"
        activeClass=""
        tasks={tasks}
        taskId={taskId}
        taskIdx={tasks.findIndex((item) => item.id === taskId)}
        hasNextPage={false}
        isFetchingNextPage={false}
        onFetchNextPage={() => {}}
        onSelectTask={selectTask}
        batches={batches}
        selectedBatchId={selectedBatchId}
        onSelectBatch={selectBatch}
        width={180}
        onResize={() => {}}
      />
      <AIInspectorPanel
        open
        floating
        width={220}
        onResize={() => {}}
        imageWidth={1000}
        imageHeight={500}
        aiBoxes={video ? [] : visibleCandidates}
        predictionSourceFilter={
          video
            ? undefined
            : {
                visibility: sourceVisibility,
                counts: {
                  ml_backend: candidates.filter((b) => b.predictionSource !== "external_import")
                    .length,
                  external_import: candidates.filter(
                    (b) => b.predictionSource === "external_import",
                  ).length,
                },
                totalCount: candidates.length,
                visibleCount: visibleCandidates.length,
                onToggle: (source, visible) =>
                  setSourceVisibility((prev) => ({ ...prev, [source]: visible })),
              }
        }
        userBoxes={video ? [] : annotations}
        videoTrackPanel={
          video && (
            <VideoTrackSidebar
              annotations={tracks}
              selectedId={selected}
              frameIndex={0}
              readOnly={false}
              hiddenTrackIds={new Set(hiddenId ? [hiddenId] : [])}
              lockedTrackIds={new Set()}
              onSelect={select}
              onToggleHiddenTrack={(id) => setHiddenId(hiddenId === id ? null : id)}
              onToggleLockedTrack={() => {}}
              onUpdate={() => {}}
            />
          )
        }
        selectedId={selected}
        onSelect={select}
        onClearSelection={() => select(null)}
        onAcceptPrediction={(box) => {
          setCandidates([]);
          setAnnotations([...annotations, box]);
        }}
        onDeleteUserBox={(id) => setAnnotations(annotations.filter((box) => box.id !== id))}
      />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
