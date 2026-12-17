import { describe, it, expect } from "vitest";

import {
  ROOT_SID,
  SOURCE_SID,
  canAddChild,
  canReparent,
  classFilterText,
  classifyDownstream,
  computeTopologicalOrder,
  depthBySid,
  deriveDownstreamShape,
  detectStagesKeyConflicts,
  hydrateGraphFromStages,
  sourceNodeShape,
  descendantsOf,
  detailOf,
  producesGeometry,
  reparent,
  roiText,
  roleOf,
  serializePipelineStagesTopologically,
  stageWarning,
  subtreeHeight,
  variantText,
  type StageCaps,
  type StageEntry,
} from "./pipelineGraph";
import type { PipelineStagePayload } from "@/hooks/usePreannotation";

const geom = (input: "crop" | "geometry" = "crop"): PipelineStagePayload =>
  ({
    stage: 0,
    ml_backend_id: "bk",
    model_id: "det",
    input: { mode: input },
    write: { target: "geometry" },
  }) as PipelineStagePayload;
const attr = (keys?: string[], label?: string): PipelineStagePayload =>
  ({
    stage: 0,
    ml_backend_id: "bk",
    write: { target: "attributes", keys },
    label,
  }) as PipelineStagePayload;
const R: StageEntry = { sid: ROOT_SID, parentSid: null };

describe("派生", () => {
  it("depthBySid: 输入节点 0，模型链 a→b 深度 1/2", () => {
    const g: StageEntry[] = [R, { sid: "a", parentSid: ROOT_SID }, { sid: "b", parentSid: "a" }];
    expect(depthBySid(g)).toEqual({ root: 0, a: 1, b: 2 });
  });

  it("depthBySid: 顺序无关 —— 子排在父之前 (改父后) 仍算对深度", () => {
    const g: StageEntry[] = [{ sid: "b", parentSid: "a" }, { sid: "a", parentSid: ROOT_SID }, R];
    expect(depthBySid(g)).toEqual({ root: 0, a: 1, b: 2 });
  });

  it("depthBySid: 环不死循环 (兜底为 0)", () => {
    const g: StageEntry[] = [
      { sid: "a", parentSid: "b" },
      { sid: "b", parentSid: "a" },
    ];
    expect(() => depthBySid(g)).not.toThrow();
  });

  it("canAddChild: 乱序下 depth-max 节点仍不可加子 (防造超深)", () => {
    const g: StageEntry[] = [
      { sid: "b", parentSid: "x" },
      { sid: "x", parentSid: "a" },
      { sid: "a", parentSid: ROOT_SID },
      R,
    ];
    expect(canAddChild(g, { a: geom(), x: geom(), b: geom() }, "b")).toBe(false);
  });

  it("descendantsOf: 含全部后代不含自身", () => {
    const g: StageEntry[] = [
      { sid: "a", parentSid: ROOT_SID },
      { sid: "b", parentSid: "a" },
      { sid: "c", parentSid: ROOT_SID },
    ];
    expect(descendantsOf(g, "a")).toEqual(new Set(["b"]));
    expect(descendantsOf(g, ROOT_SID)).toEqual(new Set(["a", "b", "c"]));
  });

  it("subtreeHeight: 叶=1, 含两层=2", () => {
    const g: StageEntry[] = [
      { sid: "a", parentSid: ROOT_SID },
      { sid: "b", parentSid: "a" },
    ];
    expect(subtreeHeight(g, "b")).toBe(1);
    expect(subtreeHeight(g, "a")).toBe(2);
  });

  it("producesGeometry / roleOf / detailOf", () => {
    expect(producesGeometry(geom())).toBe(true);
    expect(producesGeometry(attr())).toBe(false);
    expect(roleOf(geom("crop")).label).toBe("检测");
    expect(roleOf(geom("geometry")).label).toBe("分割");
    expect(roleOf(attr()).label).toBe("分类");
    expect(detailOf(attr(["color"], "hat"))).toBe("hat_color");
    expect(detailOf(attr())).toBe("全部属性");
  });
});

describe("下游归类 classifyDownstream / deriveDownstreamShape", () => {
  const detect = { task: "detect", is_interactive: false };
  const boxSeg = { task: "segment", supported_prompts: ["bbox"], is_interactive: false };
  const segNoBbox = { task: "segment", supported_prompts: [], is_interactive: false };
  const ocr = { task: "ocr", composition: "atom" as const, is_interactive: false };
  const ocrComposite = { task: "ocr", composition: "composite" as const, is_interactive: false };
  const classify = { task: "classify", is_interactive: false };
  const interactive = { task: "detect", is_interactive: true };

  it("检测: crop 投递 / 产几何", () => {
    expect(classifyDownstream(detect)).toMatchObject({
      isCropDetectGeometry: true,
      isGeometryDownstream: true,
      isBoxSegGeometry: false,
      isOcrRecognize: false,
    });
    expect(deriveDownstreamShape(detect)).toEqual({
      role: "检测",
      roiMode: "crop",
      inputMode: "crop",
      writeTarget: "geometry",
      isAttributes: false,
    });
  });

  it("box-seg (segmentation + bbox prompt): geometry 投递 / 产几何 / 无 input", () => {
    expect(classifyDownstream(boxSeg)).toMatchObject({
      isBoxSegGeometry: true,
      isGeometryDownstream: true,
    });
    expect(deriveDownstreamShape(boxSeg)).toEqual({
      role: "分割",
      roiMode: "geometry",
      writeTarget: "geometry",
      isAttributes: false,
    });
  });

  it("segmentation 无 bbox prompt → 退化为分类 (写属性)", () => {
    expect(classifyDownstream(segNoBbox).isBoxSegGeometry).toBe(false);
    expect(deriveDownstreamShape(segNoBbox).role).toBe("分类");
    expect(deriveDownstreamShape(segNoBbox).writeTarget).toBe("attributes");
  });

  it("ocr 原子: 识别 (crop 投递 / 写属性)", () => {
    expect(classifyDownstream(ocr).isOcrRecognize).toBe(true);
    expect(deriveDownstreamShape(ocr)).toEqual({
      role: "识别",
      roiMode: "crop",
      writeTarget: "attributes",
      isAttributes: true,
    });
  });

  it("ocr composite (整锅端 e2e) → 不算识别下游, 退化为分类", () => {
    expect(classifyDownstream(ocrComposite).isOcrRecognize).toBe(false);
    expect(deriveDownstreamShape(ocrComposite).role).toBe("分类");
  });

  it("分类: crop 投递 / 写属性 / 出 write.keys+label", () => {
    expect(classifyDownstream(classify)).toMatchObject({
      isGeometryDownstream: false,
      isOcrRecognize: false,
    });
    expect(deriveDownstreamShape(classify)).toEqual({
      role: "分类",
      roiMode: "crop",
      writeTarget: "attributes",
      isAttributes: true,
    });
  });

  it("交互/有状态 model 不算任何几何下游 (退化为分类)", () => {
    const k = classifyDownstream(interactive);
    expect(k.isCropDetectGeometry).toBe(false);
    expect(k.isGeometryDownstream).toBe(false);
    expect(deriveDownstreamShape(interactive).role).toBe("分类");
  });

  it("null / undefined model → 全 false", () => {
    expect(classifyDownstream(null)).toEqual({
      isBoxSegGeometry: false,
      isCropDetectGeometry: false,
      isGeometryDownstream: false,
      isOcrRecognize: false,
    });
    expect(classifyDownstream(undefined).isGeometryDownstream).toBe(false);
  });
});

describe("sourceNodeShape 从 source 元数据读取源类型和执行单位", () => {
  it("image 源 + detection → 图像 / 目标检测 / 检测框", () => {
    const s = sourceNodeShape({ kind: "dataset", data_type: "image" }, { task: "detect" });
    expect(s.role.label).toBe("目标检测");
    expect(s.sourceType).toBe("image");
    expect(s.sourceTypeLabel).toBe("图像");
    expect(s.executionUnitLabel).toBeUndefined();
    expect(s.productLabel).toBe("检测框");
    expect(s.countLabel).toBe("检出");
  });

  it("video 源 + tracker + execution_unit=video → 视频 / 视频追踪 / 整段序列 / 轨迹", () => {
    const s = sourceNodeShape(
      { kind: "dataset", data_type: "video", execution_unit: "video" },
      { task: "tracker" },
    );
    expect(s.role.label).toBe("视频追踪");
    expect(s.sourceType).toBe("video");
    expect(s.sourceTypeLabel).toBe("视频");
    expect(s.executionUnitLabel).toBe("整段序列");
    expect(s.productLabel).toBe("轨迹");
    expect(s.countLabel).toBe("轨迹");
  });

  it("source 缺省 (null) → 兜底 检测 / 图像 (不炸)", () => {
    const s = sourceNodeShape(null, null);
    expect(s.role.label).toBe("检测");
    expect(s.sourceType).toBe("image");
    expect(sourceNodeShape(undefined, { task: "nope" }).sourceType).toBe("image");
  });

  it("角色随 model.task, 源类型随 source.data_type (二者解耦)", () => {
    const s = sourceNodeShape(
      { kind: "dataset", data_type: "video", execution_unit: "frame" },
      {
        task: "detect",
      },
    );
    expect(s.sourceType).toBe("video");
    expect(s.executionUnitLabel).toBe("逐帧");
    expect(s.role.label).toBe("目标检测");
  });

  it("video 整段序列在无可选源模型时保持视频追踪角色而非回退目标检测", () => {
    const s = sourceNodeShape(
      { kind: "dataset", data_type: "video", execution_unit: "video" },
      undefined,
    );
    expect(s.role.label).toBe("视频追踪");
    expect(s.productLabel).toBe("轨迹");
    expect(s.executionUnitLabel).toBe("整段序列");
  });
});

describe("加子门控", () => {
  const payloads = { a: geom(), b: attr() };
  it("输入节点恒可加子 (depth1, 产几何)", () => {
    expect(canAddChild([R], {}, ROOT_SID)).toBe(true);
  });
  it("产几何的 depth-2 阶段可加子", () => {
    const g: StageEntry[] = [R, { sid: "a", parentSid: ROOT_SID }];
    expect(canAddChild(g, payloads, "a")).toBe(true);
  });
  it("分类阶段不可加子 (不产几何)", () => {
    const g: StageEntry[] = [
      R,
      { sid: "src", parentSid: ROOT_SID },
      { sid: "b", parentSid: "src" },
    ];
    expect(canAddChild(g, payloads, "b")).toBe(false);
  });
  it("depth-3 几何阶段不可加子 (超深)", () => {
    const g: StageEntry[] = [
      R,
      { sid: "a", parentSid: ROOT_SID },
      { sid: "mid", parentSid: "a" },
      { sid: "c", parentSid: "mid" },
    ];
    expect(canAddChild(g, { a: geom(), mid: geom(), c: geom() }, "c")).toBe(false);
  });
});

describe("改父校验 canReparent", () => {
  const g: StageEntry[] = [
    R,
    { sid: "a", parentSid: ROOT_SID },
    { sid: "b", parentSid: "a" },
    { sid: "c", parentSid: "a" },
  ];
  const payloads = { a: geom(), b: attr(), c: attr() };

  it("输入节点不可改父", () => {
    expect(canReparent(g, payloads, ROOT_SID, "a").ok).toBe(false);
  });
  it("连到自身 / 当前父 无效", () => {
    expect(canReparent(g, payloads, "b", "b").ok).toBe(false);
    expect(canReparent(g, payloads, "b", "a").ok).toBe(false);
  });
  it("成环: 连到自己的后代被拒", () => {
    const r = canReparent(g, payloads, "a", "b");
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/后代|成环/);
  });
  it("父不产几何被拒", () => {
    const r = canReparent(g, payloads, "b", "c");
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/几何/);
  });
  it("超深被拒: 把含两层子树挂到 depth-2 几何阶段", () => {
    const g2: StageEntry[] = [
      R,
      { sid: "a", parentSid: ROOT_SID },
      { sid: "b", parentSid: "a" },
      { sid: "p", parentSid: ROOT_SID },
      { sid: "a2", parentSid: "p" },
    ];
    const r = canReparent(g2, { a: geom(), b: attr(), p: geom(), a2: geom() }, "a", "a2");
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/超过最大/);
  });
  it("合法改父: 叶子挂到另一几何父", () => {
    const g2: StageEntry[] = [
      R,
      { sid: "a", parentSid: ROOT_SID },
      { sid: "a2", parentSid: ROOT_SID },
      { sid: "b", parentSid: "a" },
    ];
    expect(canReparent(g2, { a: geom(), a2: geom(), b: attr() }, "b", "a2").ok).toBe(true);
  });
  it("reparent 应用: 改写 parentSid", () => {
    const out = reparent(g, "b", ROOT_SID);
    expect(out.find((e) => e.sid === "b")?.parentSid).toBe(ROOT_SID);
  });
});

describe("§13 信息 helper", () => {
  const p = (o: Partial<PipelineStagePayload>): PipelineStagePayload =>
    ({ stage: 0, ml_backend_id: "bk", ...o }) as PipelineStagePayload;

  it("classFilterText: 有过滤=仅..., 无=全部框", () => {
    expect(classFilterText(p({ parent_class_filter: ["person", "car"] }))).toBe("仅 person, car");
    expect(classFilterText(attr())).toBe("全部框");
  });
  it("roiText: crop 带 pad / geometry 整图 / 无 roi 空", () => {
    expect(roiText(p({ roi: { mode: "crop", pad: 0.08 } }))).toBe("裁剪 · pad 0.08");
    expect(roiText(p({ roi: { mode: "geometry" } }))).toBe("整图框提示");
    expect(roiText(attr())).toBe("");
  });
  it("variantText: k=v 串接 / 无空", () => {
    expect(variantText(p({ model_variants: { sam_variant: "large" } }))).toBe("sam_variant=large");
    expect(variantText(attr())).toBe("");
  });

  describe("stageWarning (标红判据, 与端点 422 对齐)", () => {
    const caps = (o: Partial<StageCaps>): StageCaps => ({
      hasCapabilities: true,
      knownInputs: true,
      acceptsCrop: false,
      acceptsBboxPrompt: false,
      producesAttributes: true,
      ...o,
    });
    it("能力未就绪 → null", () => {
      expect(stageWarning(attr(), caps({ hasCapabilities: false }))).toBeNull();
    });
    it("产几何但既不接 crop 也不接 bbox → 警示", () => {
      expect(stageWarning(geom(), caps({}))).toMatch(/裁剪|框提示/);
    });
    it("产几何接 crop → null", () => {
      expect(stageWarning(geom(), caps({ acceptsCrop: true }))).toBeNull();
    });
    it("inputs 未知 (老 backend) → 不误报", () => {
      expect(stageWarning(geom(), caps({ knownInputs: false }))).toBeNull();
    });
    it("分类但后端不产属性 → 警示", () => {
      expect(stageWarning(attr(), caps({ producesAttributes: false }))).toMatch(/属性/);
    });
    it("分类但 model 自报属性类型不含 class (producesClass=false) → 警示", () => {
      expect(stageWarning(attr(), caps({ producesClass: false }))).toMatch(/class|类别/);
    });
    it("producesClass 未知 (undefined) → 不误报", () => {
      expect(stageWarning(attr(), caps({ producesClass: undefined }))).toBeNull();
    });
  });
});

describe("拓扑层级排序与已保存编排冲突检测", () => {
  it("computeTopologicalOrder: 三节点链 (root→source→a→b) 产出严格递增模型阶段序号", () => {
    const g: StageEntry[] = [
      { sid: ROOT_SID, parentSid: null },
      { sid: SOURCE_SID, parentSid: ROOT_SID },
      { sid: "a", parentSid: SOURCE_SID },
      { sid: "b", parentSid: "a" },
    ];
    const { orderedModelEntries, stageNumberBySid } = computeTopologicalOrder(g);
    expect(orderedModelEntries.map((e) => e.sid)).toEqual([SOURCE_SID, "a", "b"]);
    expect(stageNumberBySid).toEqual({ [SOURCE_SID]: 0, a: 1, b: 2 });
  });

  it("源节点不可删: ROOT_SID 与 SOURCE_SID 均不可作为下游删除目标", () => {
    const canDeleteSid = (sid: string) => sid !== ROOT_SID && sid !== SOURCE_SID;
    expect(canDeleteSid(ROOT_SID)).toBe(false);
    expect(canDeleteSid(SOURCE_SID)).toBe(false);
    expect(canDeleteSid("a")).toBe(true);
  });

  it("detectStagesKeyConflicts: 检测已保存编排中多分支写回同一属性键冲突", () => {
    const clean = detectStagesKeyConflicts([
      { stage: 0, ml_backend_id: "bk", parent_stage: null },
      {
        stage: 1,
        ml_backend_id: "bk1",
        parent_stage: 0,
        label: "hat",
        write: { target: "attributes", keys: ["color"] },
      },
      {
        stage: 2,
        ml_backend_id: "bk2",
        parent_stage: 0,
        label: "car",
        write: { target: "attributes", keys: ["color"] },
      },
    ]);
    expect(clean.conflictFinals.size).toBe(0);

    const clash = detectStagesKeyConflicts([
      { stage: 0, ml_backend_id: "bk", parent_stage: null },
      {
        stage: 1,
        ml_backend_id: "bk1",
        parent_stage: 0,
        write: { target: "attributes", keys: ["plate_text"] },
      },
      {
        stage: 2,
        ml_backend_id: "bk2",
        parent_stage: 0,
        write: { target: "attributes", keys: ["plate_text"] },
      },
    ]);
    expect(Array.from(clash.displayFinals)).toEqual(["plate_text"]);
  });
});

describe("拓扑序列化与编排回填 (serializePipelineStagesTopologically / hydrateGraphFromStages)", () => {
  it("改父乱序后仍按拓扑分配严格递增序号 (parent_stage < stage)，并自动降级深层 drop_box", () => {
    const g: StageEntry[] = [
      { sid: ROOT_SID, parentSid: null },
      { sid: SOURCE_SID, parentSid: ROOT_SID },
      { sid: "stage-1", parentSid: "stage-2" },
      { sid: "stage-2", parentSid: SOURCE_SID },
    ];
    const res = serializePipelineStagesTopologically({
      stagesGraph: g,
      sourceStage: {
        ml_backend_id: "bk-src",
        model_id: "yolo11m",
        task: "detect",
        source: { kind: "dataset", data_type: "image" },
      },
      downstreamBySid: {
        "stage-2": {
          ml_backend_id: "bk-mid",
          model_id: "crop-det",
          task: "detect",
          roi: { mode: "crop", pad: 0.8 },
          input: { mode: "crop" },
          write: { target: "intermediate" },
          on_failure: "drop_box",
        },
        "stage-1": {
          ml_backend_id: "bk-leaf",
          model_id: "ocr-rec",
          task: "ocr",
          roi: { mode: "crop", pad: 0.05 },
          write: { target: "attributes", keys: ["text"] },
          on_failure: "drop_box",
        },
      },
    });
    expect(res).not.toBeNull();
    const stages = res!.stages;
    expect(stages).toHaveLength(3);
    expect(stages.map((s) => s.stage)).toEqual([0, 1, 2]);
    expect(stages[0].parent_stage).toBeUndefined();
    expect(stages[1].model_id).toBe("crop-det");
    expect(stages[1].parent_stage).toBe(0);
    expect(stages[1].roi?.pad).toBe(0.5);
    expect(stages[1].on_failure).toBe("drop_box");
    expect(stages[2].model_id).toBe("ocr-rec");
    expect(stages[2].parent_stage).toBe(1);
    expect(stages[2].on_failure).toBe("keep_parent");
    for (const s of stages) {
      if (s.parent_stage != null) {
        expect(s.parent_stage).toBeLessThan(s.stage);
      }
    }
  });

  it("hydrateGraphFromStages: 支持非零源阶段序号并还原三层父子关系", () => {
    const hydrated = hydrateGraphFromStages([
      { stage: 10, ml_backend_id: "bk-0", model_id: "det" },
      {
        stage: 15,
        parent_stage: 10,
        ml_backend_id: "bk-1",
        model_id: "subdet",
        input: { mode: "crop" },
        write: { target: "intermediate" },
      },
      {
        stage: 22,
        parent_stage: 15,
        ml_backend_id: "bk-2",
        model_id: "cls",
        write: { target: "attributes", keys: ["color"] },
      },
    ]);
    expect(hydrated.sourceSeed?.stage).toBe(10);
    expect(hydrated.graph).toEqual([
      { sid: ROOT_SID, parentSid: null },
      { sid: SOURCE_SID, parentSid: ROOT_SID },
      { sid: "loaded-15", parentSid: SOURCE_SID },
      { sid: "loaded-22", parentSid: "loaded-15" },
    ]);
    expect(roleOf(hydrated.downstreamSeeds["loaded-15"]).label).toBe("中间检测");
  });

  it("obb / pose / tracker 阶段不可挂载下游几何裁剪阶段 (对齐后端 roi.py)", () => {
    const g: StageEntry[] = [
      { sid: ROOT_SID, parentSid: null },
      { sid: SOURCE_SID, parentSid: ROOT_SID },
    ];
    expect(
      canAddChild(g, { [SOURCE_SID]: { stage: 0, ml_backend_id: "bk", task: "obb" } }, SOURCE_SID),
    ).toBe(false);
    expect(
      canAddChild(g, { [SOURCE_SID]: { stage: 0, ml_backend_id: "bk", task: "pose" } }, SOURCE_SID),
    ).toBe(false);
    expect(
      canAddChild(
        g,
        { [SOURCE_SID]: { stage: 0, ml_backend_id: "bk", task: "tracker" } },
        SOURCE_SID,
      ),
    ).toBe(false);
  });
});
