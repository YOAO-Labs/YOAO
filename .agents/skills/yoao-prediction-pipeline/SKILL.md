---
name: yoao-prediction-pipeline
description: Change or diagnose YOAO current-task or bulk preannotation, pipeline graphs, backend capabilities, durable dispatch, prediction recovery and final labeling writes.
---

# Preannotation pipeline contracts

## Trace validation and execution

1. Start at `apps/web/src/pages/AIPreAnnotate/hooks/usePipelineComposer.ts` and `utils/pipelineGraph.ts` for the composer. Check the wire contract in `packages/python-sdk/src/yoao_inference_contract/preannotate.py`. `PreannotateRequest` requires one root (`parent_stage is None`), smaller parent IDs and at most three levels. Only direct children of the root may use `drop_box`. Preserve geometry and index lineage through intermediate stages, including nonzero root IDs.
2. Follow `apps/api/app/api/v1/projects.py` into `services/pipeline_validation.py`. Separate save-time hints from dispatch-time rejection. Check parent ROI geometry, child crop or bbox prompt support, attribute output types, and the selected model's advertised capabilities. The CPU queue requires a nonempty set of explicitly CPU stages. Mixed or unspecified devices route to the GPU queue.
3. In `trigger_preannotation`, freeze the selected model, execution scope and input bindings. Preserve the order in `services/jobs_dispatch.py` and its caller. Prepare the dispatch lease, commit the job and intent, then publish the frozen request. A broker retry must keep its execution identity.
4. `workers/tasks.py` adapts Celery to `application/preannotation_execution.py` under `apps/api/app/`. Algorithms live under `apps/inference/src/yoao_inference/` in `execution_pipeline.py`, `execution_context.py` and `roi.py`. A dispatch veto stops execution even if a stage permits partial model failure. Keep frame fan-out separate from image multistage execution.

## Match the initiating scope

- `_validate_workbench_task_scope` checks one editable task, the caller's current access, phase, admin lock and other users' locks. An in-progress task or eligible draft can qualify. Review and completed tasks are ineligible.
- `_validate_preannotate_task_scope` checks explicit bulk selections. Require pending tasks, matching project and requested batch, no active edit lock and no admin lock. Tasks may be unbatched. A containing batch must be active or a completely unassigned draft. Preserve draft state and predictions through later assignment. Recheck eligibility when assignments change.

Keep project counts, selectors, route canonicalization, queued payload and worker revalidation aligned. For accepted inputs, native masks, video, retries, secondary inference and late writes, follow [input and write boundaries](references/write-boundaries.md).

## Verify the changed path

Use the adjacent composer and graph tests, `apps/inference/tests/test_preannotate.py` and affected API tests such as `apps/api/tests/test_project_pipelines.py` or `test_admin_preannotate.py`. Exercise the failing route and relevant scope, lock or assignment race. Use [yoao-runtime](../yoao-runtime/SKILL.md) for isolated tests and worker refresh.

See [prediction architecture](https://yoao-labs.github.io/YOAO-Docs/dev/concepts/prediction-pipeline) and [inference protocol](https://yoao-labs.github.io/YOAO-Docs/plugins/protocols/inference-v2). Use [yoao-online-learning](../yoao-online-learning/SKILL.md) for model return and release, and [yoao-backend-boundaries](../yoao-backend-boundaries/SKILL.md) for plugin installation or GPU lifecycle.
