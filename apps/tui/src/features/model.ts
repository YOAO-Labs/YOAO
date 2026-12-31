import type { DataManagerSchemaResponse, TaskSortItem } from "@yoao/api-types";

export type Scope = "tasks" | "objects" | "tracks";
export type Schema = Required<DataManagerSchemaResponse> & { entity_scope: Scope };
export type Access = {
  projectId: string;
  capabilities: string[];
  isManager: boolean;
  isPersonal: boolean;
};

export type Query = {
  filter_json: Record<string, unknown>;
  sort_json: TaskSortItem[];
  columns_json: string[];
  search: string;
  view: string;
};

export type Fact = { label: string; value: string; group?: string };
export type DataRow = { id: string; values: Record<string, string | number>; facts: Fact[] };
export type Column = [key: string, label: string];
