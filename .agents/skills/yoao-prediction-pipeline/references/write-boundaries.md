# Prediction inputs and final writes

Paths below are relative to `apps/api/app/`.

## Bind inputs to the execution

- Follow `services/prediction_execution.py` and the candidate predicates in `application/preannotation_execution.py`. Eligible managed workbench images bind a single task through `accepted_input_ids`. Bulk image requests carry the accepted manifest identity and selection digest. Frame work uses its own accepted video contract. Do not feed scene, tracker or text requests through the image manifest path.
- Persist `execution_scope` in the durable job before fan-out. Preserve the exact task/frame, content, dimensions, transform, selected instance, model/deployment and class mapping. Reuse the frozen snapshot on retry. Never reconstruct missing identity from current selections or replace an expired receipt with today's original.
- Keep public provenance distinct from private receipts. Follow `services/reference_native_predictions.py` and `services/video_prediction_acceptance.py` to qualify the actual input and result before publishing native masks or video predictions.

## Recover durable results

Trace `application/preannotation_results.py`, `application/durable_preannotation.py` and `modules/labeling/preannotation_results/`. Match the execution generation, request digest and member ordinal. On redelivery inspect raw, prepared and applied receipts before issuing another model call.

In `_apply_ready_result`, check current authority and source bindings before per-member overwrite. A partial reference result preserves prior candidates. Commit new candidates, partial failure details and prediction IDs, and the applied receipt together. If the commit acknowledgement is uncertain, read the member receipt before retrying. Settle cancellation against committed results. A cooperative cancellation request and a terminal job have different write implications.

## Keep final writes with Labeling

- Carry the explicit `LabelingWriteScope` through inference. `services/labeling_write_guard.py` and `project_access.lock_current_project_access` recheck actor and original API Key, project, task/batch, editor, source annotation version and job state under the relevant locks. A late result or failure signal cannot publish into a superseding attempt.
- Secondary inference returns immutable facts. In `application/annotation_secondary_inference.py`, `SecondaryInferenceWritePort` binds those facts to the original session, task and annotation. `AnnotationService._apply_secondary_inference` owns attribute/child writes and version changes. Preserve audit and task-lock effects in the caller's transaction.

Use `apps/api/tests/test_prediction_commit_boundary.py` and `apps/api/tests/test_prediction_reference_delivery.py` for the affected delivery cases. Exercise the relevant race, such as source drift, revoked access, a changed annotation, terminal job or replaced attempt.
