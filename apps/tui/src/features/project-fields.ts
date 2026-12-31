import type {
  AttributeField,
  ProjectOut,
  ProjectTemplateOut,
  ToolBinding,
  ToolClassEntry,
} from "@yoao/api-types";
import { check, collection, safe, type Content, type Link, type Row } from "./desk.ts";
import type { Fact } from "./model.ts";

type Spec = ProjectOut | ProjectTemplateOut;

export function fact(label: string, value: unknown, group?: string): Fact {
  return { label, value: safe(value), group };
}

export function labelOf(labels: Record<string, string>, key: string) {
  return Object.hasOwn(labels, key) ? labels[key] : safe(key);
}

export function section(
  id: string,
  name: string,
  summary: string,
  facts: Fact[],
  link?: Link,
): Row {
  return { id, values: { name, summary }, facts, link };
}

export function sections(items: Row[], summary: string) {
  return collection(
    [
      ["name", "栏目"],
      ["summary", "摘要"],
    ],
    items,
    { summary },
  );
}

export function guide(spec: Spec, showAssets: boolean): Row {
  const text = spec.annotation_guide;
  check(text == null || typeof text === "string");
  const facts: Fact[] = [];
  if (text?.trim()) {
    const body = text
      .replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
      .replace(/<\/?[a-z][^<>]*>/gi, "")
      .replace(/(!?)\[([^\]\n]*)\]\([^\n)]*\)/g, (_, image, caption) =>
        image ? `【图片：${caption}】` : caption,
      );
    for (const line of body.split(/\r?\n/)) {
      if (line.trim()) facts.push(fact("指引", line.trim()));
    }
  }
  if (!facts.length) facts.push(fact("标注指引", text?.trim() ? "无可显示的文本" : "尚未发布"));
  if (showAssets && "guide_assets" in spec) {
    for (const asset of spec.guide_assets ?? []) {
      check(asset && typeof asset.original_name === "string");
      const name = safe(asset.original_name);
      facts.push(
        fact("类型", asset.content_type, name),
        fact("字节", asset.size, name),
        fact("上传时间", asset.uploaded_at, name),
      );
    }
  }
  return section("guide", "标注指引", text?.trim() ? "已填写 · 查看全文" : "尚未填写", facts);
}

export function rendering(spec: Spec): Row {
  const c = spec.rendering_config ?? {};
  const follow = "跟随用户偏好";
  const size = c.box3dDefaultSize;
  check(size == null || (Array.isArray(size) && size.length === 3 && size.every(Number.isFinite)));
  return section("rendering", "工作台规范", "图像、交互与追踪偏好", [
    fact("图像平滑", c.smoothImage ?? follow),
    fact("CSS 图像滤镜", c.cssImageFilter === "" ? "无滤镜" : (c.cssImageFilter ?? follow)),
    fact("控制点半径（px）", c.controlPointsSize ?? follow),
    fact("网格吸附", c.snapToGrid ?? follow),
    fact("3D 新框长 × 宽 × 高（米）", size ? size.join(" × ") : "平台默认 4 × 1.8 × 1.6"),
    fact(
      "关键帧复制",
      c.propagateOverwrite == null
        ? "由标注员决定"
        : c.propagateOverwrite
          ? "强制覆盖目标关键帧"
          : "强制保留目标关键帧",
    ),
    fact("AI 追踪默认模型", c.trackerDefaultModel ?? "跟随项目后端与用户记忆"),
  ]);
}

export function videoSampling(p: ProjectOut): Row {
  const s = p.video_sampling;
  const mode = labelOf(
    { none: "保留全部源帧", fps: "按目标帧率", step: "按固定帧间隔" },
    s?.mode ?? "none",
  );
  const fields = [fact("采样方式", mode)];
  if (s?.mode === "fps") fields.push(fact("目标帧率（fps）", s.target_fps));
  if (s?.mode === "step") fields.push(fact("帧间隔", s.frame_step));
  fields.push(
    fact("分段协作", p.video_collaboration?.enabled ?? false),
    fact("相邻重叠帧数", p.video_collaboration?.overlap_frames ?? 0),
  );
  return section("sampling", "视频采样", mode, fields);
}

export function taskSettings(spec: Spec): Fact[] {
  const fields = [
    fact(
      "任务采样",
      labelOf(
        { sequence: "顺序", random: "随机", uncertainty: "不确定性优先" },
        spec.sampling ?? "sequence",
      ),
    ),
    fact("每个任务最多标注数", spec.maximum_annotations ?? 1),
    fact("优先显示重叠任务", spec.show_overlap_first ?? false),
    fact("AI 预标注", spec.ai_enabled ?? false),
    fact("框去重阈值（IoU）", spec.iou_dedup_threshold ?? 0.7, "AI"),
    fact("框阈值", spec.box_threshold ?? 0.35, "AI"),
    fact("文本阈值", spec.text_threshold ?? 0.25, "AI"),
  ];
  if ("status" in spec) {
    fields.push(
      fact("交互式 AI 工具", spec.ai_interactive_enabled ?? true, "AI"),
      fact("主模型服务 ID", spec.ml_backend_id, "AI"),
      fact("模型版本", spec.model_version, "AI"),
      fact("任务锁有效期（秒）", spec.task_lock_ttl_seconds ?? 300),
    );
    if (spec.scene_mode)
      fields.push(
        fact("优先接续同一场景", spec.prefer_same_scene_continuation ?? false),
        fact("接续时间窗（分钟）", spec.scene_continuation_window_min ?? 30),
      );
    for (const warning of spec.capability_warnings ?? [])
      fields.push(fact("能力提示", warning, "AI"));
  }
  return fields;
}

const units: Record<string, string> = {
  lidar_box_3d: "3D 立体框",
  point_mask_3d: "点云分割",
  bbox: "矩形框",
  polyline: "折线",
  rotated_bbox: "旋转框",
  keypoint: "关键点",
  region: "区域（多边形与掩码）",
};
const kinds = {
  text: "文本",
  number: "数字",
  boolean: "开关",
  select: "下拉单选",
  multiselect: "下拉多选",
  range: "区间滑杆",
};

function fieldValue(value: unknown): string {
  return Array.isArray(value) ? value.map(safe).join("、") || "空列表" : safe(value);
}

function attributeFacts(f: AttributeField): Fact[] {
  const scope = f.applies_to;
  check(typeof f.key === "string" && typeof f.label === "string" && Object.hasOwn(kinds, f.type));
  check(scope == null || scope === "*" || Array.isArray(scope));
  const fields = [
    fact("属性标识", f.key),
    fact("显示名称", f.label),
    fact("类型", kinds[f.type]),
    fact("必填", f.required ?? false),
    fact("适用类别", Array.isArray(scope) && scope.length ? fieldValue(scope) : "全部类别"),
  ];
  if (f.description) fields.push(fact("说明", f.description));
  if (f.default != null) fields.push(fact("默认值", fieldValue(f.default)));
  if (f.visible_if)
    fields.push(fact("显示条件", `${safe(f.visible_if.key)} = ${fieldValue(f.visible_if.equals)}`));
  if (f.min != null) fields.push(fact("最小值", f.min));
  if (f.max != null) fields.push(fact("最大值", f.max));
  if (f.regex) fields.push(fact("正则表达式", f.regex));
  if (f.hotkey) fields.push(fact("快捷键", f.hotkey));
  if (f.mutable != null) fields.push(fact("可变属性", f.mutable));
  if (f.type === "boolean") fields.push(fact("遮挡样式", f.style_occluded ?? false));
  for (const option of f.options ?? []) {
    check(option && typeof option.label === "string" && typeof option.value === "string");
    fields.push(fact(safe(option.label), option.value, "选项"));
  }
  return fields;
}

function bindingsFor(spec: Spec): Record<string, ToolBinding> {
  const bindings = spec.tool_bindings;
  check(
    bindings === undefined ||
      (bindings && typeof bindings === "object" && !Array.isArray(bindings)),
  );
  if (!bindings || !Object.keys(bindings).length) {
    const id =
      spec.type_key === "image-seg"
        ? "region"
        : spec.type_key === "lidar"
          ? "lidar_box_3d"
          : "bbox";
    return {
      [id]: {
        enabled: true,
        attribute_schema: spec.attribute_schema,
        classes: (spec.classes ?? []).map((name) => ({ ...spec.classes_config?.[name], name })),
      },
    };
  }
  const retired = bindings.ai_interactive;
  if (!retired) return bindings;
  const merged = { ...bindings };
  const targets = ["region", "bbox"].filter((key) => bindings[key]);
  for (const key of targets.length ? targets : ["bbox"]) {
    const b = bindings[key];
    const classes = b?.classes ?? [];
    const fields = b?.attribute_schema?.fields ?? [];
    const names = new Set(classes.map((c) => c.name));
    const keys = new Set(fields.map((f) => f.key));
    merged[key] = {
      ...b,
      classes: [...classes, ...(retired.classes ?? []).filter((c) => !names.has(c.name))],
      attribute_schema: {
        fields: [
          ...fields,
          ...(retired.attribute_schema?.fields ?? []).filter((f) => !keys.has(f.key)),
        ],
      },
    };
  }
  return merged;
}

function classFacts(c: ToolClassEntry, bindings: Record<string, ToolBinding>): Fact[] {
  check(typeof c.name === "string");
  const fields = [fact("类别名称", c.name)];
  let { alias, color, alias_to: ref } = c;
  if (ref)
    fields.push(fact("引用类别", `${labelOf(units, ref.tool_unit_id)} · ${safe(ref.class_name)}`));
  for (let depth = 0; ref && depth < 4 && (!color || !alias); depth++) {
    const { tool_unit_id, class_name } = ref;
    const target = bindings[tool_unit_id]?.classes?.find((row) => row.name === class_name);
    if (!target) break;
    color ||= target.color;
    alias ||= target.alias;
    ref = target.alias_to;
  }
  fields.push(fact("别名", alias), fact("颜色", color || "自动配色"));
  return fields;
}

function modeFor(spec: Spec, id: string, binding: ToolBinding): string | undefined {
  if (spec.data_type === "lidar" && id !== "point_mask_3d" && id !== "polyline") {
    if ("status" in spec && !spec.scene_mode) return "仅单帧（轨迹需要 Scene 模式）";
  } else if (spec.data_type !== "video" || !["bbox", "region", "polyline"].includes(id)) return;
  const modes = binding.video_modes;
  return modes?.track === false ? "仅单帧" : modes?.box === false ? "仅轨迹" : "单帧与轨迹";
}

export function toolFields(spec: Spec): Content {
  const bindings = bindingsFor(spec);
  const rows: Row[] = [];
  const lidar = spec.data_type === "lidar" || spec.type_key === "lidar";
  for (const [id, label] of Object.entries(units)) {
    if (!lidar && id.endsWith("_3d")) continue;
    const unit = id === "region" && (lidar || spec.data_type === "video") ? "多边形" : label;
    const b = bindings[id] ?? {};
    const classes = b.classes ?? [];
    const fields = b.attribute_schema?.fields ?? [];
    check(
      Array.isArray(classes) &&
        Array.isArray(fields) &&
        (b.enabled === undefined || typeof b.enabled === "boolean"),
    );
    const state = b.enabled ? "已启用" : "未启用";
    const context = [fact("工具", unit), fact("工具标识", id), fact("状态", state)];
    const info = [...context, fact("类别数", classes.length), fact("属性数", fields.length)];
    const mode = modeFor(spec, id, b);
    if (mode) info.push(fact("标注方式", mode));
    const skeleton = b.keypoint_schema;
    if (skeleton) {
      const nodes = skeleton.nodes ?? [];
      for (const [index, node] of nodes.entries()) {
        const coords =
          node.x != null && node.y != null ? ` · (${safe(node.x)}, ${safe(node.y)})` : "";
        info.push(
          fact(
            `节点 ${index}`,
            [node.name, node.sublabel, node.color].filter(Boolean).map(safe).join(" · ") + coords,
            "关键点",
          ),
        );
      }
      for (const [a, z] of skeleton.edges ?? []) {
        check(Number.isInteger(a) && Number.isInteger(z) && nodes[a] && nodes[z]);
        info.push(fact("骨骼连线", `${safe(nodes[a].name)} — ${safe(nodes[z].name)}`, "关键点"));
      }
    }
    rows.push({
      id,
      values: {
        unit,
        kind: "工具",
        name: state,
        rule: `${classes.length} 类 · ${fields.length} 属性${mode ? ` · ${mode}` : ""}`,
      },
      facts: info,
    });
    const sorted =
      classes.length > 1
        ? classes.slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
        : classes;
    for (const c of sorted) {
      const facts = classFacts(c, bindings);
      rows.push({
        id: `${id}:class:${c.name}`,
        values: {
          unit,
          kind: "类别",
          name: safe(c.name),
          rule: c.alias_to
            ? `引用 ${safe(c.alias_to.class_name)}`
            : safe(c.alias || c.color || "自动配色"),
        },
        facts: [...context, ...facts],
      });
    }
    for (const f of fields) {
      const facts = attributeFacts(f);
      rows.push({
        id: `${id}:attr:${f.key}`,
        values: {
          unit,
          kind: "属性",
          name: safe(f.label || f.key),
          rule: `${kinds[f.type]} · ${f.required ? "必填" : "选填"}`,
        },
        facts: [...context, ...facts],
      });
    }
  }
  return collection(
    [
      ["unit", "工具"],
      ["kind", "分组"],
      ["name", "名称 / 状态"],
      ["rule", "规则"],
    ],
    rows,
    { summary: `${safe(spec.name)} · 同名类别按工具独立配置` },
  );
}
