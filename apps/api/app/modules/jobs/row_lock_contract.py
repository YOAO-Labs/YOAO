"""Fixed native Jobs row locks in the caller's transaction."""

JOBS_ROW_LOCK_PROTOCOL = "aap-jobs-row-locks/v1"
JOBS_ROW_LOCK_FUNCTIONS = {
    "update": "yoao_jobs_v1.read_job_for_update",
    "share_nowait": "yoao_jobs_v1.read_job_for_share_nowait",
    "update_nowait": "yoao_jobs_v1.read_job_for_update_nowait",
}
JOBS_EXECUTION_SNAPSHOT_PROTOCOL = "aap-jobs-execution-snapshot/v1"
JOBS_EXECUTION_SNAPSHOT_FUNCTION = "yoao_jobs_v1.read_job_execution_snapshot"
