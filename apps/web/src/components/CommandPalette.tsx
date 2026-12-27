import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { useMemo, useRef, useState } from "react";
import {
  Command,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandList,
  CommandStatus,
} from "@ui-sdk/react/command";
import { useNavigate } from "react-router-dom";
import { Avatar } from "@/components/ui/Avatar";
import { Badge } from "@/components/ui/Badge";
import { Modal } from "@/components/ui/Modal";
import { useGlobalSearch } from "@/hooks/useGlobalSearch";
import { usePermissions } from "@/hooks/usePermissions";
import styles from "./CommandPalette.module.css";

interface Props {
  opener: HTMLElement;
  onClose: () => void;
}

export function CommandPalette({ opener, onClose }: Props) {
  const navigate = useNavigate();
  const { isPersonal } = usePermissions();
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(true);
  const [query, setQuery] = useState("");
  const { data, isLoading } = useGlobalSearch(open ? query : "");
  const requestClose = () => setOpen(false);
  const searchLabel = isPersonal ? "搜索项目、任务、数据集" : "搜索项目、任务、数据集、成员";
  const groups = useMemo(
    () => [
      {
        label: "项目",
        rows: data.projects.map((p) => ({
          href: `/projects/${p.id}`,
          name: p.name,
          detail: `${p.display_id} · ${p.type_label}`,
        })),
      },
      {
        label: "任务",
        rows: data.tasks.map((t) => ({
          href: `/projects/${t.project_id}/annotate?task=${t.id}`,
          name: t.file_name,
          detail: `${t.display_id} · ${t.project_name}`,
        })),
      },
      {
        label: "数据集",
        rows: data.datasets.map((d) => ({
          href: `/datasets/${d.id}`,
          name: d.name,
          detail: d.data_type,
        })),
      },
      ...(isPersonal
        ? []
        : [
            {
              label: "成员",
              avatar: true,
              rows: data.members.map((m) => ({
                href: `/users?focus=${m.id}`,
                name: m.name,
                detail: `${m.role} · ${m.email}`,
              })),
            },
          ]),
    ],
    [data, isPersonal],
  );

  return (
    <Modal
      open={open}
      surfaceRole="palette"
      onClose={requestClose}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
      title="全局搜索"
      initialFocusRef={inputRef}
      returnFocusRef={{ current: opener }}
      stopEscapePropagation
      footer={
        <div className={styles.footer}>
          <span>↑↓ 选择 · ↵ 跳转</span>
          <span>Esc 关闭</span>
        </div>
      }
    >
      <Command
        filter={false}
        loop={false}
        status={isLoading ? "loading" : "idle"}
        onQueryChange={(text, { composing, reason }) => {
          if (composing) return;
          if (reason === "escape-key") requestClose();
          else setQuery(text);
        }}
        onAction={(href) => {
          onClose();
          navigate(href);
        }}
      >
        <CommandInput
          ref={inputRef}
          aria-label={searchLabel}
          placeholder={`${searchLabel}…`}
          className={styles.input}
        />
        <CommandStatus>
          {({ count }) =>
            count > 0 ? (
              <span className="sr-only">找到 {count} 个结果</span>
            ) : (
              <div className={styles.empty}>
                {!query.trim() ? "开始输入以搜索" : isLoading ? "搜索中…" : "没有找到结果"}
              </div>
            )
          }
        </CommandStatus>
        <CommandList render={<ScrollArea />} aria-label="搜索结果" className={styles.results}>
          {groups.map(({ label, rows, avatar }) =>
            rows.length > 0 ? (
              <CommandGroup key={label}>
                <CommandGroupLabel className={styles.groupLabel}>
                  {label} ({rows.length})
                </CommandGroupLabel>
                {rows.map(({ href, name, detail }) => (
                  <CommandItem key={href} value={href} label={name} className={styles.result}>
                    <span aria-hidden="true" className={styles.kindBadge}>
                      {avatar ? (
                        <Avatar size="sm" initial={(name || "?").slice(0, 1).toUpperCase()} />
                      ) : (
                        <Badge variant="outline">{label}</Badge>
                      )}
                    </span>
                    <span className={styles.itemText}>
                      <span className={styles.itemLabel}>{name}</span>
                      <span className={styles.itemSublabel}>{detail}</span>
                    </span>
                  </CommandItem>
                ))}
              </CommandGroup>
            ) : null,
          )}
        </CommandList>
      </Command>
    </Modal>
  );
}
