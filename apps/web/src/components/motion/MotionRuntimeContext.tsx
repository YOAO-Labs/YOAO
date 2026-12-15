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
      animate?: boolean;
      animateOnHover?: boolean;
      asChild: true;
      children: ReactElement;
    }
  | {
      animate?: boolean;
      animateOnHover?: boolean;
      asChild?: false;
      className?: string;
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

export interface CountingValueMotionProps {
  number: number;
  decimals?: number;
  thousandSeparator?: string;
  prefix?: string;
  suffix?: string;
  formatted: string;
}

export interface WizardStepMotionProps {
  stepKey: string | number;
  direction: 1 | -1;
  stepVersion: number;
  focusHeading: boolean;
  headingText: string;
  autoHeight?: boolean;
  className?: string;
  paneClassName?: string;
  children: ReactNode;
}

export interface WizardActionMotionProps {
  present: boolean;
  actionKey: string;
  children: ReactNode;
}

export interface EmptyEntranceMotionProps {
  className?: string;
  children: ReactNode;
}

export interface AppMotionRuntime {
  AnimateIcon: ComponentType<AnimateIconWrapperProps>;
  ArchiveIcon: ComponentType<AnimatedIconProps>;
  BellIcon: ComponentType<AnimatedIconProps>;
  BrainIcon: ComponentType<AnimatedIconProps>;
  ChartPieIcon: ComponentType<AnimatedIconProps>;
  HouseIcon: ComponentType<AnimatedIconProps>;
  LayoutGridIcon: ComponentType<AnimatedIconProps>;
  PuzzleIcon: ComponentType<AnimatedIconProps>;
  RefreshCwIcon: ComponentType<AnimatedIconProps>;
  SettingsIcon: ComponentType<AnimatedIconProps>;
  CheckIcon: ComponentType<AnimatedIconProps>;
  CopyFeedbackIcon: ComponentType<CopyFeedbackIconProps>;
  SelectionBarMotion: ComponentType<SelectionBarMotionProps>;
  SidebarPanelMotion: ComponentType<SidebarPanelMotionProps>;
  CountingValueMotion: ComponentType<CountingValueMotionProps>;
  WizardStepMotion: ComponentType<WizardStepMotionProps>;
  WizardActionMotion: ComponentType<WizardActionMotionProps>;
  EmptyEntranceMotion: ComponentType<EmptyEntranceMotionProps>;
}

export const AppMotionContext = createContext<AppMotionRuntime | null>(null);

export function useAppMotion(): AppMotionRuntime | null {
  return useContext(AppMotionContext);
}
