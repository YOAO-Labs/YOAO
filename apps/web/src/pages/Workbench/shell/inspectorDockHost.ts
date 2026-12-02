import { createContext, useContext } from "react";

export const InspectorDockHostContext = createContext<HTMLElement | null>(null);

export function useInspectorDockHost(): HTMLElement | null {
  return useContext(InspectorDockHostContext);
}
