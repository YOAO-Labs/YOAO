import { randomId } from "@/utils/id";
import { useCallback, useLayoutEffect, useMemo, useReducer, useRef } from "react";
import type { Annotation, PolygonGeometry } from "@/types";
import type { PolygonSliceCommitRequest } from "@/api/annotationSlices";
import type { Pt } from "./polygonGeom";
import {
  POLYGON_SLICE_POINT_LIMIT,
  polygonSliceUnavailableReason,
  slicePolygon,
} from "./shared/geometry/polygonSlice";

export type CommitPolygonSlice = (payload: PolygonSliceCommitRequest) => Promise<void>;

export type PolygonSliceSource = Annotation & { geometry: PolygonGeometry };

export interface PolygonSliceSession {
  owner: string;
  source: PolygonSliceSource;
  points: Pt[];
  preview?: [PolygonGeometry, PolygonGeometry];
  request?: PolygonSliceCommitRequest;
  busy?: boolean;
  invalid?: boolean;
  error?: string;
}

export type PolygonSliceState =
  | { readonly kind: "idle" }
  | {
      readonly kind: "drawing";
      readonly owner: string;
      readonly source: PolygonSliceSource;
      readonly points: Pt[];
      readonly error?: string;
    }
  | {
      readonly kind: "preview";
      readonly owner: string;
      readonly source: PolygonSliceSource;
      readonly points: Pt[];
      readonly preview: [PolygonGeometry, PolygonGeometry];
      readonly error?: string;
    }
  | {
      readonly kind: "committing";
      readonly owner: string;
      readonly source: PolygonSliceSource;
      readonly points: Pt[];
      readonly preview: [PolygonGeometry, PolygonGeometry];
      readonly request: PolygonSliceCommitRequest;
    }
  | {
      readonly kind: "commit_error";
      readonly owner: string;
      readonly source: PolygonSliceSource;
      readonly points: Pt[];
      readonly preview: [PolygonGeometry, PolygonGeometry];
      readonly request: PolygonSliceCommitRequest;
      readonly error: string;
    }
  | {
      readonly kind: "invalid";
      readonly owner: string;
      readonly source: PolygonSliceSource;
      readonly points: Pt[];
      readonly error: string;
    };

export type PolygonSliceAction =
  | { readonly type: "RESET" }
  | { readonly type: "BEGIN"; readonly owner: string; readonly source: PolygonSliceSource }
  | { readonly type: "ADD_POINT"; readonly point: Pt }
  | { readonly type: "SET_DRAWING_ERROR"; readonly error: string }
  | {
      readonly type: "PREVIEW_SUCCEEDED";
      readonly preview: [PolygonGeometry, PolygonGeometry];
    }
  | { readonly type: "BACK" }
  | { readonly type: "INVALIDATE"; readonly error: string }
  | { readonly type: "COMMIT_STARTED"; readonly request: PolygonSliceCommitRequest }
  | {
      readonly type: "COMMIT_SUCCEEDED";
      readonly owner: string;
      readonly idempotencyKey: string;
    }
  | {
      readonly type: "COMMIT_FAILED";
      readonly owner: string;
      readonly idempotencyKey: string;
      readonly error: string;
    };

export const INITIAL_POLYGON_SLICE_STATE: PolygonSliceState = { kind: "idle" };

export function polygonSliceReducer(
  state: PolygonSliceState,
  action: PolygonSliceAction,
): PolygonSliceState {
  switch (action.type) {
    case "RESET":
      return state.kind === "idle" ? state : INITIAL_POLYGON_SLICE_STATE;
    case "BEGIN":
      if (state.kind === "committing") return state;
      return {
        kind: "drawing",
        owner: action.owner,
        source: action.source,
        points: [],
      };
    case "ADD_POINT":
      if (state.kind !== "drawing") return state;
      return {
        ...state,
        points: [...state.points, action.point],
        error: undefined,
      };
    case "SET_DRAWING_ERROR":
      if (state.kind !== "drawing" && state.kind !== "preview") return state;
      return { ...state, error: action.error };
    case "PREVIEW_SUCCEEDED":
      if (state.kind !== "drawing" && state.kind !== "preview") return state;
      return {
        kind: "preview",
        owner: state.owner,
        source: state.source,
        points: state.points,
        preview: action.preview,
      };
    case "BACK":
      if (state.kind === "preview") {
        return {
          kind: "drawing",
          owner: state.owner,
          source: state.source,
          points: state.points,
        };
      }
      if (state.kind === "drawing") {
        return {
          ...state,
          points: state.points.slice(0, -1),
          error: undefined,
        };
      }
      return state;
    case "INVALIDATE":
      if (state.kind !== "drawing" && state.kind !== "preview") return state;
      return {
        kind: "invalid",
        owner: state.owner,
        source: state.source,
        points: state.points,
        error: action.error,
      };
    case "COMMIT_STARTED":
      if (state.kind !== "preview" && state.kind !== "commit_error") return state;
      return {
        kind: "committing",
        owner: state.owner,
        source: state.source,
        points: state.points,
        preview: state.preview,
        request: action.request,
      };
    case "COMMIT_SUCCEEDED":
      if (
        state.kind !== "committing" ||
        state.owner !== action.owner ||
        state.request.idempotency_key !== action.idempotencyKey
      ) {
        return state;
      }
      return INITIAL_POLYGON_SLICE_STATE;
    case "COMMIT_FAILED":
      if (
        state.kind !== "committing" ||
        state.owner !== action.owner ||
        state.request.idempotency_key !== action.idempotencyKey
      ) {
        return state;
      }
      return {
        kind: "commit_error",
        owner: state.owner,
        source: state.source,
        points: state.points,
        preview: state.preview,
        request: state.request,
        error: action.error,
      };
    default: {
      const _exhaustive: never = action;
      return _exhaustive;
    }
  }
}

export function polygonSliceSessionOf(state: PolygonSliceState): PolygonSliceSession | null {
  switch (state.kind) {
    case "idle":
      return null;
    case "drawing":
      return {
        owner: state.owner,
        source: state.source,
        points: state.points,
        error: state.error,
      };
    case "preview":
      return {
        owner: state.owner,
        source: state.source,
        points: state.points,
        preview: state.preview,
        error: state.error,
      };
    case "committing":
      return {
        owner: state.owner,
        source: state.source,
        points: state.points,
        preview: state.preview,
        request: state.request,
        busy: true,
      };
    case "commit_error":
      return {
        owner: state.owner,
        source: state.source,
        points: state.points,
        preview: state.preview,
        request: state.request,
        busy: false,
        error: state.error,
      };
    case "invalid":
      return {
        owner: state.owner,
        source: state.source,
        points: state.points,
        invalid: true,
        error: state.error,
      };
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

interface Options {
  owner: string;
  enabled: boolean;
  annotations: Annotation[];
  commit?: CommitPolygonSlice;
}

export function usePolygonSlice(options: Options) {
  const [sliceState, dispatchRaw] = useReducer(polygonSliceReducer, INITIAL_POLYGON_SLICE_STATE);
  const stateRef = useRef<PolygonSliceState>(sliceState);
  stateRef.current = sliceState;
  const live = useRef(options);
  const mountedRef = useRef(true);

  const dispatch = useCallback((action: PolygonSliceAction) => {
    const next = polygonSliceReducer(stateRef.current, action);
    if (next === stateRef.current) return next;
    stateRef.current = next;
    if (mountedRef.current) dispatchRaw(action);
    return next;
  }, []);

  const cancel = useCallback(() => {
    if (stateRef.current.kind !== "committing") {
      dispatch({ type: "RESET" });
    }
  }, [dispatch]);

  useLayoutEffect(() => {
    live.current = options;
    const draft = stateRef.current;
    if (draft.kind === "idle") return;
    if (draft.owner !== options.owner) {
      dispatch({ type: "RESET" });
      return;
    }
    if (!options.enabled) {
      if (draft.kind !== "committing") {
        dispatch({ type: "RESET" });
      }
      return;
    }
    if (draft.kind !== "drawing" && draft.kind !== "preview") return;
    const source = options.annotations.find((item) => item.id === draft.source.id);
    if (
      !source ||
      polygonSliceUnavailableReason(source, options.annotations) ||
      source.version !== draft.source.version ||
      source.is_hidden ||
      JSON.stringify(source.geometry) !== JSON.stringify(draft.source.geometry)
    ) {
      dispatch({
        type: "INVALIDATE",
        error: "来源已修改、隐藏或删除，请取消后重新开始切割。",
      });
    }
  });

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stateRef.current = INITIAL_POLYGON_SLICE_STATE;
    };
  }, []);

  const begin = useCallback(
    (annotation: Annotation) => {
      if (!live.current.enabled || !live.current.commit || stateRef.current.kind === "committing") {
        return;
      }
      const error = polygonSliceUnavailableReason(annotation, live.current.annotations);
      if (error || annotation.geometry?.type !== "polygon") return;
      dispatch({
        type: "BEGIN",
        owner: live.current.owner,
        source: { ...annotation, geometry: structuredClone(annotation.geometry) },
      });
    },
    [dispatch],
  );

  const addPoint = useCallback(
    (point: Pt) => {
      const draft = stateRef.current;
      if (draft.kind !== "drawing") return;
      if (point.some((value) => !Number.isFinite(value) || value < 0 || value > 1)) return;
      if (draft.points.length >= POLYGON_SLICE_POINT_LIMIT) {
        dispatch({
          type: "SET_DRAWING_ERROR",
          error: "切线最多 256 个点；请预览或撤回一个点。",
        });
        return;
      }
      dispatch({ type: "ADD_POINT", point });
    },
    [dispatch],
  );

  const preview = useCallback(() => {
    const draft = stateRef.current;
    if (draft.kind !== "drawing" && draft.kind !== "preview") return;
    try {
      dispatch({
        type: "PREVIEW_SUCCEEDED",
        preview: slicePolygon(draft.source.geometry, draft.points),
      });
    } catch (error) {
      dispatch({
        type: "SET_DRAWING_ERROR",
        error: error instanceof Error ? error.message : "无法切割当前对象",
      });
    }
  }, [dispatch]);

  const back = useCallback(() => {
    const draft = stateRef.current;
    if (draft.kind !== "drawing" && draft.kind !== "preview") return;
    dispatch({ type: "BACK" });
  }, [dispatch]);

  const confirm = useCallback(async () => {
    const draft = stateRef.current;
    const commit = live.current.commit;
    if (
      (draft.kind !== "preview" && draft.kind !== "commit_error") ||
      !commit ||
      !live.current.enabled
    ) {
      return;
    }
    const request: PolygonSliceCommitRequest =
      draft.kind === "commit_error"
        ? draft.request
        : {
            annotation_id: draft.source.id,
            expected_version: draft.source.version!,
            idempotency_key: randomId().replace(/-/g, ""),
            cut_path: structuredClone(draft.points),
          };
    const owner = draft.owner;
    const idempotencyKey = request.idempotency_key;
    dispatch({ type: "COMMIT_STARTED", request });
    try {
      await commit(request);
      dispatch({ type: "COMMIT_SUCCEEDED", owner, idempotencyKey });
    } catch (error) {
      dispatch({
        type: "COMMIT_FAILED",
        owner,
        idempotencyKey,
        error: error instanceof Error ? error.message : "提交失败，预览已保留",
      });
    }
  }, [dispatch]);

  const keyDown = useCallback(
    (event: KeyboardEvent) => {
      const draft = stateRef.current;
      if (draft.kind === "idle" || event.isComposing || event.repeat) return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable || target.closest("input,textarea,select"))
      ) {
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      } else if (event.key === "Backspace") {
        event.preventDefault();
        event.stopPropagation();
        back();
      } else if (
        event.key === "Enter" &&
        !(target instanceof HTMLElement && target.closest("button"))
      ) {
        event.preventDefault();
        event.stopPropagation();
        if (draft.kind === "preview" || draft.kind === "commit_error") void confirm();
        else preview();
      }
    },
    [back, cancel, confirm, preview],
  );

  const session = useMemo(() => polygonSliceSessionOf(sliceState), [sliceState]);

  return { state: sliceState, session, begin, addPoint, preview, back, confirm, cancel, keyDown };
}
