import { createContext, useContext } from "react";
import { UNSAFE_NavigationContext } from "react-router-dom";
import { getDesktopBridge } from "@/api/desktopBridge";

export function useOptionalNavigate(): (to: string) => void {
  const navCtx = useContext(UNSAFE_NavigationContext);
  return (to: string) => {
    if (navCtx?.navigator) navCtx.navigator.push(to);
    else window.location.assign(to);
  };
}

export const InfraReturnContext = createContext<{
  open: (path: string, label: string) => void;
  returnAction: { label: string; onReturn: () => void } | null;
} | null>(null);

export function useOpenInfraPage(returnLabel: string) {
  const flow = useContext(InfraReturnContext);
  return (path: string) => {
    if (flow && getDesktopBridge()) flow.open(path, returnLabel);
    else window.open(path, "_blank", "noopener,noreferrer");
  };
}

export function useInfraReturnAction() {
  return useContext(InfraReturnContext)?.returnAction ?? null;
}
