import { useId, useRef, useState, type FormEvent, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import {
  $isImageNode,
  activeEditor$,
  closeImageDialog$,
  imageDialogState$,
  imageUploadState$,
  openEditImageDialog$,
  readOnly$,
  saveImage$,
  useCellValue,
  usePublisher,
  type SaveImageParameters,
} from "@mdxeditor/editor";
import { $getNodeByKey, getNearestEditorFromDOMNode } from "lexical";
import { ImagePlus, Pencil, Trash2, X } from "lucide-react";
import { isAcceptedDocumentImageSource } from "./RichFormatting.js";

function ImageModalForm({
  initial,
  editing,
  onClose,
}: {
  initial: Omit<SaveImageParameters, "file">;
  editing: boolean;
  onClose: () => void;
}) {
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

  return createPortal(
    <div
      className="mm-modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div
        className="mm-modal-box"
        role="dialog"
        aria-modal="true"
        aria-label={editing ? "编辑图片" : "插入图片"}
      >
        <div className="mm-modal-head">
          <span>{editing ? "编辑图片" : "插入图片"}</span>
          <button type="button" className="icon-btn-sm" onClick={onClose} disabled={busy} title="关闭">
            <X size={14} />
          </button>
        </div>

        <form id={id} className="mm-modal-body" onSubmit={handleSubmit}>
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
              <span>选择本地图片</span>
            </button>
            <span className="vl-img-file-hint">
              {file?.[0]?.name ?? (embedded ? "已嵌入本地图片" : "支持 PNG / JPG / WebP / GIF，≤ 8 MB")}
            </span>
          </div>

          <label className="vl-field-group">
            <span>图片地址或项目相对路径</span>
            <input
              className="text-input"
              placeholder="https://... 或 ./assets/diagram.png"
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
            <span>替代文字（Alt）</span>
            <input
              className="text-input"
              placeholder="可选：图片说明文字"
              value={altText}
              disabled={busy}
              onChange={(e) => setAltText(e.target.value)}
            />
          </label>

          <label className="vl-field-group">
            <span>图片标题（Title）</span>
            <input
              className="text-input"
              placeholder="可选：悬浮提示标题"
              value={title}
              disabled={busy}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>

          {invalidAddress && (
            <div className="mm-modal-error">请输入有效的图片 URL（https://）或相对图片路径。</div>
          )}
          {upload === "error" && file?.length ? (
            <div className="mm-modal-error">图片未能读取，请选择 8 MB 以内的常见图片格式。</div>
          ) : null}
        </form>

        <div className="mm-modal-foot">
          <button type="button" className="btn-ghost" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button
            type="submit"
            form={id}
            className="btn-primary"
            disabled={busy || (!file?.length && !address)}
          >
            {busy ? "正在读取…" : "保存"}
          </button>
        </div>
      </div>
    </div>,
    document.body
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
    <div className="vl-block-hover-tools" role="toolbar" aria-label="图片操作">
      <button
        type="button"
        className="vl-block-tool-btn"
        title="编辑图片"
        onMouseDown={(e) => e.preventDefault()}
        onClick={handleEdit}
      >
        <Pencil size={13} />
      </button>
      <button
        type="button"
        className="vl-block-tool-btn danger"
        title="删除图片"
        onMouseDown={(e) => e.preventDefault()}
        onClick={handleRemove}
      >
        <Trash2 size={13} />
      </button>
    </div>
  );
}
