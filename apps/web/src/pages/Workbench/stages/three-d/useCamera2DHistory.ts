import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type {
  AnnotationLinkTrackPayload,
  AnnotationPayload,
  AnnotationUpdatePayload,
} from "@/api/tasks";
import type { AnnotationResponse } from "@/types";
import { useToastStore } from "@/components/ui/Toast";
import { isCurrentAuthOwner, useAuthStore } from "@/stores/authStore";
import { randomId } from "@/utils/id";
import { toolUnitForGeometryType } from "../../stage/tools/toolUnits";
import type { Camera2DOwnershipKind } from "./multimodalAnnotations";

export type Camera2DHistoryCommand =
  | {
      kind: "create";
      annotationId: string;
      payload: AnnotationPayload;
    }
  | {
      kind: "update";
      annotationId: string;
      before: AnnotationUpdatePayload;
      after: AnnotationUpdatePayload;
    }
  | {
      kind: "delete";
      annotation: AnnotationResponse;
      ownership: Camera2DOwnershipKind;
      restoreRequestId?: string;
    }
  | {
      kind: "link-track";
      annotationId: string;
      beforeSceneTrackId: string | null;
      afterSceneTrackId: string | null;
      beforeClassName: string;
      afterClassName: string;
      currentVersion: number;
    };

export interface Camera2DHistoryMutations {
  createAnnotation: {
    mutateAsync: (payload: AnnotationPayload) => Promise<AnnotationResponse>;
  };
  updateAnnotation: {
    mutateAsync: (args: {
      annotationId: string;
      payload: AnnotationUpdatePayload;
      etag?: string;
    }) => Promise<AnnotationResponse>;
  };
  deleteAnnotation: {
    mutateAsync: (annotationId: string) => Promise<unknown>;
  };
  linkAnnotationTrack: {
    mutateAsync: (args: {
      annotationId: string;
      payload: AnnotationLinkTrackPayload;
    }) => Promise<AnnotationResponse>;
  };
}

export interface UseCamera2DHistoryOptions {
  getLatestAnnotation?: (annotationId: string) => AnnotationResponse | undefined;
  onAnnotationIdRemapped?: (previousId: string, nextId: string) => void;
  onReplayError?: (message: string, error: unknown) => void;
}

interface Camera2DHistoryState {
  scopeKey: string;
  undo: Camera2DHistoryCommand[];
  redo: Camera2DHistoryCommand[];
  busy: boolean;
}

function commandAnnotationId(command: Camera2DHistoryCommand): string {
  return command.kind === "delete" ? command.annotation.id : command.annotationId;
}

function remapCommand(
  command: Camera2DHistoryCommand,
  previousId: string,
  nextId: string,
): Camera2DHistoryCommand {
  if (commandAnnotationId(command) !== previousId) return command;
  switch (command.kind) {
    case "create":
    case "update":
    case "link-track":
      return { ...command, annotationId: nextId };
    case "delete":
      return { ...command, annotation: { ...command.annotation, id: nextId } };
    default: {
      const _exhaustive: never = command;
      return _exhaustive;
    }
  }
}

function remapStateIds(state: Camera2DHistoryState, previousId: string, nextId: string): void {
  state.undo = state.undo.map((cmd) => remapCommand(cmd, previousId, nextId));
  state.redo = state.redo.map((cmd) => remapCommand(cmd, previousId, nextId));
}

function syncLinkTrackVersions(
  state: Camera2DHistoryState,
  annotationId: string,
  version: number,
): void {
  const sync = (cmd: Camera2DHistoryCommand): Camera2DHistoryCommand =>
    cmd.kind === "link-track" && cmd.annotationId === annotationId
      ? { ...cmd, currentVersion: version }
      : cmd;
  state.undo = state.undo.map(sync);
  state.redo = state.redo.map(sync);
}

export function buildCamera2DRestorePayload(
  annotation: AnnotationResponse,
  ownership: Camera2DOwnershipKind,
  clientRequestId: string,
): AnnotationPayload {
  const base: AnnotationPayload = {
    client_request_id: clientRequestId,
    annotation_type: annotation.annotation_type,
    tool_unit_id:
      ownership === "linked-3d"
        ? "lidar_box_3d"
        : (annotation.tool_unit_id ?? toolUnitForGeometryType(annotation.geometry.type)),
    class_name: annotation.class_name,
    geometry: annotation.geometry,
    sensor_role: annotation.sensor_role ?? undefined,
    sensor_visibility: annotation.sensor_visibility ?? "visible",
    confidence: annotation.confidence ?? undefined,
    parent_prediction_id: annotation.parent_prediction_id ?? undefined,
    lead_time: annotation.lead_time ?? undefined,
    attributes: annotation.attributes ?? undefined,
  };
  if (ownership === "linked-3d" && annotation.scene_track_id) {
    return {
      ...base,
      scene_track_id: annotation.scene_track_id,
      ...(annotation.track_id ? { track_id: annotation.track_id } : {}),
    };
  }
  if (ownership === "standalone-track" && annotation.track_id) {
    return {
      ...base,
      temporal_scope: "track",
      track_id: annotation.track_id,
    };
  }
  return {
    ...base,
    temporal_scope: "frame",
  };
}

function hasPayloadKeys(payload: AnnotationUpdatePayload): boolean {
  return Object.keys(payload).length > 0;
}

export function useCamera2DHistory(
  taskId: string | null,
  mutations: Camera2DHistoryMutations,
  options: UseCamera2DHistoryOptions = {},
) {
  const userId = useAuthStore((state) => state.user?.id ?? "");
  const sessionId = useAuthStore((state) => state.sessionId);
  const pushToast = useToastStore((state) => state.push);
  const scopeKey = `${userId}:${sessionId}:${taskId ?? ""}`;

  const stateRef = useRef<Camera2DHistoryState>({
    scopeKey,
    undo: [],
    redo: [],
    busy: false,
  });
  const [snapshot, setSnapshot] = useState({ undoCount: 0, redoCount: 0, busy: false });
  const mountedRef = useRef(true);
  const mutationsRef = useRef(mutations);
  mutationsRef.current = mutations;
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const publish = useCallback(() => {
    if (!mountedRef.current) return;
    const s = stateRef.current;
    setSnapshot({
      undoCount: s.undo.length,
      redoCount: s.redo.length,
      busy: s.busy,
    });
  }, []);

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useLayoutEffect(() => {
    if (stateRef.current.scopeKey !== scopeKey) {
      stateRef.current = {
        scopeKey,
        undo: [],
        redo: [],
        busy: false,
      };
      publish();
    }
  }, [publish, scopeKey]);

  const push = useCallback(
    (command: Camera2DHistoryCommand) => {
      if (!taskId) return;
      const state = stateRef.current;
      state.undo = [...state.undo, command];
      state.redo = [];
      publish();
    },
    [publish, taskId],
  );

  const clear = useCallback(() => {
    const state = stateRef.current;
    state.undo = [];
    state.redo = [];
    state.busy = false;
    publish();
  }, [publish]);

  const execute = useCallback(
    async (direction: "undo" | "redo") => {
      const state = stateRef.current;
      if (state.busy || !taskId) return;
      const fromKey = direction === "undo" ? "undo" : "redo";
      const toKey = direction === "undo" ? "redo" : "undo";
      const sourceStack = state[fromKey];
      const command = sourceStack[sourceStack.length - 1];
      if (!command) return;

      const capturedScope = state.scopeKey;
      const capturedUserId = userId;
      const capturedSessionId = sessionId;
      const ownsScope = () =>
        mountedRef.current &&
        stateRef.current.scopeKey === capturedScope &&
        (!capturedUserId ||
          (isCurrentAuthOwner(capturedUserId) &&
            useAuthStore.getState().sessionId === capturedSessionId));

      state.busy = true;
      publish();

      try {
        const muts = mutationsRef.current;
        const opts = optionsRef.current;
        let nextCommand: Camera2DHistoryCommand = command;

        switch (command.kind) {
          case "create": {
            if (direction === "undo") {
              await muts.deleteAnnotation.mutateAsync(command.annotationId);
              nextCommand = {
                ...command,
                payload: { ...command.payload, client_request_id: randomId() },
              };
            } else {
              const payload: AnnotationPayload = {
                ...command.payload,
                client_request_id: command.payload.client_request_id ?? randomId(),
              };
              const created = await muts.createAnnotation.mutateAsync(payload);
              const prevId = command.annotationId;
              nextCommand = {
                ...command,
                annotationId: created.id,
                payload,
              };
              if (created.id !== prevId) {
                remapStateIds(state, prevId, created.id);
                opts.onAnnotationIdRemapped?.(prevId, created.id);
              }
            }
            break;
          }
          case "update": {
            const targetPayload = direction === "undo" ? command.before : command.after;
            if (hasPayloadKeys(targetPayload)) {
              const updated = await muts.updateAnnotation.mutateAsync({
                annotationId: command.annotationId,
                payload: targetPayload,
              });
              if (updated?.version != null) {
                syncLinkTrackVersions(state, command.annotationId, updated.version);
              }
            }
            break;
          }
          case "delete": {
            if (direction === "undo") {
              const reqId = command.restoreRequestId ?? randomId();
              const restorePayload = buildCamera2DRestorePayload(
                command.annotation,
                command.ownership,
                reqId,
              );
              const restored = await muts.createAnnotation.mutateAsync(restorePayload);
              const prevId = command.annotation.id;
              nextCommand = {
                ...command,
                annotation: { ...command.annotation, ...restored },
                restoreRequestId: undefined,
              };
              if (restored.id !== prevId) {
                remapStateIds(state, prevId, restored.id);
                opts.onAnnotationIdRemapped?.(prevId, restored.id);
              }
            } else {
              await muts.deleteAnnotation.mutateAsync(command.annotation.id);
              nextCommand = {
                ...command,
                restoreRequestId: randomId(),
              };
            }
            break;
          }
          case "link-track": {
            const targetSceneTrackId =
              direction === "undo" ? command.beforeSceneTrackId : command.afterSceneTrackId;
            const targetClassName =
              direction === "undo" ? command.beforeClassName : command.afterClassName;
            const latestVersion =
              opts.getLatestAnnotation?.(command.annotationId)?.version ?? command.currentVersion;
            const linked = await muts.linkAnnotationTrack.mutateAsync({
              annotationId: command.annotationId,
              payload: {
                target_scene_track_id: targetSceneTrackId,
                expected_version: latestVersion,
              },
            });
            let nextVersion = linked.version ?? latestVersion + 1;
            if (
              targetSceneTrackId === null &&
              targetClassName &&
              linked.class_name !== targetClassName
            ) {
              const reclassified = await muts.updateAnnotation.mutateAsync({
                annotationId: command.annotationId,
                payload: { class_name: targetClassName },
              });
              nextVersion = reclassified.version ?? nextVersion + 1;
            }
            nextCommand = {
              ...command,
              currentVersion: nextVersion,
            };
            syncLinkTrackVersions(state, command.annotationId, nextVersion);
            break;
          }
          default: {
            const _exhaustive: never = command;
            return _exhaustive;
          }
        }

        if (!ownsScope()) return;
        state[fromKey] = state[fromKey].slice(0, -1);
        state[toKey] = [...state[toKey], nextCommand];
      } catch (error) {
        if (ownsScope()) {
          const label = direction === "undo" ? "撤销" : "重做";
          const msg = `2D 相机标注${label}失败`;
          if (optionsRef.current.onReplayError) {
            optionsRef.current.onReplayError(msg, error);
          } else {
            pushToast({ msg, sub: String(error), kind: "error" });
          }
        }
      } finally {
        if (stateRef.current === state) {
          state.busy = false;
          publish();
        }
      }
    },
    [publish, pushToast, sessionId, taskId, userId],
  );

  const undo = useCallback(() => execute("undo"), [execute]);
  const redo = useCallback(() => execute("redo"), [execute]);

  return {
    push,
    undo,
    redo,
    clear,
    canUndo: snapshot.undoCount > 0 && !snapshot.busy,
    canRedo: snapshot.redoCount > 0 && !snapshot.busy,
    busy: snapshot.busy,
  };
}
