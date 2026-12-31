import { plain } from "../runtime/session.ts";
import type { ActionInput, ActionMenu } from "./commands.ts";

type Value = string | number | boolean;
export type Option = {
  key: string;
  title: string;
  description: string;
  type: "boolean" | "integer" | "string";
  required: boolean;
  min?: number;
  max?: number;
  choices?: Value[];
  initial?: Value;
  value?: Value;
};

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(): never {
  throw new Error("服务器返回的导出参数无效或当前终端不支持，请检查格式配置。");
}

export function displayText(value: unknown): string {
  if (typeof value !== "string" || /https?:\/\/\S*[?@]|\bBearer\s+|[?&]X-Amz-/i.test(value))
    invalid();
  return plain(value);
}

function check(option: Option, value: unknown): Value {
  const { type, min, max, choices } = option;
  if (choices && !choices.some((choice) => choice === value)) invalid();
  if (type === "boolean") {
    if (typeof value !== "boolean") invalid();
    return value;
  }
  let size: number;
  if (type === "integer") {
    if (typeof value !== "number" || !Number.isSafeInteger(value)) invalid();
    size = value;
  } else {
    if (typeof value !== "string" || displayText(value) !== value) invalid();
    size = 0;
    if (min !== undefined || max !== undefined) {
      for (const _ of value) size++;
    }
  }
  const unit = type === "string" ? " 个字符" : "";
  if (min !== undefined && size < min) throw new Error(`${option.title}不能少于 ${min}${unit}。`);
  if (max !== undefined && size > max) throw new Error(`${option.title}不能超过 ${max}${unit}。`);
  return value;
}

function bound(value: unknown, length: boolean): number | undefined {
  if (value === undefined) return;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    (length && (!Number.isSafeInteger(value) || value < 0))
  )
    invalid();
  return value;
}

const SCHEMA_KEYS = {
  type: true,
  properties: true,
  required: true,
  additionalProperties: true,
  title: true,
  description: true,
};
const FIELD_KEYS = {
  type: true,
  title: true,
  description: true,
  default: true,
  minLength: true,
  maxLength: true,
  minimum: true,
  maximum: true,
  enum: true,
};
export function readOptions(schema: unknown): Option[] {
  if (!record(schema)) invalid();
  const keys = Object.keys(schema);
  if (!keys.length) return [];
  const { properties, required = [] } = schema;
  if (
    keys.some((key) => !Object.hasOwn(SCHEMA_KEYS, key)) ||
    schema.type !== "object" ||
    schema.additionalProperties !== false ||
    !record(properties) ||
    !Array.isArray(required) ||
    required.some((key) => typeof key !== "string" || !Object.hasOwn(properties, key))
  )
    invalid();
  const fields = Object.entries(properties);
  if (fields.length > 8) invalid();
  return fields.map(([key, field]) => {
    if (
      !key.trim() ||
      displayText(key) !== key ||
      key === "overwrite" ||
      !record(field) ||
      Object.keys(field).some((name) => !Object.hasOwn(FIELD_KEYS, name))
    )
      invalid();
    const { type, title = key, description = "" } = field;
    if (type !== "string" && type !== "integer" && type !== "boolean") invalid();
    const option: Option = {
      key,
      title: displayText(title).trim() || key,
      description: displayText(description),
      type,
      required: required.includes(key),
      min:
        type === "boolean"
          ? undefined
          : bound(type === "integer" ? field.minimum : field.minLength, type === "string"),
      max:
        type === "boolean"
          ? undefined
          : bound(type === "integer" ? field.maximum : field.maxLength, type === "string"),
    };
    if (option.min !== undefined && option.max !== undefined && option.min > option.max) invalid();
    if (field.enum !== undefined) {
      if (!Array.isArray(field.enum) || !field.enum.length || field.enum.length > 32) invalid();
      option.choices = field.enum.map((value) => check(option, value));
    } else if (type === "boolean") option.choices = [true, false];
    if (field.default !== undefined) option.initial = check(option, field.default);
    else if (option.required && type === "boolean" && option.choices?.includes(false))
      option.initial = false;
    option.value = option.initial;
    return option;
  });
}

export function optionText(option: Option, value = option.value): string {
  if (value === undefined) return option.required ? "必填" : "未设置";
  if (typeof value === "boolean") return value ? "是" : "否";
  if (option.key === "video_overlap_policy" || option.key === "indexed_overlap_policy") {
    switch (value) {
      case "error":
        return "重叠时报错";
      case "z_order":
        return "按图层顺序";
      case "larger_area":
        return "大区域优先";
      case "smaller_area":
        return "小区域优先";
    }
  }
  return value === "" ? "空字符串" : String(value);
}

export function editOption(
  format: string,
  option: Option,
  change: (next: Option) => ActionMenu,
): ActionMenu | ActionInput {
  const { required, choices, min, max, initial } = option;
  const title = `${format} · ${option.title}`;
  const update = (value?: Value) => change({ ...option, value });
  if (choices) {
    const items: ActionMenu["items"] = choices.map((value) => ({
      label: optionText(option, value),
      hint: value === option.value ? "当前值" : undefined,
      select: () => update(value),
    }));
    if (!required && initial === undefined) items.push({ label: "不设置", select: () => update() });
    return { title, items };
  }
  const integer = option.type === "integer";
  const hints = [integer ? "整数" : "文本"];
  const unit = integer ? "" : " 个字符";
  if (min !== undefined) hints.push(`至少 ${min}${unit}`);
  if (max !== undefined) hints.push(`最多 ${max}${unit}`);
  hints.push(required ? "必填" : initial === undefined ? "留空不设置" : "留空恢复默认值");
  return {
    title,
    initial: String(option.value ?? ""),
    hint: hints.join(" · "),
    submit: (input) => {
      const text = input.trim();
      if (!text) {
        if (required) throw new Error(`请填写${option.title}。`);
        return update(initial);
      }
      const value = integer ? Number(text) : input;
      if (integer && (!/^[+-]?\d+$/.test(text) || !Number.isSafeInteger(value)))
        throw new Error("请输入有效的整数。");
      return update(check(option, value));
    },
  };
}
