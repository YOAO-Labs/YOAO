import { isVariantField } from "@/api/inferenceVariants";
import {
  deriveDefaults,
  type JsonSchemaField,
  type JsonSchemaObject,
  type ParamUiWidget,
} from "../components/SchemaForm";

export type { ParamUiWidget };

export const INTERACTIVE_UI_SCOPES = ["point", "interactive_box", "scribble", "exemplar"] as const;
export type InteractiveUiScope = (typeof INTERACTIVE_UI_SCOPES)[number];

export const KNOWN_UI_SCOPES = [
  "point",
  "interactive_box",
  "scribble",
  "exemplar",
  "text",
  "batch",
] as const;
export type KnownUiScope = (typeof KNOWN_UI_SCOPES)[number];

export type ParamUiPlacement = "primary" | "advanced";

const INTERACTIVE_UI_SCOPE_SET: ReadonlySet<string> = new Set(INTERACTIVE_UI_SCOPES);
const KNOWN_UI_SCOPE_SET: ReadonlySet<string> = new Set(KNOWN_UI_SCOPES);

function isKnownUiScope(value: unknown): value is KnownUiScope {
  return typeof value === "string" && KNOWN_UI_SCOPE_SET.has(value);
}

export function isInteractiveUiScope(value: unknown): value is InteractiveUiScope {
  return typeof value === "string" && INTERACTIVE_UI_SCOPE_SET.has(value);
}

export function toInteractiveUiScope(value: string | null | undefined): InteractiveUiScope | null {
  return isInteractiveUiScope(value) ? value : null;
}

type ParsedUiScope =
  | { readonly kind: "all" }
  | { readonly kind: "scoped"; readonly scopes: ReadonlySet<KnownUiScope> }
  | { readonly kind: "invalid" };

function parseUiScope(raw: unknown): ParsedUiScope {
  if (raw === undefined) return { kind: "all" };
  if (!Array.isArray(raw) || raw.length === 0) return { kind: "invalid" };
  const scopes = new Set<KnownUiScope>();
  for (const item of raw) {
    if (isKnownUiScope(item)) {
      scopes.add(item);
    }
  }
  if (scopes.size === 0) return { kind: "invalid" };
  return { kind: "scoped", scopes };
}

function parseUiPlacement(raw: unknown): ParamUiPlacement {
  return raw === "primary" ? "primary" : "advanced";
}

function asSchemaField(raw: unknown): JsonSchemaField {
  if (raw != null && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as JsonSchemaField;
  }
  return {};
}

function isEditableSchemaField(key: string, raw: unknown): boolean {
  const field = asSchemaField(raw);
  return !isVariantField(key, field) && !field.readOnly;
}

export interface PartitionedInteractiveParamsSchema {
  primary: JsonSchemaObject | undefined;
  advanced: JsonSchemaObject | undefined;
}

function buildSchemaPartition(
  base: JsonSchemaObject,
  properties: Record<string, unknown>,
  keptKeys: ReadonlySet<string>,
): JsonSchemaObject | undefined {
  if (keptKeys.size === 0) return undefined;
  return {
    ...base,
    properties,
    ...(Array.isArray(base.required)
      ? { required: base.required.filter((key) => keptKeys.has(key)) }
      : {}),
  };
}

export function partitionInteractiveParamsSchema(
  schema: JsonSchemaObject | undefined,
  promptFamily: InteractiveUiScope | null,
): PartitionedInteractiveParamsSchema {
  if (!schema?.properties) {
    return { primary: undefined, advanced: undefined };
  }
  const primaryProperties: Record<string, unknown> = {};
  const primaryKeys = new Set<string>();
  const advancedProperties: Record<string, unknown> = {};
  const advancedKeys = new Set<string>();

  for (const [key, raw] of Object.entries(schema.properties)) {
    const field = asSchemaField(raw);
    if (isVariantField(key, field)) continue;

    const scope = parseUiScope(field["x-ui-scope"]);
    if (scope.kind === "scoped") {
      if (promptFamily === null || !scope.scopes.has(promptFamily)) {
        continue;
      }
    }

    const placement: ParamUiPlacement =
      scope.kind === "invalid" ? "advanced" : parseUiPlacement(field["x-ui-placement"]);
    if (placement === "primary") {
      primaryProperties[key] = raw;
      primaryKeys.add(key);
    } else {
      advancedProperties[key] = raw;
      advancedKeys.add(key);
    }
  }

  return {
    primary: buildSchemaPartition(schema, primaryProperties, primaryKeys),
    advanced: buildSchemaPartition(schema, advancedProperties, advancedKeys),
  };
}

export function filterInteractiveParamsSchema(
  schema: JsonSchemaObject | undefined,
  options: { omitScoreThreshold: boolean },
): JsonSchemaObject | undefined {
  if (!schema?.properties) return undefined;
  const properties: Record<string, unknown> = {};
  const keptKeys = new Set<string>();
  for (const [key, raw] of Object.entries(schema.properties)) {
    if (options.omitScoreThreshold && key === "score_threshold") continue;
    if (isVariantField(key, asSchemaField(raw))) continue;
    properties[key] = raw;
    keptKeys.add(key);
  }
  if (keptKeys.size === 0) return undefined;
  return {
    ...schema,
    properties,
    ...(Array.isArray(schema.required)
      ? { required: schema.required.filter((key) => keptKeys.has(key)) }
      : {}),
  };
}

export function resolveInteractiveParamsValue(
  schema: JsonSchemaObject | undefined,
  savedParams: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const out = deriveDefaults(schema);
  if (!schema?.properties || !savedParams) return out;
  for (const [key, raw] of Object.entries(schema.properties)) {
    if (!isEditableSchemaField(key, raw)) continue;
    if (!Object.prototype.hasOwnProperty.call(savedParams, key)) continue;
    const savedValue = savedParams[key];
    if (savedValue !== undefined) {
      out[key] = savedValue;
    }
  }
  return out;
}

export function mergeInteractiveParamPrefs(
  savedParams: Record<string, unknown> | undefined,
  schema: JsonSchemaObject | undefined,
  nextValues: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(savedParams ?? {}) };
  if (!schema?.properties) return out;
  for (const [key, raw] of Object.entries(schema.properties)) {
    if (!isEditableSchemaField(key, raw)) continue;
    const nextValue = Object.prototype.hasOwnProperty.call(nextValues, key)
      ? nextValues[key]
      : undefined;
    if (nextValue !== undefined) {
      out[key] = nextValue;
    } else {
      delete out[key];
    }
  }
  return out;
}
