import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { PartyPopperIcon } from "lucide-react";
import { Button } from "@/components/shadcn/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/shadcn/ui/dialog";
import { appVersion, type ReleaseNotes } from "@/utils/releaseNotes";

export default function WhatsNewDialogContent({
  open,
  notes,
  onClose,
  onAcknowledge,
}: {
  open: boolean;
  notes: ReleaseNotes | null;
  onClose: () => void;
  onAcknowledge: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <PartyPopperIcon className="size-5 text-primary" aria-hidden="true" />v
            {notes?.version ?? appVersion}
          </DialogTitle>
          <DialogDescription>
            {notes?.date ? `发布于 ${notes.date} · ` : ""}
            每个版本只在登录时提醒一次。点击「知道了」后不再提醒，也可以随时点击工作区顶栏的「YOAO」查看。
          </DialogDescription>
        </DialogHeader>
        {notes && notes.groups.length > 0 ? (
          <ScrollArea className="max-h-[55vh] space-y-5 overflow-y-auto pr-1">
            {notes.groups.map((group) => (
              <section key={group.key}>
                <h3 className="text-xs font-semibold tracking-wider text-muted-foreground uppercase">
                  {group.label}
                </h3>
                <ul className="mt-2 list-disc space-y-2 pl-5 marker:text-muted-foreground/70">
                  {group.items.map((item, index) => (
                    <li key={index} className="text-sm leading-relaxed">
                      {item}
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </ScrollArea>
        ) : (
          <p className="text-sm text-muted-foreground">
            本次更新内容整理中,可稍后在文档站查看完整更新日志。
          </p>
        )}
        <DialogFooter>
          <Button onClick={onAcknowledge}>知道了</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
