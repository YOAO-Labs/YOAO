import { useRef } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/shadcn/ui/alert-dialog";
import { Button } from "@/components/shadcn/ui/button";
import { CopyableError } from "@/components/ui/CopyableError";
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
      <AlertDialog
        open={logout.prompt !== null}
        onOpenChange={(open) => {
          if (!open) logout.cancelLogout();
        }}
      >
        <AlertDialogContent data-testid="logout-offline-prompt" finalFocus={() => trigger.current}>
          <AlertDialogHeader>
            <AlertDialogTitle>退出前处理离线操作</AlertDialogTitle>
            <AlertDialogDescription>
              {logout.prompt?.pendingCount == null
                ? "暂时无法确认本机待同步记录。"
                : `当前账号还有 ${logout.prompt.pendingCount} 条待同步操作。`}
              请选择如何处理；保留本机记录不会删除这些操作，重新登录当前账号后仍可继续同步。
            </AlertDialogDescription>
          </AlertDialogHeader>
          {logout.syncError && (
            <div
              role="alert"
              data-testid="logout-sync-error"
              className="rounded-md border border-status-danger/30 bg-status-danger-soft px-3 py-2 text-sm text-status-danger"
            >
              <CopyableError message={logout.syncError} />
            </div>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={logout.isLoggingOut}>继续使用</AlertDialogCancel>
            <AlertDialogAction
              variant="outline"
              disabled={logout.isLoggingOut}
              data-testid="logout-keep-queue"
              onClick={(event) => {
                event.preventDefault();
                void logout.confirmLogout("keep");
              }}
            >
              保留记录并退出
            </AlertDialogAction>
            <AlertDialogAction
              disabled={logout.isLoggingOut}
              data-testid="logout-sync-queue"
              onClick={(event) => {
                event.preventDefault();
                void logout.confirmLogout("sync");
              }}
            >
              {logout.isLoggingOut ? "处理中…" : "同步并退出"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
