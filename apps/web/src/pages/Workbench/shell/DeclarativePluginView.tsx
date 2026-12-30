import { Component, useState, type ErrorInfo, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { ChevronDown, ChevronRight } from "lucide-react";
import type {
  PluginUiActionV1,
  PluginUiNodeV1,
  PluginUiViewV1,
  UiActionBarNodeV1,
  UiAlertNodeV1,
  UiFormNodeV1,
  UiKvListNodeV1,
  UiMarkdownNodeV1,
  UiMetricRowNodeV1,
  UiSectionNodeV1,
  UiTableNodeV1,
} from "../../../api/pluginUi";
import { Button } from "../../../components/ui/Button";
import {
  SchemaForm,
  deriveDefaults,
  missingRequiredFields,
  toJsonSchemaObject,
} from "../components/SchemaForm";

const TONE_TEXT_CLASS: Record<string, string> = {
  neutral: "text-foreground",
  info: "text-status-info",
  positive: "text-status-positive",
  caution: "text-status-caution",
  danger: "text-status-danger",
};

const ALERT_TONE_CLASS: Record<string, string> = {
  info: "bg-status-info-soft text-status-info",
  positive: "bg-status-positive-soft text-status-positive",
  caution: "bg-status-caution-soft text-status-caution",
  danger: "bg-status-danger-soft text-status-danger",
};

const DISALLOWED_MARKDOWN_ELEMENTS = [
  "img",
  "script",
  "iframe",
  "object",
  "embed",
  "style",
  "form",
  "input",
  "textarea",
  "button",
];

function safeMarkdownUrl(url: string): string {
  const transformed = defaultUrlTransform(url);
  if (!transformed) return "";
  if (
    transformed.startsWith("https://") ||
    transformed.startsWith("http://") ||
    transformed.startsWith("mailto:") ||
    transformed.startsWith("#")
  ) {
    return transformed;
  }
  return "";
}

function formatScalarCell(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "boolean") return value ? "是" : "否";
  return String(value);
}

interface DeclarativePluginViewProps {
  view: PluginUiViewV1;
  sessionKey: string;
  disabled?: boolean;
  onExecuteAction: (action: PluginUiActionV1) => void;
  onInvokeRpc: (method: string, input: Record<string, unknown>) => void;
}

function ActionButton({
  action,
  disabled,
  onExecuteAction,
}: {
  action: PluginUiActionV1;
  disabled?: boolean;
  onExecuteAction: (action: PluginUiActionV1) => void;
}) {
  const variant =
    action.kind === "invoke_rpc" && action.style === "primary"
      ? "primary"
      : action.kind === "invoke_rpc" && action.style === "ghost"
        ? "ghost"
        : "default";

  return (
    <Button
      type="button"
      size="xs"
      variant={variant}
      disabled={disabled}
      onClick={() => onExecuteAction(action)}
    >
      {action.label}
    </Button>
  );
}

function MetricRowView({ node }: { node: UiMetricRowNodeV1 }) {
  return (
    <div
      data-plugin-node="metric_row"
      className="grid grid-cols-2 gap-x-3 gap-y-2 border-b border-border pb-2.5"
    >
      {node.items.map((item, idx) => (
        <div key={`${item.label}-${idx}`} className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate text-xs text-muted-foreground">{item.label}</span>
          <span
            className={`font-sans text-sm font-semibold tabular-nums ${
              TONE_TEXT_CLASS[item.tone ?? "neutral"] ?? "text-foreground"
            }`}
          >
            {item.value}
            {item.unit ? (
              <span className="ml-0.5 text-xs font-normal text-muted-foreground">{item.unit}</span>
            ) : null}
          </span>
        </div>
      ))}
    </div>
  );
}

function KvListView({ node }: { node: UiKvListNodeV1 }) {
  return (
    <div data-plugin-node="kv_list" className="flex flex-col gap-1.5">
      {node.title ? (
        <div className="text-xs font-semibold text-foreground">{node.title}</div>
      ) : null}
      <dl className="m-0 flex flex-col divide-y divide-border text-xs">
        {node.items.map((item, idx) => (
          <div
            key={`${item.key}-${idx}`}
            className="flex items-baseline justify-between gap-2 py-1"
          >
            <dt className="shrink-0 text-muted-foreground">{item.key}</dt>
            <dd
              className={`m-0 min-w-0 break-all text-right ${
                item.mono ? "font-mono" : "font-sans tabular-nums"
              } ${TONE_TEXT_CLASS[item.tone ?? "neutral"] ?? "text-foreground"}`}
            >
              {formatScalarCell(item.value)}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function TableView({
  node,
  disabled,
  onExecuteAction,
}: {
  node: UiTableNodeV1;
  disabled?: boolean;
  onExecuteAction: (action: PluginUiActionV1) => void;
}) {
  const rows = node.rows ?? [];
  const hasActions = rows.some((row) => row.action != null);

  return (
    <div data-plugin-node="table" className="flex flex-col gap-1.5">
      {node.title ? (
        <div className="text-xs font-semibold text-foreground">{node.title}</div>
      ) : null}
      {rows.length === 0 ? (
        <div className="py-2 text-xs text-muted-foreground">{node.empty_text ?? "暂无记录"}</div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-border text-muted-foreground">
                {node.columns.map((col) => (
                  <th
                    key={col.key}
                    scope="col"
                    className={`py-1.5 pr-3 font-medium ${
                      col.align === "right"
                        ? "text-right"
                        : col.align === "center"
                          ? "text-center"
                          : "text-left"
                    }`}
                  >
                    {col.label}
                  </th>
                ))}
                {hasActions ? (
                  <th scope="col" className="py-1.5 text-right font-medium">
                    操作
                  </th>
                ) : null}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {rows.map((row) => (
                <tr key={row.id} className="hover:bg-hover/50">
                  {node.columns.map((col) => {
                    const cellValue = row.cells[col.key];
                    return (
                      <td
                        key={col.key}
                        className={`py-1.5 pr-3 align-middle ${
                          col.mono ? "font-mono" : "font-sans tabular-nums"
                        } ${
                          col.align === "right"
                            ? "text-right"
                            : col.align === "center"
                              ? "text-center"
                              : "text-left"
                        } ${TONE_TEXT_CLASS[row.tone ?? "neutral"] ?? "text-foreground"}`}
                      >
                        {formatScalarCell(cellValue)}
                      </td>
                    );
                  })}
                  {hasActions ? (
                    <td className="py-1.5 text-right align-middle">
                      {row.action ? (
                        <ActionButton
                          action={row.action as PluginUiActionV1}
                          disabled={disabled}
                          onExecuteAction={onExecuteAction}
                        />
                      ) : null}
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export function PluginFormView({
  node,
  proposal = false,
  disabled,
  onInvokeRpc,
}: {
  node: Pick<UiFormNodeV1, "method" | "schema" | "submit_label" | "initial_values" | "title">;
  proposal?: boolean;
  disabled?: boolean;
  onInvokeRpc: (method: string, input: Record<string, unknown>) => void;
}) {
  const schema = toJsonSchemaObject(node.schema);
  const [formValue, setFormValue] = useState<Record<string, unknown>>(() => ({
    ...deriveDefaults(schema),
    ...(node.initial_values ?? {}),
  }));
  const [validationError, setValidationError] = useState<string | null>(null);

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (disabled) return;
    const invalid = event.currentTarget.querySelector<HTMLTextAreaElement>(
      'textarea:enabled[aria-invalid="true"]',
    );
    if (invalid) {
      setValidationError(null);
      invalid.focus();
      return;
    }
    const missing = missingRequiredFields(schema, formValue);
    if (missing.length > 0) {
      setValidationError(`请先填写必填项：${missing.join("、")}`);
      return;
    }
    setValidationError(null);
    onInvokeRpc(node.method, formValue);
  };

  return (
    <form
      data-plugin-node="form"
      noValidate
      onSubmit={handleSubmit}
      className="flex flex-col gap-2"
    >
      {node.title ? (
        <div className="text-xs font-semibold text-foreground">{node.title}</div>
      ) : null}
      {schema?.properties && Object.keys(schema.properties).length > 0 ? (
        <SchemaForm
          schema={schema}
          value={formValue}
          onChange={(next) => {
            setValidationError(null);
            setFormValue(next);
          }}
          disabled={disabled}
          columns={1}
          descriptionMode="inline"
        />
      ) : null}
      {validationError ? (
        <div role="alert" className="text-xs text-status-danger">
          {validationError}
        </div>
      ) : null}
      <div className="flex justify-end">
        <Button
          type="submit"
          size="xs"
          variant={proposal ? "default" : "primary"}
          className={proposal ? "w-full min-w-0" : undefined}
          data-testid={proposal ? `plugin-proposal-trigger-${node.method}` : undefined}
          disabled={disabled}
        >
          <span className="truncate" title={node.submit_label}>
            {node.submit_label}
          </span>
        </Button>
      </div>
    </form>
  );
}

function ActionBarView({
  node,
  disabled,
  onExecuteAction,
}: {
  node: UiActionBarNodeV1;
  disabled?: boolean;
  onExecuteAction: (action: PluginUiActionV1) => void;
}) {
  return (
    <div data-plugin-node="action_bar" className="flex flex-wrap items-center gap-1.5">
      {node.actions.map((action, idx) => (
        <ActionButton
          key={`${action.kind}-${action.label}-${idx}`}
          action={action as PluginUiActionV1}
          disabled={disabled}
          onExecuteAction={onExecuteAction}
        />
      ))}
    </div>
  );
}

function AlertView({ node }: { node: UiAlertNodeV1 }) {
  const tone = node.tone ?? "info";
  return (
    <div
      data-plugin-node="alert"
      role={tone === "danger" ? "alert" : "status"}
      className={`flex flex-col gap-0.5 rounded-md px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs ${
        ALERT_TONE_CLASS[tone] ?? ALERT_TONE_CLASS.info
      }`}
    >
      <span className="font-medium">{node.title}</span>
      {node.message ? <span className="whitespace-pre-wrap">{node.message}</span> : null}
    </div>
  );
}

function MarkdownNodeView({ node }: { node: UiMarkdownNodeV1 }) {
  return (
    <div
      data-plugin-node="markdown"
      className="flex flex-col gap-1.5 text-xs leading-relaxed text-foreground [&_a]:text-status-info [&_a]:underline [&_code]:rounded-sm [&_code]:bg-muted [&_code]:px-1 [&_code]:font-mono [&_ol]:m-0 [&_ol]:list-decimal [&_ol]:pl-4 [&_p]:m-0 [&_pre]:overflow-x-auto [&_pre]:rounded-sm [&_pre]:bg-muted [&_pre]:p-2 [&_pre]:font-mono [&_ul]:m-0 [&_ul]:list-disc [&_ul]:pl-4"
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        disallowedElements={DISALLOWED_MARKDOWN_ELEMENTS}
        urlTransform={safeMarkdownUrl}
        components={{
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noopener noreferrer">
              {children}
            </a>
          ),
        }}
      >
        {node.content}
      </ReactMarkdown>
    </div>
  );
}

function SectionNodeView({
  node,
  sessionKey,
  nodePath,
  disabled,
  onExecuteAction,
  onInvokeRpc,
}: {
  node: UiSectionNodeV1;
  sessionKey: string;
  nodePath: string;
  disabled?: boolean;
  onExecuteAction: (action: PluginUiActionV1) => void;
  onInvokeRpc: (method: string, input: Record<string, unknown>) => void;
}) {
  const [open, setOpen] = useState(node.default_open ?? true);
  const isCollapsible = Boolean(node.collapsible);

  return (
    <section
      data-plugin-node="section"
      className="flex flex-col gap-2 border-t border-border pt-2.5 first:border-t-0 first:pt-0"
    >
      <div className="flex flex-col gap-0.5">
        {isCollapsible ? (
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((prev) => !prev)}
            className="flex h-(--sc-ctrl-h-xs) items-center gap-1 rounded-sm text-left text-xs leading-none font-semibold text-foreground hover:text-foreground/80 focus-visible:outline-2 focus-visible:outline-ring"
          >
            {open ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
            <span>{node.title}</span>
          </button>
        ) : (
          <h4 className="m-0 text-xs font-semibold text-foreground">{node.title}</h4>
        )}
        {node.description ? (
          <p className="m-0 text-xs text-muted-foreground">{node.description}</p>
        ) : null}
      </div>
      {!isCollapsible || open ? (
        <div className="flex flex-col gap-2.5">
          {node.children.map((child, idx) => (
            <RenderNode
              key={`${nodePath}.${idx}.${child.type}`}
              node={child}
              sessionKey={sessionKey}
              nodePath={`${nodePath}.${idx}`}
              disabled={disabled}
              onExecuteAction={onExecuteAction}
              onInvokeRpc={onInvokeRpc}
            />
          ))}
        </div>
      ) : null}
    </section>
  );
}

function RenderNode({
  node,
  sessionKey,
  nodePath,
  disabled,
  onExecuteAction,
  onInvokeRpc,
}: {
  node: PluginUiNodeV1;
  sessionKey: string;
  nodePath: string;
  disabled?: boolean;
  onExecuteAction: (action: PluginUiActionV1) => void;
  onInvokeRpc: (method: string, input: Record<string, unknown>) => void;
}) {
  switch (node.type) {
    case "section":
      return (
        <SectionNodeView
          node={node}
          sessionKey={sessionKey}
          nodePath={nodePath}
          disabled={disabled}
          onExecuteAction={onExecuteAction}
          onInvokeRpc={onInvokeRpc}
        />
      );
    case "metric_row":
      return <MetricRowView node={node} />;
    case "kv_list":
      return <KvListView node={node} />;
    case "table":
      return <TableView node={node} disabled={disabled} onExecuteAction={onExecuteAction} />;
    case "form":
      return (
        <PluginFormView
          key={`${sessionKey}:${nodePath}:${node.method}`}
          node={node}
          disabled={disabled}
          onInvokeRpc={onInvokeRpc}
        />
      );
    case "action_bar":
      return <ActionBarView node={node} disabled={disabled} onExecuteAction={onExecuteAction} />;
    case "alert":
      return <AlertView node={node} />;
    case "markdown":
      return <MarkdownNodeView node={node} />;
  }
}

export function DeclarativePluginView({
  view,
  sessionKey,
  disabled,
  onExecuteAction,
  onInvokeRpc,
}: DeclarativePluginViewProps) {
  return (
    <div data-testid="declarative-plugin-view" className="flex flex-col gap-3">
      {view.title || view.summary ? (
        <div className="flex flex-col gap-0.5">
          {view.title ? (
            <h3 className="m-0 text-sm font-semibold text-foreground">{view.title}</h3>
          ) : null}
          {view.summary ? (
            <p className="m-0 text-xs text-muted-foreground">{view.summary}</p>
          ) : null}
        </div>
      ) : null}
      {view.nodes.map((node, idx) => (
        <RenderNode
          key={`${sessionKey}:root.${idx}.${node.type}`}
          node={node}
          sessionKey={sessionKey}
          nodePath={`root.${idx}`}
          disabled={disabled}
          onExecuteAction={onExecuteAction}
          onInvokeRpc={onInvokeRpc}
        />
      ))}
    </div>
  );
}

interface ErrorBoundaryProps {
  resetKey: string;
  onRetry: () => void;
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class PluginViewErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, message: "" };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      message: error.message || "渲染插件视图时出现异常。",
    };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo): void {}

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.setState({ hasError: false, message: "" });
    }
  }

  render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div
          role="alert"
          data-testid="plugin-view-render-error"
          className="flex flex-col gap-2 rounded-md bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
        >
          <span className="font-medium">插件视图渲染失败（不影响其他面板与画布）</span>
          <span>{this.state.message}</span>
          <div>
            <Button
              type="button"
              size="xs"
              variant="default"
              onClick={() => {
                this.setState({ hasError: false, message: "" });
                this.props.onRetry();
              }}
            >
              重新加载
            </Button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
