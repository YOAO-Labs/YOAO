import { createContext, useContext } from "react";

export const InspectorDockHostContext = createContext<HTMLElement | null>(null);

export function useInspectorDockHost(): HTMLElement | null {
  return useContext(InspectorDockHostContext);
}

export type InspectorSortMode = "default" | "conf-desc" | "conf-asc" | "class-asc";

export interface InspectorListQuery {
  searchQuery: string;
  classFilters: readonly string[];
  sortMode: InspectorSortMode;
  onScreenOnly: boolean;
  registerExtraClasses?: (classes: readonly string[]) => void;
}

const DEFAULT_INSPECTOR_LIST_QUERY: InspectorListQuery = {
  searchQuery: "",
  classFilters: [],
  sortMode: "default",
  onScreenOnly: false,
};

export const InspectorListQueryContext = createContext<InspectorListQuery>(
  DEFAULT_INSPECTOR_LIST_QUERY,
);

export function useInspectorListQuery(): InspectorListQuery {
  return useContext(InspectorListQueryContext);
}
