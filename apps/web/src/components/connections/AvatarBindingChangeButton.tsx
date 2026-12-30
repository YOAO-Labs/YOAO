import type { StorageBindingOut } from "@yoao/api-types";
import { StorageBindingChangeButton } from "./StorageBindingChangeButton";

export function AvatarBindingChangeButton(props: {
  binding: StorageBindingOut;
  onApplied: () => Promise<void>;
}) {
  return <StorageBindingChangeButton purpose="avatars" {...props} />;
}
