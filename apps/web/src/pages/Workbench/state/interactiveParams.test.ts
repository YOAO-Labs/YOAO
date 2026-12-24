import { describe, expect, it } from "vitest";
import type { JsonSchemaObject } from "../components/SchemaForm";
import {
  INTERACTIVE_UI_SCOPES,
  KNOWN_UI_SCOPES,
  filterInteractiveParamsSchema,
  mergeInteractiveParamPrefs,
  partitionInteractiveParamsSchema,
  resolveInteractiveParamsValue,
  toInteractiveUiScope,
} from "./interactiveParams";

const SAMPLE_SCHEMA: JsonSchemaObject = {
  type: "object",
  properties: {
    sam_variant: { type: "string", enum: ["base", "large"], default: "base" },
    custom_axis: {
      type: "string",
      "x-platform-role": "modelVariant",
      enum: ["fast", "accurate"],
      default: "fast",
    },
    score_threshold: {
      type: "number",
      title: "置信度阈值",
      minimum: 0,
      maximum: 1,
      default: 0.5,
    },
    simplify_tolerance: {
      type: "number",
      title: "轮廓简化容差",
      "x-platform-role": "simplifyTolerance",
      minimum: 0,
      maximum: 10,
      default: 1.5,
    },
    strict_edges: {
      type: "boolean",
      title: "严格边缘",
    },
    optional_note: {
      type: "string",
      title: "备注",
    },
    backend_version: {
      type: "string",
      title: "后端版本",
      default: "v2",
      readOnly: true,
    },
  },
  required: ["sam_variant", "score_threshold", "strict_edges", "simplify_tolerance"],
};

describe("filterInteractiveParamsSchema", () => {
  it("excludes variant fields by key and platform role while keeping score_threshold when not omitted", () => {
    const filtered = filterInteractiveParamsSchema(SAMPLE_SCHEMA, { omitScoreThreshold: false });
    expect(filtered).toBeDefined();
    expect(Object.keys(filtered?.properties ?? {})).toEqual([
      "score_threshold",
      "simplify_tolerance",
      "strict_edges",
      "optional_note",
      "backend_version",
    ]);
    expect(filtered?.required).toEqual(["score_threshold", "strict_edges", "simplify_tolerance"]);
  });

  it("omits score_threshold and filters it out of required when omitScoreThreshold is true", () => {
    const filtered = filterInteractiveParamsSchema(SAMPLE_SCHEMA, { omitScoreThreshold: true });
    expect(filtered).toBeDefined();
    expect(Object.keys(filtered?.properties ?? {})).toEqual([
      "simplify_tolerance",
      "strict_edges",
      "optional_note",
      "backend_version",
    ]);
    expect(filtered?.required).toEqual(["strict_edges", "simplify_tolerance"]);
  });

  it("returns undefined when schema is missing or no non-variant properties remain", () => {
    expect(filterInteractiveParamsSchema(undefined, { omitScoreThreshold: false })).toBeUndefined();
    expect(
      filterInteractiveParamsSchema({ type: "object" }, { omitScoreThreshold: false }),
    ).toBeUndefined();
    expect(
      filterInteractiveParamsSchema(
        {
          type: "object",
          properties: {
            sam_variant: { type: "string", default: "base" },
            score_threshold: { type: "number", default: 0.5 },
          },
        },
        { omitScoreThreshold: true },
      ),
    ).toBeUndefined();
  });
});

describe("resolveInteractiveParamsValue", () => {
  it("combines schema defaults with matching editable saved values and skips variants, readOnly, and unknown keys", () => {
    const filtered = filterInteractiveParamsSchema(SAMPLE_SCHEMA, { omitScoreThreshold: true });
    const resolved = resolveInteractiveParamsValue(filtered, {
      simplify_tolerance: 0,
      strict_edges: true,
      optional_note: "",
      score_threshold: 0.8,
      sam_variant: "large",
      backend_version: "tampered",
      preannotate_iou: 0.45,
    });

    expect(resolved).toEqual({
      simplify_tolerance: 0,
      strict_edges: true,
      optional_note: "",
    });
  });

  it("ignores undefined saved entries and preserves derived defaults", () => {
    const filtered = filterInteractiveParamsSchema(SAMPLE_SCHEMA, { omitScoreThreshold: false });
    const resolved = resolveInteractiveParamsValue(filtered, {
      simplify_tolerance: undefined,
      score_threshold: 0.75,
    });

    expect(resolved).toEqual({
      score_threshold: 0.75,
      simplify_tolerance: 1.5,
      strict_edges: false,
    });
  });
});

describe("mergeInteractiveParamPrefs", () => {
  it("updates editable schema keys, deletes cleared optional keys, and preserves unrelated backend params", () => {
    const filtered = filterInteractiveParamsSchema(SAMPLE_SCHEMA, { omitScoreThreshold: true });
    const merged = mergeInteractiveParamPrefs(
      {
        preannotate_iou: 0.45,
        score_threshold: 0.65,
        simplify_tolerance: 1.5,
        optional_note: "keep-me",
        sam_variant: "large",
        backend_version: "v2",
      },
      filtered,
      {
        simplify_tolerance: 2.25,
        strict_edges: true,
        backend_version: "should-not-overwrite",
        sam_variant: "base",
      },
    );

    expect(merged).toEqual({
      preannotate_iou: 0.45,
      score_threshold: 0.65,
      simplify_tolerance: 2.25,
      strict_edges: true,
      sam_variant: "large",
      backend_version: "v2",
    });
  });

  it("works when no prior saved params exist", () => {
    const filtered = filterInteractiveParamsSchema(SAMPLE_SCHEMA, { omitScoreThreshold: false });
    expect(
      mergeInteractiveParamPrefs(undefined, filtered, {
        score_threshold: 0.4,
        simplify_tolerance: 0.5,
      }),
    ).toEqual({
      score_threshold: 0.4,
      simplify_tolerance: 0.5,
    });
  });
});

describe("partitionInteractiveParamsSchema", () => {
  const SCOPED_SCHEMA: JsonSchemaObject = {
    type: "object",
    properties: {
      sam_variant: {
        type: "string",
        enum: ["base", "large"],
        default: "base",
        "x-ui-placement": "primary",
      },
      custom_variant: {
        type: "string",
        "x-platform-role": "modelVariant",
        "x-ui-placement": "primary",
      },
      global_primary: {
        type: "boolean",
        default: false,
        "x-ui-placement": "primary",
      },
      global_advanced: {
        type: "number",
        default: 1.5,
      },
      point_primary: {
        type: "string",
        enum: ["fast", "accurate"],
        default: "fast",
        "x-ui-scope": ["point"],
        "x-ui-placement": "primary",
      },
      box_and_scribble_primary: {
        type: "number",
        minimum: 0,
        maximum: 10,
        default: 2,
        "x-ui-scope": ["interactive_box", "scribble"],
        "x-ui-placement": "primary",
      },
      exemplar_advanced: {
        type: "boolean",
        default: true,
        "x-ui-scope": ["exemplar"],
        "x-ui-placement": "advanced",
      },
      text_only: {
        type: "number",
        default: 0.35,
        "x-ui-scope": ["text"],
        "x-ui-placement": "primary",
      },
      batch_only: {
        type: "integer",
        default: 100,
        "x-ui-scope": ["batch"],
        "x-ui-placement": "primary",
      },
      mixed_known_and_unknown_scope: {
        type: "boolean",
        default: false,
        "x-ui-scope": ["point", "future_scope"],
        "x-ui-placement": "primary",
      },
      malformed_empty_scope: {
        type: "string",
        default: "a",
        "x-ui-scope": [],
        "x-ui-placement": "primary",
      },
      malformed_non_array_scope: {
        type: "string",
        default: "b",
        "x-ui-scope": "point",
        "x-ui-placement": "primary",
      },
      malformed_unknown_scope: {
        type: "string",
        default: "c",
        "x-ui-scope": ["unknown_scope", 42],
        "x-ui-placement": "primary",
      },
      malformed_placement: {
        type: "string",
        default: "d",
        "x-ui-placement": "sidebar",
      },
    },
    required: [
      "sam_variant",
      "global_primary",
      "global_advanced",
      "point_primary",
      "box_and_scribble_primary",
      "exemplar_advanced",
      "text_only",
      "malformed_empty_scope",
    ],
  };

  it("exports the expected interactive and known UI scope vocabularies", () => {
    expect(INTERACTIVE_UI_SCOPES).toEqual(["point", "interactive_box", "scribble", "exemplar"]);
    expect(KNOWN_UI_SCOPES).toEqual([
      "point",
      "interactive_box",
      "scribble",
      "exemplar",
      "text",
      "batch",
    ]);
    expect(toInteractiveUiScope("point")).toBe("point");
    expect(toInteractiveUiScope("text")).toBeNull();
    expect(toInteractiveUiScope("sketch")).toBeNull();
    expect(toInteractiveUiScope(null)).toBeNull();
  });

  it("partitions fields by all four interactive scopes, hides text/batch, falls back malformed hints to advanced, and splits required", () => {
    const pointView = partitionInteractiveParamsSchema(SCOPED_SCHEMA, "point");
    expect(Object.keys(pointView.primary?.properties ?? {})).toEqual([
      "global_primary",
      "point_primary",
      "mixed_known_and_unknown_scope",
    ]);
    expect(pointView.primary?.required).toEqual(["global_primary", "point_primary"]);
    expect(Object.keys(pointView.advanced?.properties ?? {})).toEqual([
      "global_advanced",
      "malformed_empty_scope",
      "malformed_non_array_scope",
      "malformed_unknown_scope",
      "malformed_placement",
    ]);
    expect(pointView.advanced?.required).toEqual(["global_advanced", "malformed_empty_scope"]);

    const boxView = partitionInteractiveParamsSchema(SCOPED_SCHEMA, "interactive_box");
    expect(Object.keys(boxView.primary?.properties ?? {})).toEqual([
      "global_primary",
      "box_and_scribble_primary",
    ]);
    expect(boxView.primary?.required).toEqual(["global_primary", "box_and_scribble_primary"]);
    expect(boxView.advanced?.properties).not.toHaveProperty("text_only");
    expect(boxView.advanced?.properties).not.toHaveProperty("batch_only");

    const scribbleView = partitionInteractiveParamsSchema(SCOPED_SCHEMA, "scribble");
    expect(Object.keys(scribbleView.primary?.properties ?? {})).toEqual([
      "global_primary",
      "box_and_scribble_primary",
    ]);

    const exemplarView = partitionInteractiveParamsSchema(SCOPED_SCHEMA, "exemplar");
    expect(Object.keys(exemplarView.primary?.properties ?? {})).toEqual(["global_primary"]);
    expect(exemplarView.primary?.required).toEqual(["global_primary"]);
    expect(Object.keys(exemplarView.advanced?.properties ?? {})).toContain("exemplar_advanced");
    expect(exemplarView.advanced?.required).toContain("exemplar_advanced");

    const nullPromptView = partitionInteractiveParamsSchema(SCOPED_SCHEMA, null);
    expect(Object.keys(nullPromptView.primary?.properties ?? {})).toEqual(["global_primary"]);
    expect(nullPromptView.advanced?.properties).not.toHaveProperty("exemplar_advanced");
  });

  it("returns undefined partitions when a partition has no visible fields", () => {
    expect(partitionInteractiveParamsSchema(undefined, "point")).toEqual({
      primary: undefined,
      advanced: undefined,
    });
    const textOnly: JsonSchemaObject = {
      type: "object",
      properties: {
        text_thr: { type: "number", "x-ui-scope": ["text"], "x-ui-placement": "primary" },
      },
    };
    expect(partitionInteractiveParamsSchema(textOnly, "point")).toEqual({
      primary: undefined,
      advanced: undefined,
    });
  });

  it("preserves other partition, hidden scope, variant, readOnly, and unrelated keys across cross-partition mergeInteractiveParamPrefs edits", () => {
    const schema: JsonSchemaObject = {
      type: "object",
      properties: {
        sam_variant: { type: "string", default: "base" },
        primary_opt: { type: "string", "x-ui-placement": "primary" },
        primary_flag: { type: "boolean", default: false, "x-ui-placement": "primary" },
        advanced_tol: { type: "number", default: 1.5 },
        box_only: { type: "number", default: 3, "x-ui-scope": ["interactive_box"] },
        text_only: { type: "number", default: 0.4, "x-ui-scope": ["text"] },
        backend_ver: { type: "string", default: "v2", readOnly: true },
      },
    };

    const { primary, advanced } = partitionInteractiveParamsSchema(schema, "point");
    const initialSaved: Record<string, unknown> = {
      sam_variant: "large",
      primary_opt: "keep-until-cleared",
      primary_flag: false,
      advanced_tol: 2.5,
      box_only: 7,
      text_only: 0.6,
      backend_ver: "v2",
      unrelated_backend_param: "preserve-me",
    };

    const afterPrimaryEdit = mergeInteractiveParamPrefs(initialSaved, primary, {
      primary_flag: true,
    });
    expect(afterPrimaryEdit).toEqual({
      sam_variant: "large",
      primary_flag: true,
      advanced_tol: 2.5,
      box_only: 7,
      text_only: 0.6,
      backend_ver: "v2",
      unrelated_backend_param: "preserve-me",
    });

    const afterAdvancedEdit = mergeInteractiveParamPrefs(afterPrimaryEdit, advanced, {
      advanced_tol: 4.0,
      backend_ver: "tampered",
    });
    expect(afterAdvancedEdit).toEqual({
      sam_variant: "large",
      primary_flag: true,
      advanced_tol: 4.0,
      box_only: 7,
      text_only: 0.6,
      backend_ver: "v2",
      unrelated_backend_param: "preserve-me",
    });
  });
});
