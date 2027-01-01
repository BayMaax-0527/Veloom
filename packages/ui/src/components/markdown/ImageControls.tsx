import {
  $isImageNode,
  activeEditor$,
  closeImageDialog$,
  imageDialogState$,
  imageUploadState$,
  openEditImageDialog$,
  readOnly$,
  type SaveImageParameters,
  saveImage$,
  useCellValue,
  usePublisher,
} from "@mdxeditor/editor";
import { $getNodeByKey, getNearestEditorFromDOMNode } from "lexical";
import { ImagePlus, Pencil, Trash2 } from "lucide-react";
import { type FormEvent, type MouseEvent, useId, useRef, useState } from "react";
import { isImeComposing } from "../../app/ImeGuard.js";
import { useT } from "../../app/UseLocale.js";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../primitives/Dialog.js";
import { isAcceptedDocumentImageSource } from "./RichFormattingPure.js";

function ImageModalForm({
  initial,
  editing,
  onClose,
}: {
  initial: Omit<SaveImageParameters, "file">;
  editing: boolean;
  onClose: () => void;
}) {
  const { t } = useT();
  const id = useId();
  const pickerRef = useRef<HTMLInputElement | null>(null);
  const embedded = initial.src?.startsWith("data:image/") ? initial.src : "";
  const [source, setSource] = useState(embedded ? "" : (initial.src ?? ""));
  const [file, setFile] = useState<FileList>();
  const [altText, setAltText] = useState(initial.altText ?? "");
  const [title, setTitle] = useState(initial.title ?? "");
  const [invalidAddress, setInvalidAddress] = useState(false);

  const upload = useCellValue(imageUploadState$);
  const save = usePublisher(saveImage$);
  const busy = upload === "uploading";
  const address = source.trim() || embedded;

  function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    e.stopPropagation();
    if (busy || (!file?.length && !address)) return;
    if (!file?.length && !isAcceptedDocumentImageSource(address)) {
      setInvalidAddress(true);
      return;
    }
    setInvalidAddress(false);
    save({
      src: address,
      file,
      altText,
      title: title || undefined,
      width: initial.width,
      height: initial.height,
    });
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent
        size="sm"
        aria-modal="true"
        aria-describedby={undefined}
        onEscapeKeyDown={(e) => {
          if (busy || isImeComposing(e)) e.preventDefault();
        }}
        onInteractOutside={(e) => {
          if (busy) e.preventDefault();
        }}
      >
        <DialogHeader showClose={!busy} closeLabel={t("mr.common.close")}>
          <DialogTitle>{editing ? t("mr.image.edit") : t("mr.insert.image")}</DialogTitle>
        </DialogHeader>

        <DialogBody>
          <form
            id={id}
            className="mm-modal-body"
            style={{ padding: 0 }}
            onSubmit={handleSubmit}
            onKeyDown={(e) => {
              if (e.key === "Enter" && isImeComposing(e)) {
                e.preventDefault();
              }
            }}
          >
            <div className="vl-img-file-row">
              <input
                ref={pickerRef}
                type="file"
                hidden
                accept="image/png,image/jpeg,image/webp,image/gif,image/bmp"
                onChange={(e) => {
                  if (!e.currentTarget.files?.length) return;
                  setFile(e.currentTarget.files);
                  setSource("");
                  setInvalidAddress(false);
                }}
              />
              <button
                type="button"
                className="btn-ghost mm-tool-btn"
                disabled={busy}
                onClick={() => pickerRef.current?.click()}
              >
                <ImagePlus size={13} />
                <span>{t("mr.image.chooseLocal")}</span>
              </button>
              <span className="vl-img-file-hint">
                {file?.[0]?.name ?? (embedded ? t("mr.image.embeddedHint") : t("mr.image.formatHint"))}
              </span>
            </div>

            <label className="vl-field-group">
              <span>{t("mr.image.srcLabel")}</span>
              <input
                className="text-input"
                placeholder={t("mr.image.srcPlaceholder")}
                value={source}
                disabled={busy}
                autoFocus
                onChange={(e) => {
                  setSource(e.target.value);
                  setFile(undefined);
                  setInvalidAddress(false);
                  if (pickerRef.current) pickerRef.current.value = "";
                }}
              />
            </label>

            <label className="vl-field-group">
              <span>{t("mr.image.altLabel")}</span>
              <input
                className="text-input"
                placeholder={t("mr.image.altPlaceholder")}
                value={altText}
                disabled={busy}
                onChange={(e) => setAltText(e.target.value)}
              />
            </label>

            <label className="vl-field-group">
              <span>{t("mr.image.titleLabel")}</span>
              <input
                className="text-input"
                placeholder={t("mr.image.titlePlaceholder")}
                value={title}
                disabled={busy}
                onChange={(e) => setTitle(e.target.value)}
              />
            </label>

            {invalidAddress && (
              <div className="mm-modal-error" role="alert">
                {t("mr.image.invalidSrc")}
              </div>
            )}
            {upload === "error" && file?.length ? (
              <div className="mm-modal-error" role="alert">
                {t("mr.image.uploadError")}
              </div>
            ) : null}
          </form>
        </DialogBody>

        <DialogFooter>
          <button type="button" className="btn-ghost" onClick={onClose} disabled={busy}>
            {t("mr.common.cancel")}
          </button>
          <button
            type="submit"
            form={id}
            className="btn-primary"
            disabled={busy || (!file?.length && !address)}
          >
            {busy ? t("mr.image.reading") : t("mr.common.save")}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function VeloomImageDialog() {
  const dialog = useCellValue(imageDialogState$);
  const close = usePublisher(closeImageDialog$);
  if (dialog.type === "inactive") return null;
  return dialog.type === "editing" ? (
    <ImageModalForm key={dialog.nodeKey} initial={dialog.initialValues} editing onClose={close} />
  ) : (
    <ImageModalForm key="new" initial={{}} editing={false} onClose={close} />
  );
}

export function VeloomImageTools({
  nodeKey,
  imageSource,
  initialImagePath,
  alt,
  title,
  width,
  height,
}: {
  nodeKey: string;
  imageSource: string;
  initialImagePath: string | null;
  alt?: string;
  title?: string;
  width?: number | "inherit";
  height?: number | "inherit";
}) {
  const { t } = useT();
  const readOnly = useCellValue(readOnly$);
  const openEdit = usePublisher(openEditImageDialog$);
  const activate = usePublisher(activeEditor$);
  if (readOnly) return null;

  function handleEdit(e: MouseEvent<HTMLButtonElement>) {
    e.stopPropagation();
    const editor = getNearestEditorFromDOMNode(e.currentTarget);
    if (!editor?.isEditable()) return;
    activate(editor);
    openEdit({
      nodeKey,
      initialValues: {
        src: initialImagePath ?? imageSource,
        title,
        altText: alt,
        width: typeof width === "number" ? Math.round(width) : undefined,
        height: typeof height === "number" ? Math.round(height) : undefined,
      },
    });
  }

  function handleRemove(e: MouseEvent<HTMLButtonElement>) {
    e.stopPropagation();
    const editor = getNearestEditorFromDOMNode(e.currentTarget);
    if (!editor?.isEditable()) return;
    editor.update(() => {
      const node = $getNodeByKey(nodeKey);
      if ($isImageNode(node)) node.remove();
    });
  }

  return (
    <div className="vl-block-hover-tools" role="toolbar" aria-label={t("mr.image.actionsAria")}>
      <button
        type="button"
        className="vl-block-tool-btn"
        title={t("mr.image.edit")}
        aria-label={t("mr.image.edit")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={handleEdit}
      >
        <Pencil size={13} />
      </button>
      <button
        type="button"
        className="vl-block-tool-btn danger"
        title={t("mr.image.delete")}
        aria-label={t("mr.image.delete")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={handleRemove}
      >
        <Trash2 size={13} />
      </button>
    </div>
  );
}
