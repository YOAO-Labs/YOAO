import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@ui-sdk/react/alert-dialog";
import { Icon } from "@/components/ui/Icon";
import styles from "./ConflictModal.module.css";

export interface ConflictModalContentProps {
  open: boolean;
  onReload: () => void;
  onOverwrite: () => void;
  onClose: () => void;
}

export default function ConflictModalContent({
  open,
  onReload,
  onOverwrite,
  onClose,
}: ConflictModalContentProps) {
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <AlertDialogBackdrop className={styles.backdrop} />
      <AlertDialogContent className={styles.modal}>
        <div className={styles.header}>
          <Icon name="warning" size={20} className={styles.warningIcon} />
          <AlertDialogTitle className={styles.title}>编辑冲突</AlertDialogTitle>
        </div>
        <AlertDialogDescription className={styles.description}>
          该标注已被其他用户修改。你可以重载以获取最新数据，或强制覆盖对方的修改。
        </AlertDialogDescription>
        <div className={styles.actions}>
          <AlertDialogClose className={`${styles.button} ${styles.cancelButton}`}>
            取消
          </AlertDialogClose>
          <button
            type="button"
            onClick={onOverwrite}
            className={`${styles.button} ${styles.overwriteButton}`}
          >
            强制覆盖
          </button>
          <button
            type="button"
            onClick={onReload}
            className={`${styles.button} ${styles.reloadButton}`}
          >
            重载（放弃本地）
          </button>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}
