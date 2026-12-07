import { useRef } from "react";
import { Button } from "@/components/shadcn/ui/button";
import { LogoutOfflineDialog } from "@/components/shell/LogoutOfflineDialog";
import { Icon } from "@/components/ui/Icon";
import { useLogout } from "@/hooks/useAuth";

export function LogoutButton() {
  const logout = useLogout();
  const trigger = useRef<HTMLButtonElement>(null);

  return (
    <>
      <Button
        ref={trigger}
        type="button"
        variant="outline"
        className="text-status-danger hover:text-status-danger"
        disabled={logout.isLoggingOut}
        onClick={() => void logout.requestLogout()}
      >
        <Icon name="logout" />
        退出登录
      </Button>
      <LogoutOfflineDialog logout={logout} finalFocusRef={trigger} />
    </>
  );
}
