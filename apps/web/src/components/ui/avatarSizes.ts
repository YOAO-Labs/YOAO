export type AvatarSize = "sm" | "md" | "lg";

export const AVATAR_SIZE_CLASS: Record<AvatarSize, string> = {
  sm: "size-5 text-xs workbench:text-xs",
  md: "size-7 text-xs",
  lg: "size-9 text-sm",
};
