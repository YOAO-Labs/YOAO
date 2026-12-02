import {
  activeEditor$,
  cancelLinkEdit$,
  editorRootElementRef$,
  iconComponentFor$,
  linkDialogState$,
  onWindowChange$,
  readOnly$,
  removeLink$,
  switchFromPreviewToLinkEdit$,
  updateLink$,
  useCellValues,
  usePublisher,
  useTranslation,
  type EditLinkDialog,
  type PreviewLinkDialog,
} from "@mdxeditor/editor";
import {
  Autocomplete,
  AutocompleteContent,
  AutocompleteInput,
  AutocompleteItem,
  AutocompleteLabel,
  AutocompleteList,
} from "@ui-sdk/react/autocomplete";
import { Popover } from "radix-ui";
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type Ref,
} from "react";

import styles from "./MarkdownEditor.module.css";

export const MarkdownLinkSuggestions = createContext<readonly string[]>([]);

function LinkForm({
  state,
  addressRef,
}: {
  state: EditLinkDialog;
  addressRef: Ref<HTMLInputElement>;
}) {
  const t = useTranslation();
  const updateLink = usePublisher(updateLink$);
  const cancel = usePublisher(cancelLinkEdit$);
  const suggestions = useContext(MarkdownLinkSuggestions);
  const id = useId();
  const [url, setUrl] = useState(state.url);
  const [open, setOpen] = useState(false);

  const matches: string[] = [];
  const query = url.toLowerCase();
  for (const value of suggestions) {
    if (value.toLowerCase().includes(query)) matches.push(value);
    if (matches.length === 20) break;
  }

  return (
    <form
      className={styles.linkForm}
      onSubmit={(event) => {
        event.preventDefault();
        event.stopPropagation();
        const data = new FormData(event.currentTarget);
        updateLink({
          url,
          title: String(data.get("title") ?? ""),
          text: String(data.get("text") ?? ""),
        });
      }}
    >
      {suggestions.length > 0 ? (
        <Autocomplete
          filter={false}
          value={url}
          onValueChange={(next, details) => {
            setUrl(next);
            if (details.reason === "input-change") setOpen(true);
            else if (details.reason === "item-press") setOpen(false);
          }}
          open={open && matches.length > 0}
          onOpenChange={(nextOpen) => setOpen(nextOpen)}
        >
          <AutocompleteLabel htmlFor={id}>{t("createLink.url", "URL")}</AutocompleteLabel>
          <AutocompleteInput
            id={id}
            ref={addressRef}
            placeholder={t("createLink.urlPlaceholder", "Select or paste an URL")}
            autoComplete="off"
            onClick={() => setOpen(true)}
          />
          <AutocompleteContent className="z-popover" sideOffset={4}>
            <AutocompleteList className={styles.linkSuggestions}>
              {matches.map((value) => (
                <AutocompleteItem key={value} value={value}>
                  {value}
                </AutocompleteItem>
              ))}
            </AutocompleteList>
          </AutocompleteContent>
        </Autocomplete>
      ) : (
        <>
          <label id={`${id}-label`} htmlFor={id}>
            {t("createLink.url", "URL")}
          </label>
          <input
            id={id}
            ref={addressRef}
            value={url}
            placeholder={t("createLink.urlPlaceholder", "Select or paste an URL")}
            onChange={(event) => setUrl(event.target.value)}
          />
        </>
      )}
      {state.withAnchorText && (
        <label>
          {t("createLink.text", "Anchor text")}
          <input name="text" defaultValue={state.text} />
        </label>
      )}
      <label>
        {t("createLink.title", "Link title")}
        <input name="title" defaultValue={state.title} />
      </label>
      <div className={styles.linkActions}>
        <button type="submit" aria-label={t("createLink.saveTooltip", "Set URL")}>
          {t("dialogControls.save", "Save")}
        </button>
        <button type="button" onClick={() => cancel()}>
          {t("dialogControls.cancel", "Cancel")}
        </button>
      </div>
    </form>
  );
}

function LinkPreview({ state }: { state: PreviewLinkDialog }) {
  const t = useTranslation();
  const icon = useCellValues(iconComponentFor$)[0];
  const edit = usePublisher(switchFromPreviewToLinkEdit$);
  const remove = usePublisher(removeLink$);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);
  const external = state.url.startsWith("http");
  const openLabel = external
    ? t("linkPreview.open", "Open {{url}} in new window", { url: state.url })
    : state.url;
  const editLabel = t("linkPreview.edit", "Edit link URL");
  const copyLabel = t("linkPreview.copyToClipboard", "Copy to clipboard");
  const removeLabel = t("linkPreview.remove", "Remove link");

  return (
    <div className={styles.linkActions}>
      <a
        data-testid="link-dialog-preview"
        href={state.href ?? "about:blank"}
        title={openLabel}
        {...(external && { target: "_blank", rel: "noreferrer" })}
      >
        <span>{state.url}</span>
        {external && icon("open_in_new")}
      </a>
      <button type="button" title={editLabel} aria-label={editLabel} onClick={() => edit()}>
        {icon("edit")}
      </button>
      <button
        type="button"
        title={copyLabel}
        aria-label={copyLabel}
        onClick={async () => {
          await navigator.clipboard.writeText(state.url);
          window.clearTimeout(copyTimer.current);
          setCopied(true);
          copyTimer.current = window.setTimeout(() => setCopied(false), 1000);
        }}
      >
        {icon(copied ? "check" : "content_copy")}
      </button>
      <button type="button" title={removeLabel} aria-label={removeLabel} onClick={() => remove()}>
        {icon("link_off")}
      </button>
      <span role="status" className={copied ? styles.linkCopyStatus : "sr-only"}>
        {copied && t("linkPreview.copied", "Copied!")}
      </span>
    </div>
  );
}

export function MarkdownLinkDialog() {
  const [state, editor, portal, readOnly] = useCellValues(
    linkDialogState$,
    activeEditor$,
    editorRootElementRef$,
    readOnly$,
  );
  const t = useTranslation();
  const cancel = usePublisher(cancelLinkEdit$);
  const setState = usePublisher(linkDialogState$);
  const refresh = usePublisher(onWindowChange$);
  const contentRef = useRef<HTMLDivElement>(null);
  const addressRef = useRef<HTMLInputElement>(null);
  const preview = state.type === "preview";

  useEffect(() => {
    if (!preview || readOnly || !editor) return;
    const update = () => editor.getEditorState().read(() => refresh(true));
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [editor, preview, readOnly, refresh]);

  if (readOnly || state.type === "inactive" || !portal?.current) return <></>;
  const { top, left, width, height } = state.rectangle;
  const editMode = state.type === "edit";
  const dialogLabel =
    state.type === "preview"
      ? t("linkPreview.open", "Open link")
      : state.initialUrl
        ? t("linkPreview.edit", "Edit link")
        : t("toolbar.link", "Insert link");
  return (
    <Popover.Root open>
      <Popover.Anchor
        aria-hidden
        className={styles.linkAnchor}
        // eslint-disable-next-line no-restricted-syntax -- Selection geometry is only known in the browser.
        style={
          {
            "--link-anchor-top": `${top}px`,
            "--link-anchor-left": `${left}px`,
            "--link-anchor-width": `${width}px`,
            "--link-anchor-height": `${height}px`,
          } as CSSProperties
        }
      />
      <Popover.Portal container={portal.current}>
        <Popover.Content
          key={state.type}
          ref={contentRef}
          className={styles.linkPopover}
          aria-label={dialogLabel}
          sideOffset={5}
          updatePositionStrategy="always"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            if (editMode) addressRef.current?.focus();
          }}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            event.preventDefault();
            event.stopPropagation();
            if (event.isComposing) return;
            if (editMode) cancel();
            else {
              if (contentRef.current?.contains(document.activeElement)) editor?.focus();
              setState({ type: "inactive" });
            }
          }}
        >
          {state.type === "edit" ? (
            <LinkForm state={state} addressRef={addressRef} />
          ) : (
            <LinkPreview key={state.url} state={state} />
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
