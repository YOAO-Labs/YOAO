import type {
  TrainingDatasetSummary,
  TrainingDatasetInsightOverview,
  TrainingDatasetInsightComparison,
  TrainingDatasetAnalyzedSampleOut,
} from "@/api/trainingDatasets";

export const insightVersion: TrainingDatasetSummary = {
  id: "dataset-new",
  project_id: "project-1",
  name: "第二轮冻结数据",
  task: "detect",
  contract_profile: {
    schema: 3,
    task: "detect",
    media_type: "image",
    source_media_type: "image",
    format: "ultralytics-yolo",
    geometry: "normalized-bbox",
    bridge: "ultralytics-bbox-1",
  },
  status: "ready",
  progress_pct: 100,
  created_at: "2026-10-15T00:00:00Z",
  completed_at: null,
  creator_id: null,
  parent_id: null,
  async_job_id: null,
  error_code: null,
  error_message: null,
  package_sha256: "a".repeat(64),
  snapshot_digest: "b".repeat(64),
  size_bytes: 1024,
};
const validation = {
  manifest_digest: "manifest",
  semantic_digest: "semantic",
  evaluation_multiset_digest: "multiset",
  ordered_classes_digest: "classes",
};
