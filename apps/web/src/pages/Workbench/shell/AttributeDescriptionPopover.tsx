import { useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Popover, PopoverContent, PopoverTrigger } from "@ui-sdk/react/popover";

export interface AttributeDescriptionPopoverProps {
  description: string;
  initialOpen?: boolean;
}

export default function AttributeDescriptionPopover({
  description,
  initialOpen = true,
}: AttributeDescriptionPopoverProps) {
  const [open, setOpen] = useState(initialOpen);

  return (
    <span
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      className="relative inline-flex"
    >
      <Popover open={open} onOpenChange={setOpen} modal={false}>
        <PopoverTrigger
          onClick={(e) => e.stopPropagation()}
          aria-label={`查看说明：${description.slice(0, 50)}`}
          className="inline-flex size-3.5 cursor-help appearance-none items-center justify-center rounded-full border border-border bg-muted p-0 text-micro font-semibold text-muted-foreground"
        >
          i
        </PopoverTrigger>
        <PopoverContent
          align="start"
          sideOffset={4}
          collisionPadding={8}
          initialFocus="none"
          aria-label="属性说明"
          className="z-workbench-modal min-w-[180px] max-w-[280px] rounded border border-border bg-card px-2.5 py-2 text-xs leading-normal text-foreground shadow-lg outline-none [pointer-events:auto]"
        >
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            components={{
              a: ({ href, children }) => (
                <a
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-foreground underline decoration-border-strong underline-offset-2 hover:decoration-foreground"
                >
                  {children}
                </a>
              ),
              p: ({ children }) => <p className="mb-1.5">{children}</p>,
              ul: ({ children }) => <ul className="mb-1.5 pl-4">{children}</ul>,
              ol: ({ children }) => <ol className="mb-1.5 pl-4">{children}</ol>,
              code: ({ children }) => (
                <code className="rounded-[3px] border border-border bg-muted px-1 py-px font-mono text-xs text-muted-foreground">
                  {children}
                </code>
              ),
              strong: ({ children }) => (
                <strong className="font-semibold text-foreground">{children}</strong>
              ),
              em: ({ children }) => <em className="text-muted-foreground">{children}</em>,
              li: ({ children }) => <li className="mb-0.5">{children}</li>,
            }}
          >
            {description}
          </ReactMarkdown>
        </PopoverContent>
      </Popover>
    </span>
  );
}
