import {
  createContext,
  useContext,
  type ComponentType,
  type ReactElement,
  type ReactNode,
} from "react";

export interface AnimatedIconProps {
  size?: number;
  className?: string;
  animate?: boolean;
  "aria-hidden"?: boolean;
}

export type AnimateIconWrapperProps =
  | {
      animateOnHover?: boolean;
      asChild: true;
      children: ReactElement;
    }
  | {
      animateOnHover?: boolean;
      asChild?: false;
      children: ReactNode;
    };

export interface CopyFeedbackIconProps {
  copied: boolean;
  size: number;
  copyClassName?: string;
  checkClassName?: string;
}

export interface SelectionBarMotionProps {
  open: boolean;
  wrapperClassName: string;
  placement: "dock" | "floating" | "inline";
  role: "region" | "toolbar" | "group";
  ariaLabel: string;
  className: string;
  onKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => void;
  children: ReactNode;
}

export interface SidebarPanelMotionProps {
  open: boolean;
  panelId: string;
  children: ReactNode;
}

export interface AppMotionRuntime {
  AnimateIcon: ComponentType<AnimateIconWrapperProps>;
  BellIcon: ComponentType<AnimatedIconProps>;
  RefreshCwIcon: ComponentType<AnimatedIconProps>;
  CheckIcon: ComponentType<AnimatedIconProps>;
  CopyFeedbackIcon: ComponentType<CopyFeedbackIconProps>;
  SelectionBarMotion: ComponentType<SelectionBarMotionProps>;
  SidebarPanelMotion: ComponentType<SidebarPanelMotionProps>;
}

export const AppMotionContext = createContext<AppMotionRuntime | null>(null);

export function useAppMotion(): AppMotionRuntime | null {
  return useContext(AppMotionContext);
}
