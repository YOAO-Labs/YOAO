import {
  deriveDefaults,
  isVariantField,
  type JsonSchemaField,
  type JsonSchemaObject,
} from "../components/SchemaForm";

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
