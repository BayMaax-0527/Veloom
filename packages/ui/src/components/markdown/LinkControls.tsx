import {
  activeEditor$,
  cancelLinkEdit$,
  type EditLinkDialog,
  linkDialogState$,
  onWindowChange$,
  type PreviewLinkDialog,
  removeLink$,
  switchFromPreviewToLinkEdit$,
  updateLink$,
  useCellValues,
  usePublisher,
} from "@mdxeditor/editor";
import { Check, Copy, ExternalLink, Pencil, Unlink } from "lucide-react";
import React, { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "../../app/UseLocale.js";
import { isSafeDocumentUrl } from "./RichFormattingPure.js";

export interface LinkActionsCallbacks {
  onOpenWebUrl?: (url: string) => void;
  onOpenLocalFile?: (filePath: string) => void;
}

function LinkEditForm({ link, onClose }: { link: EditLinkDialog; onClose: () => void }) {
  const { t } = useT();
  const [url, setUrl] = useState(link.url);
  const [text, setText] = useState(link.text);
  const [invalid, setInvalid] = useState(false);
  const update = usePublisher(updateLink$);

  function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    e.stopPropagation();
    const cleaned = url.trim();
    if (!isSafeDocumentUrl(cleaned)) {
      setInvalid(true);
      return;
    }
    update({
      url: cleaned,
      title: link.title,
      text: link.withAnchorText ? text : undefined,
    });
  }

  return (
    <form className="vl-link-form" onSubmit={handleSubmit}>
      <label className="vl-field-group">
        <span>{t("mr.link.urlLabel")}</span>
        <input
          className="text-input"
          value={url}
          placeholder={t("mr.link.urlPlaceholder")}
          autoFocus
          onChange={(e) => {
            setUrl(e.target.value);
            setInvalid(false);
          }}
        />
      </label>
      {link.withAnchorText && (
        <label className="vl-field-group">
          <span>{t("mr.link.textLabel")}</span>
          <input
            className="text-input"
            value={text}
            placeholder={t("mr.link.textPlaceholder")}
            onChange={(e) => setText(e.target.value)}
          />
        </label>
      )}
      {invalid && (
        <div className="mm-modal-error" role="alert">
          {t("mr.link.invalidUrl")}
        </div>
      )}
      <div className="vl-link-form-actions">
        <button type="button" className="btn-ghost mm-tool-btn" onClick={onClose}>
          {t("mr.common.cancel")}
        </button>
        <button type="submit" className="btn-primary mm-tool-btn" disabled={!url.trim()}>
          {t("mr.common.save")}
        </button>
      </div>
    </form>
  );
}

function LinkPreviewStrip({
  link,
  callbacks,
  onClose,
}: {
  link: PreviewLinkDialog;
  callbacks?: LinkActionsCallbacks;
  onClose: () => void;
}) {
  const { t } = useT();
  const [copied, setCopied] = useState(false);
  const mountedRef = useRef(true);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const edit = usePublisher(switchFromPreviewToLinkEdit$);
  const remove = usePublisher(removeLink$);
  const rawUrl = link.url || link.href || "";
  const safe = isSafeDocumentUrl(rawUrl);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  function handleOpen(e: React.MouseEvent) {
    if (!safe) return;
    if (callbacks?.onOpenLocalFile) {
      if (rawUrl.startsWith("file://")) {
        e.preventDefault();
        try {
          const clean = decodeURIComponent(rawUrl.replace(/^file:\/\//, "").split("#")[0]);
          callbacks.onOpenLocalFile(clean);
          onClose();
        } catch {
          // ignore
        }
        return;
      }
      if (/^(?:\/|\.\.?\/)/.test(rawUrl)) {
        e.preventDefault();
        try {
          const clean = decodeURIComponent(rawUrl.split(/[?#]/)[0]);
          callbacks.onOpenLocalFile(clean);
          onClose();
        } catch {
          // ignore
        }
        return;
      }
    }
    if (/^https?:\/\//i.test(rawUrl) && callbacks?.onOpenWebUrl) {
      e.preventDefault();
      callbacks.onOpenWebUrl(rawUrl);
      onClose();
    }
  }

  function handleCopy() {
    void navigator.clipboard?.writeText(rawUrl).then(() => {
      if (!mountedRef.current) return;
      setCopied(true);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        if (mountedRef.current) setCopied(false);
      }, 1400);
    });
  }

  return (
    <div className="vl-link-preview-strip">
      {safe ? (
        <a
          className="vl-link-preview-url"
          href={rawUrl}
          target={/^https?:\/\//i.test(rawUrl) ? "_blank" : undefined}
          rel="noreferrer"
          title={rawUrl}
          onClick={handleOpen}
        >
          <ExternalLink size={12} />
          <span>{rawUrl}</span>
        </a>
      ) : (
        <span className="vl-link-preview-url" title={rawUrl}>
          {rawUrl}
        </span>
      )}
      <button
        type="button"
        className="mde-fmt-btn"
        title={t("mr.link.edit")}
        aria-label={t("mr.link.edit")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => edit()}
      >
        <Pencil size={13} />
      </button>
      <button
        type="button"
        className="mde-fmt-btn"
        title={copied ? t("mr.link.copied") : t("mr.link.copy")}
        aria-label={copied ? t("mr.link.copied") : t("mr.link.copy")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={handleCopy}
      >
        {copied ? <Check size={13} /> : <Copy size={13} />}
      </button>
      <button
        type="button"
        className="mde-fmt-btn"
        title={t("mr.link.remove")}
        aria-label={t("mr.link.remove")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => remove()}
      >
        <Unlink size={13} />
      </button>
    </div>
  );
}

function VeloomLinkDialogView({ callbacks }: { callbacks?: LinkActionsCallbacks }) {
  const { t } = useT();
  const [link, editor] = useCellValues(linkDialogState$, activeEditor$);
  const cancel = usePublisher(cancelLinkEdit$);
  const setLink = usePublisher(linkDialogState$);
  const layoutChanged = usePublisher(onWindowChange$);
  const mode = link.type;

  const dismiss = useCallback(() => {
    if (mode === "edit") cancel();
    else setLink({ type: "inactive" });
  }, [mode, cancel, setLink]);

  useEffect(() => {
    if (mode === "inactive") return;
    const doc = editor?.getRootElement()?.ownerDocument;
    const update = () => layoutChanged(true);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") dismiss();
    };
    const onDown = (e: MouseEvent) => {
      const el = e.target as HTMLElement | null;
      if (el?.closest(".vl-link-popover")) return;
      if (mode === "preview") dismiss();
    };
    doc?.addEventListener("scroll", update, true);
    doc?.defaultView?.addEventListener("resize", update);
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown);
    return () => {
      doc?.removeEventListener("scroll", update, true);
      doc?.defaultView?.removeEventListener("resize", update);
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDown);
    };
  }, [editor, mode, layoutChanged, dismiss]);

  if (link.type === "inactive") return null;

  const rect = link.rectangle;
  const width = link.type === "edit" ? 316 : 340;
  const left = Math.max(12, Math.min(window.innerWidth - width - 12, rect.left));
  const top = Math.min(window.innerHeight - (link.type === "edit" ? 190 : 54), rect.top + rect.height + 6);

  return createPortal(
    <div
      className={`vl-link-popover ${link.type === "edit" ? "is-edit" : "is-preview"}`}
      style={{ position: "fixed", left, top, zIndex: 1240 }}
      role="dialog"
      aria-label={link.type === "edit" ? t("mr.link.edit") : t("mr.link.actionsAria")}
    >
      {link.type === "edit" ? (
        <LinkEditForm link={link} onClose={dismiss} />
      ) : (
        <LinkPreviewStrip link={link} callbacks={callbacks} onClose={dismiss} />
      )}
    </div>,
    document.body
  );
}

export function createVeloomLinkDialog(callbacks?: LinkActionsCallbacks): () => React.ReactElement {
  return () => React.createElement(VeloomLinkDialogView, { callbacks });
}
