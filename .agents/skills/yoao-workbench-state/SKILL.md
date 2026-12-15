---
name: yoao-workbench-state
description: Change or diagnose YOAO Workbench docking, preferences, multimodal 2D/3D tracks, task navigation, playback, authenticated media, tracker recovery, discussion drafts or edit guards.
---

# Workbench state ownership

Trace the affected lifecycle through the existing owner before editing. Read only the relevant path:

| Behavior                          | Current entry points                                                                                                                           |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Outer layout and persistence      | `layout/WorkbenchDockWorkspace.tsx`, `layout/workbenchLayoutExecutor.ts`, `state/useWorkbenchWorkspaceLayout.ts`                               |
| Settings and preferences          | `shell/WorkbenchSettingsDialog.tsx`, `state/useWorkbenchConfig.ts`, `state/workbenchSettingsFields.ts`                                         |
| Named layout presets              | `state/useWorkbenchNamedPresets.ts`                                                                                                            |
| Discussion drafts and IME         | `shell/CommentInput.tsx`, `state/DiscussionDraftProvider.tsx`                                                                                  |
| Task navigation and leave guards  | `state/useWorkbenchTaskFlow.ts`, `state/taskNavigation.ts`, `state/shell/useWorkbenchTaskNavigation.ts`                                        |
| Native Mask mutations             | `state/useMaskMutationWorkflows.ts`, `state/maskMutationPolicy.ts`                                                                             |
| Video Mask correction             | `state/useVideoMaskCorrection.ts`, `state/videoMaskCorrectionFlow.ts`                                                                          |
| Tracker seed/propagation          | `state/useTrackerSeedCollection.ts`, `apps/web/src/hooks/useVideoTrackerJobs.ts`                                                               |
| Batch backend selection           | `state/useBatchBackendSelection.ts`                                                                                                            |
| Shared playback                   | `playback/PlaybackDock.tsx`, `playback/PlaybackTimeline.tsx`, `playback/useScenePlaybackDockModel.ts`, `playback/useVideoPlaybackDockModel.ts` |
| Multimodal canvas and track scope | `stages/three-d/MultimodalCanvasDockview.tsx`, `stages/three-d/multimodalAnnotations.ts`, `stage/lidarToolUnits.ts`                            |
| Task locks                        | `apps/web/src/hooks/useTaskLock.ts`                                                                                                            |

Short paths above are relative to `apps/web/src/pages/Workbench/`. Use [lifecycle cases](references/lifecycle.md) for the specific failure boundaries.

Keep domain rules with their owners. The shell model composes state and commands for views such as `MaskConfirmDialogs.tsx` and `SelectionCardContent.tsx`. Check the outer layout grammar in `layout/workbenchLayoutSnapshot.ts` and `apps/api/app/modules/identity/workbench_workspace.py`. Derive supported panels, versions and contexts from those sources. The nested camera/3D Dockview has a separate session layout.

Keep corrupt/newer-schema recovery distinct from missing preferences. Failed loading must not authorize writing defaults over saved data. Retain pending writes and error/retry semantics across context changes without letting retired work mutate a new user/task.

Verify the smallest applicable regression and the affected real interaction: edit, switch context, return, and reload when persistence is involved. For floating-panel defects, include dock/float/redock, focus/keyboard routing, and the shared-canvas surface. Do not infer successful persistence from a visually correct panel.
