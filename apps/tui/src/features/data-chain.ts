import type { DatasetOut } from "@yoao/api-types";
import { HttpFailure, type Identity } from "../runtime/session.ts";
import { check, count, safe, uuid } from "./desk.ts";
import type { Request } from "./projects.ts";

export const datasetTypes: Record<string, string> = {
  image: "图片",
  video: "视频",
  lidar: "3D 点云",
  point_cloud: "3D 点云",
  multimodal: "多模态",
  other: "其他",
};

export const availabilityLabels: Record<string, string> = {
  verified: "已核验（读取时复核）",
  missing: "文件缺失",
  changed: "内容变化待确认",
  preview_only: "仅预览可用",
  unavailable: "原图不可用",
  unverified: "待核验",
};

export function canStorage(actor: Identity) {
  return actor.role === "super_admin" || actor.role === "project_admin";
}

export function requireStorage(actor: Identity, superOnly = false) {
  if (superOnly ? actor.role !== "super_admin" : !canStorage(actor)) {
    throw new HttpFailure(403, superOnly ? "仅超级管理员可查看此项存储信息" : "没有存储管理权限");
  }
}

export function managesDataset(actor: Identity, dataset: DatasetOut) {
  return (
    actor.role === "super_admin" ||
    (actor.role === "project_admin" && dataset.created_by === actor.id)
  );
}

export function supportsSources(dataset: DatasetOut) {
  return (
    (dataset.data_type === "image" && !dataset.is_temporal) ||
    ["video", "point_cloud", "multimodal"].includes(dataset.data_type)
  );
}

export async function readDataset(read: Request, datasetId: string) {
  const data = (await read(`/datasets/${uuid(datasetId)}`)) as DatasetOut;
  check(data?.id === datasetId, "返回的数据集与请求不符");
  return data;
}

export async function managedDataset(
  read: Request,
  actor: Identity,
  datasetId: string,
  area: "sources" | "quality",
) {
  requireStorage(actor);
  const data = await readDataset(read, datasetId);
  if (!managesDataset(actor, data)) throw new HttpFailure(403, "没有此数据集的管理权限");
  if (area === "quality" && data.archived_at)
    throw new HttpFailure(403, "数据集已归档，不能查看质量检测");
  if (area === "sources") check(supportsSources(data), "此类数据集不支持持续挂载");
  return data;
}

export function bytes(value: unknown) {
  if (value == null) return "—";
  const n = count(value);
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let unit = 0,
    size = n;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit++;
  }
  return unit === 0 ? `${n} B` : `${Number(size.toFixed(2))} ${units[unit]}`;
}

export function storedPath(value: unknown): string {
  if (value == null || value === "") return "—";
  check(typeof value === "string");
  if (
    /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]|[a-z][\w+.-]*:\/\/|https?%3a|\b[^\s/]+:[^\s/]+@|\?[^\s]*=|\bbearer\s+|\bak_|\beyJ[\w-]+\.|(?:token|secret|password|credential|signature|authorization|cookie|api[_ -]?key|x-amz-[\w-]+)["']?\s*[:=]/i.test(
      value,
    )
  )
    return "[路径已隐藏]";
  return value;
}

export function availability(state: string) {
  return Object.hasOwn(availabilityLabels, state) ? availabilityLabels[state] : safe(state);
}
