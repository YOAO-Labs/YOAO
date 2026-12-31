import type { MLBackendSupportedVariantGroup } from "./ml-backends";
import type { JsonSchemaField, JsonSchemaObject } from "@/pages/Workbench/components/SchemaForm";

export const LEGACY_VARIANT_FIELDS: readonly string[] = [
  "sam_variant",
  "dino_variant",
  "model_variant",
];

export function isVariantField(key: string, field: JsonSchemaField = {}): boolean {
  return field["x-platform-role"] === "modelVariant" || LEGACY_VARIANT_FIELDS.includes(key);
}

export function inferenceControls(
  schema: JsonSchemaObject | undefined,
  declared: MLBackendSupportedVariantGroup[] | undefined,
) {
  if (!schema?.properties) return { schema, groups: declared };
  const axes = new Set(declared?.map(({ key }) => key));
  const derived: MLBackendSupportedVariantGroup[] = [];
  const properties: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(schema.properties)) {
    const field = (raw ?? {}) as JsonSchemaField;
    if (!axes.has(key) && !isVariantField(key, field)) {
      properties[key] = raw;
      continue;
    }
    if (!declared?.length && !field.readOnly && field.enum?.length) {
      derived.push({
        key,
        title: field.title ?? key,
        description: field.description,
        variants: field.enum.map((value) => ({
          value: String(value),
          recommended: value === field.default,
        })),
      });
    }
  }
  return {
    groups: declared?.length ? declared : derived,
    schema: {
      ...schema,
      properties,
      required: schema.required?.filter((key) =>
        Object.prototype.hasOwnProperty.call(properties, key),
      ),
    },
  };
}

export function selectVariants(
  groups: MLBackendSupportedVariantGroup[] | undefined,
  combinations: string[][] | undefined,
  defaults: Record<string, string> | undefined,
  values: Record<string, unknown> | undefined,
  schema?: JsonSchemaObject,
): Record<string, string> {
  const selected = { ...defaults };
  if (!groups?.length) {
    for (const key of Object.keys(selected)) {
      const value = values?.[key];
      if (typeof value === "string") selected[key] = value;
    }
    return selected;
  }
  let rows = combinations;
  for (const [index, { key, variants = [] }] of groups.entries()) {
    const options = rows?.length
      ? variants.filter(({ value }) => rows?.some((row) => row[index] === value))
      : variants;
    const field = schema?.properties?.[key] as JsonSchemaField | undefined;
    const option =
      options.find(({ value }) => value === values?.[key]) ??
      options.find(({ value }) => value === defaults?.[key]) ??
      options.find(({ recommended }) => recommended) ??
      options.find(({ value }) => value === field?.default) ??
      options[0];
    if (!option) break;
    selected[key] = option.value;
    rows = rows?.filter((row) => row[index] === option.value);
  }
  return selected;
}
