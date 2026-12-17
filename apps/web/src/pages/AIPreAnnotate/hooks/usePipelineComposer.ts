import { useCallback, useMemo, useRef, useState } from "react";

import type { PipelineStagePayload } from "@/hooks/usePreannotation";
import {
  MAX_DEPTH,
  ROOT_SID,
  SOURCE_SID,
  canAddChild as pureCanAddChild,
  canReparent,
  depthBySid,
  descendantsOf,
  hydrateGraphFromStages,
  reparent,
  type HydratedPipelineGraph,
  type StageCaps,
  type StageEntry,
} from "../utils/pipelineGraph";

const initialGraph = (): StageEntry[] => [
  { sid: ROOT_SID, parentSid: null },
  { sid: SOURCE_SID, parentSid: ROOT_SID },
];

export interface UsePipelineComposerArgs {
  availableBackendCount: number;
  hasCompatibleDownstream?: boolean;
  onWarn?: (msg: string, sub?: string) => void;
  onCascadeDelete?: (killedCount: number) => void;
}

export interface UsePipelineComposerReturn {
  stagesGraph: StageEntry[];
  setStagesGraph: React.Dispatch<React.SetStateAction<StageEntry[]>>;
  selectedSid: string;
  setSelectedSid: React.Dispatch<React.SetStateAction<string>>;

  onStageChange: (sid: string, payload: PipelineStagePayload | null) => void;
  onStageCaps: (sid: string, caps: StageCaps | null) => void;
  stageCapsRef: React.MutableRefObject<Record<string, StageCaps | null>>;

  downstreamPayloads: (PipelineStagePayload | null)[];
  allDownstreamReady: boolean;
  payloadBySid: Record<string, PipelineStagePayload | null>;

  addStage: (parentSid: string) => void;
  removeStage: (sid: string) => void;
  onReparent: (childSid: string, newParentSid: string) => void;
  canReparentConn: (childSid: string, newParentSid: string) => boolean;
  canAddChildAt: (parentSid: string) => boolean;

  conflictInfo: {
    conflictFinals: Set<string>;
    perCard: Record<string, Set<string>>;
    displayFinals: Set<string>;
  };
  hasKeyConflict: boolean;

  hydrate: (stages: readonly PipelineStagePayload[] | null | undefined) => HydratedPipelineGraph;
  hydrateDraft: (
    graph: readonly StageEntry[],
    seeds: Record<string, PipelineStagePayload | null>,
    selectedSid?: string,
  ) => void;
  reset: () => void;
}

export function usePipelineComposer(args: UsePipelineComposerArgs): UsePipelineComposerReturn {
  const { availableBackendCount, onWarn, onCascadeDelete } = args;

  const [stagesGraph, setStagesGraph] = useState<StageEntry[]>(initialGraph);
  const [selectedSid, setSelectedSid] = useState<string>(SOURCE_SID);
  const stagePayloadsRef = useRef<Record<string, PipelineStagePayload | null>>({});
  const stageCapsRef = useRef<Record<string, StageCaps | null>>({});
  const [stageTick, setStageTick] = useState(0);
  const seqRef = useRef(0);

  const onStageChange = useCallback((sid: string, payload: PipelineStagePayload | null) => {
    stagePayloadsRef.current[sid] = payload;
    setStageTick((n) => n + 1);
  }, []);
  const onStageCaps = useCallback((sid: string, caps: StageCaps | null) => {
    stageCapsRef.current[sid] = caps;
    setStageTick((n) => n + 1);
  }, []);

  const canAddBackend = args.hasCompatibleDownstream ?? availableBackendCount >= 2;

  const addStage = useCallback(
    (parentSid: string) => {
      if ((depthBySid(stagesGraph)[parentSid] ?? 1) >= MAX_DEPTH) {
        onWarn?.("无法加子阶段", `流水线最深 ${MAX_DEPTH} 层`);
        return;
      }
      const sid = `stage-${(seqRef.current += 1)}`;
      setStagesGraph((g) => [...g, { sid, parentSid }]);
      setSelectedSid(sid);
    },
    [stagesGraph, onWarn],
  );

  const removeStage = useCallback(
    (sid: string) => {
      const target = stagesGraph.find((e) => e.sid === sid);
      if (!target || target.parentSid == null || sid === SOURCE_SID) return;
      const kids = descendantsOf(stagesGraph, sid);
      const dead = new Set<string>([sid, ...kids]);
      if (kids.size > 0) onCascadeDelete?.(kids.size);
      for (const deadSid of dead) {
        delete stagePayloadsRef.current[deadSid];
        delete stageCapsRef.current[deadSid];
      }
      setStagesGraph((g) => {
        const allDead = new Set<string>(dead);
        for (let changed = true; changed; ) {
          changed = false;
          for (const e of g) {
            if (e.parentSid != null && allDead.has(e.parentSid) && !allDead.has(e.sid)) {
              allDead.add(e.sid);
              changed = true;
            }
          }
        }
        return g.filter((e) => !allDead.has(e.sid));
      });
      setSelectedSid((cur) => (dead.has(cur) ? SOURCE_SID : cur));
      setStageTick((n) => n + 1);
    },
    [stagesGraph, onCascadeDelete],
  );

  const downstreamPayloads = useMemo(
    () => stagesGraph.map((e) => stagePayloadsRef.current[e.sid] ?? null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [stagesGraph, stageTick],
  );
  const allDownstreamReady = stagesGraph.every(
    (e, i) => e.parentSid == null || e.parentSid === ROOT_SID || downstreamPayloads[i] != null,
  );

  const payloadBySid = useMemo(() => {
    const m: Record<string, PipelineStagePayload | null> = {};
    stagesGraph.forEach((e, i) => {
      m[e.sid] = downstreamPayloads[i] ?? null;
    });
    return m;
  }, [stagesGraph, downstreamPayloads]);

  const canReparentConn = useCallback(
    (childSid: string, newParentSid: string) =>
      canReparent(stagesGraph, payloadBySid, childSid, newParentSid).ok,
    [stagesGraph, payloadBySid],
  );
  const onReparent = useCallback(
    (childSid: string, newParentSid: string) => {
      const chk = canReparent(stagesGraph, payloadBySid, childSid, newParentSid);
      if (!chk.ok) {
        if (chk.reason) onWarn?.("无法改父", chk.reason);
        return;
      }
      setStagesGraph((g) => reparent(g, childSid, newParentSid));
      setSelectedSid(childSid);
    },
    [stagesGraph, payloadBySid, onWarn],
  );

  const canAddChildAt = useCallback(
    (parentSid: string) => canAddBackend && pureCanAddChild(stagesGraph, payloadBySid, parentSid),
    [canAddBackend, stagesGraph, payloadBySid],
  );

  const conflictInfo = useMemo(() => {
    const counts = new Map<string, number>();
    downstreamPayloads.forEach((p) => {
      if (p?.write?.target !== "attributes") return;
      const prefix = p.label ? `${p.label}_` : "";
      for (const k of p.write.keys ?? []) counts.set(prefix + k, (counts.get(prefix + k) ?? 0) + 1);
    });
    const conflictFinals = new Set(
      Array.from(counts)
        .filter(([, n]) => n >= 2)
        .map(([k]) => k),
    );
    const perCard: Record<string, Set<string>> = {};
    const displayFinals = new Set<string>();
    stagesGraph.forEach((e, i) => {
      const p = downstreamPayloads[i];
      if (p?.write?.target !== "attributes") return;
      const prefix = p.label ? `${p.label}_` : "";
      const set = new Set<string>();
      for (const k of p.write.keys ?? []) {
        if (conflictFinals.has(prefix + k)) {
          set.add(k);
          displayFinals.add(prefix + k);
        }
      }
      if (set.size) perCard[e.sid] = set;
    });
    return { conflictFinals, perCard, displayFinals };
  }, [stagesGraph, downstreamPayloads]);
  const hasKeyConflict = conflictInfo.conflictFinals.size > 0;

  const reset = useCallback(() => {
    setStagesGraph(initialGraph());
    setSelectedSid(SOURCE_SID);
    stagePayloadsRef.current = {};
    stageCapsRef.current = {};
    seqRef.current = 0;
    setStageTick((n) => n + 1);
  }, []);

  const hydrate = useCallback(
    (stages: readonly PipelineStagePayload[] | null | undefined): HydratedPipelineGraph => {
      const hydrated = hydrateGraphFromStages(stages);
      stageCapsRef.current = {};
      stagePayloadsRef.current = { ...hydrated.downstreamSeeds };
      if (hydrated.sourceSeed) {
        stagePayloadsRef.current[SOURCE_SID] = hydrated.sourceSeed;
      }
      seqRef.current = Math.max(seqRef.current, hydrated.graph.length + 1);
      setStagesGraph(hydrated.graph);
      setSelectedSid(SOURCE_SID);
      setStageTick((n) => n + 1);
      return hydrated;
    },
    [],
  );

  const hydrateDraft = useCallback(
    (
      graph: readonly StageEntry[],
      seeds: Record<string, PipelineStagePayload | null>,
      nextSelectedSid?: string,
    ) => {
      const copy = graph.map((e) => ({ sid: e.sid, parentSid: e.parentSid }));
      stageCapsRef.current = {};
      stagePayloadsRef.current = { ...seeds };
      let maxSeq = copy.length + 1;
      for (const e of copy) {
        const m = /^stage-(\d+)$/.exec(e.sid);
        if (m) maxSeq = Math.max(maxSeq, Number(m[1]) + 1);
      }
      seqRef.current = Math.max(seqRef.current, maxSeq);
      setStagesGraph(copy);
      setSelectedSid(
        nextSelectedSid && copy.some((e) => e.sid === nextSelectedSid)
          ? nextSelectedSid
          : SOURCE_SID,
      );
      setStageTick((n) => n + 1);
    },
    [],
  );

  return {
    stagesGraph,
    setStagesGraph,
    selectedSid,
    setSelectedSid,
    onStageChange,
    onStageCaps,
    stageCapsRef,
    downstreamPayloads,
    allDownstreamReady,
    payloadBySid,
    addStage,
    removeStage,
    onReparent,
    canReparentConn,
    canAddChildAt,
    conflictInfo,
    hasKeyConflict,
    hydrate,
    hydrateDraft,
    reset,
  };
}
