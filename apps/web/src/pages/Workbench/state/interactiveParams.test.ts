import { describe, expect, it } from "vitest";
import type { JsonSchemaObject } from "../components/SchemaForm";
import {
  filterInteractiveParamsSchema,
  mergeInteractiveParamPrefs,
  resolveInteractiveParamsValue,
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
