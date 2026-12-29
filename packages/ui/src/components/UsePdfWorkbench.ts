import type {
  PdfAnnotationColor,
  PdfAnnotationItem,
  PdfFormFieldItem,
  PdfFreeTextDraftItem,
  PdfMarkupKind,
  PdfRedactedPagePayload,
  PdfRegionRect,
  PdfStampDraftItem,
  PdfWorkbenchEditInput,
} from "@veloom/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient, tryGetVeloomClient } from "../services/VeloomClient.js";
import { useFloatingToast } from "./FloatingToast.js";

export type PdfEditPanel =
  "none" | "pages" | "annotate" | "annotations" | "forms" | "watermark" | "text" | "stamp" | "redact";

export interface UsePdfWorkbenchOptions {
  filePath?: string;
  projectRoot?: string;
  canEdit: boolean;
  pdfBase64: string | ArrayBuffer;
  onReloadFromDisk?: () => Promise<boolean | void> | void;
}

export interface PdfWorkbenchController {
  editMode: boolean;
  setEditMode: (next: boolean) => void;
  toggleEditMode: () => void;
  activePanel: PdfEditPanel;
  setActivePanel: (panel: PdfEditPanel) => void;
  togglePanel: (panel: Exclude<PdfEditPanel, "none">) => void;
  saving: boolean;
  setPreparing: (busy: boolean) => void;
  canUndo: boolean;
  docRevision: number;
  annotations: PdfAnnotationItem[];
  formFields: PdfFormFieldItem[];
  selectedAnnotationId: string | null;
  setSelectedAnnotationId: (id: string | null) => void;
  addAnnotation: (opts: {
    page: number;
    kind: PdfMarkupKind;
    color?: PdfAnnotationColor;
    rect: PdfRegionRect;
    rects?: PdfRegionRect[];
    note?: string;
  }) => Promise<boolean>;
  undoLastEdit: () => Promise<boolean>;
  applyTextItems: (items: PdfFreeTextDraftItem[], saveAsCopy: boolean) => Promise<boolean>;
  applyStampItems: (items: PdfStampDraftItem[], saveAsCopy: boolean) => Promise<boolean>;
  applyRedactions: (pages: PdfRedactedPagePayload[], saveAsCopy: boolean) => Promise<boolean>;
  updateAnnotation: (item: PdfAnnotationItem, nextNote: string) => Promise<boolean>;
  deleteAnnotation: (item: PdfAnnotationItem) => Promise<boolean>;
  saveForm: (
    fields: Record<string, string | boolean | string[]>,
    flatten: boolean,
    saveAsCopy: boolean
  ) => Promise<boolean>;
  applyPageChanges: (opts: {
    order: number[];
    deletePages: number[];
    rotations: Record<string, number>;
  }) => Promise<boolean>;
  extractPages: (pages: number[]) => Promise<boolean>;
  canMergePdf: boolean;
  mergePdfs: () => Promise<boolean>;
  applyWatermark: (opts: {
    watermark: string;
    header: string;
    footer: string;
    pageNumbers: boolean;
    opacity?: number;
    saveAsCopy: boolean;
  }) => Promise<boolean>;
}

export function usePdfWorkbench({
  filePath,
  projectRoot,
  canEdit,
  pdfBase64,
  onReloadFromDisk,
}: UsePdfWorkbenchOptions): PdfWorkbenchController {
  const { t } = useT();
  const toast = useFloatingToast();
  const [editMode, setEditModeRaw] = useState(false);
  const [activePanel, setActivePanel] = useState<PdfEditPanel>("none");
  const [saving, setSaving] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [canUndo, setCanUndo] = useState(false);
  const [docRevision, setDocRevision] = useState(0);
  const [annotations, setAnnotations] = useState<PdfAnnotationItem[]>([]);
  const [formFields, setFormFields] = useState<PdfFormFieldItem[]>([]);
  const [selectedAnnotationId, setSelectedAnnotationId] = useState<string | null>(null);
  const inspectSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const activeFilePathRef = useRef(filePath);
  activeFilePathRef.current = filePath;
  const revisionRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      inspectSeqRef.current += 1;
    };
  }, []);

  // Reset edit panels when switching to a different file
  useEffect(() => {
    inspectSeqRef.current += 1;
    setEditModeRaw(false);
    setActivePanel("none");
    setPreparing(false);
    setSelectedAnnotationId(null);
    setDocRevision(0);
    setAnnotations([]);
    setFormFields([]);
    setCanUndo(false);
    revisionRef.current = null;
  }, [filePath]);

  const refreshInspect = useCallback(async () => {
    const seq = ++inspectSeqRef.current;
    if (!canEdit || !filePath || !projectRoot) {
      setAnnotations([]);
      setFormFields([]);
      return;
    }
    try {
      const res = await getVeloomClient().files.inspectPdf(filePath, projectRoot);
      if (!mountedRef.current || seq !== inspectSeqRef.current) return;
      if (res.ok) {
        if (res.revision) revisionRef.current = res.revision;
        setAnnotations(res.annotations);
        setFormFields(res.formFields);
        setCanUndo(Boolean(res.canUndo));
      }
    } catch {
      // Non-fatal: PDF preview still renders normally
    }
  }, [canEdit, filePath, projectRoot]);

  useEffect(() => {
    void refreshInspect();
  }, [refreshInspect, pdfBase64]);

  const setEditMode = useCallback((next: boolean) => {
    setEditModeRaw(next);
    if (!next) setActivePanel("none");
  }, []);

  const toggleEditMode = useCallback(() => {
    setEditModeRaw((prev) => {
      if (prev) setActivePanel("none");
      return !prev;
    });
  }, []);

  const togglePanel = useCallback((panel: Exclude<PdfEditPanel, "none">) => {
    setActivePanel((prev) => (prev === panel ? "none" : panel));
  }, []);

  const runEdit = useCallback(
    async (
      payload: Omit<PdfWorkbenchEditInput, "filePath" | "projectRoot">,
      successMessage: (res: { relativePath?: string; pageCount?: number }) => string,
      reloadInPlace = true
    ): Promise<boolean> => {
      if (!canEdit || !filePath || !projectRoot || inFlightRef.current) return false;
      const targetFilePath = filePath;
      inFlightRef.current = true;
      setSaving(true);
      try {
        const res = await getVeloomClient().files.editPdf({
          ...payload,
          filePath: targetFilePath,
          projectRoot,
          ...(revisionRef.current ? { expectedRevision: revisionRef.current } : {}),
        });
        if (!mountedRef.current || activeFilePathRef.current !== targetFilePath) return false;
        if (!res.ok) {
          toast.error(t("sf.pdf.editFailed", { error: res.error || "Unknown error" }));
          return false;
        }
        if (res.revision && !payload.saveAsCopy) revisionRef.current = res.revision;
        if (typeof res.canUndo === "boolean") setCanUndo(res.canUndo);
        toast.success(successMessage(res));
        if (reloadInPlace && !payload.saveAsCopy) {
          setDocRevision((prev) => prev + 1);
          await onReloadFromDisk?.();
          if (!mountedRef.current || activeFilePathRef.current !== targetFilePath) return true;
          await refreshInspect();
        }
        return true;
      } catch (err) {
        if (mountedRef.current && activeFilePathRef.current === targetFilePath) {
          toast.error(t("sf.pdf.editFailed", { error: err instanceof Error ? err.message : String(err) }));
        }
        return false;
      } finally {
        inFlightRef.current = false;
        if (mountedRef.current) setSaving(false);
      }
    },
    [canEdit, filePath, projectRoot, onReloadFromDisk, refreshInspect, toast, t]
  );

  const addAnnotation = useCallback(
    async (opts: {
      page: number;
      kind: PdfMarkupKind;
      color?: PdfAnnotationColor;
      rect: PdfRegionRect;
      rects?: PdfRegionRect[];
      note?: string;
    }) =>
      runEdit(
        {
          action: "annotate",
          annotation: {
            page: opts.page,
            kind: opts.kind,
            ...(opts.color ? { color: opts.color } : {}),
            rect: opts.rect,
            ...(opts.rects?.length ? { rects: opts.rects } : {}),
            note: opts.note,
          },
        },
        () => (opts.kind === "note" ? t("sf.pdf.savedNote") : t("sf.pdf.savedHighlight"))
      ),
    [runEdit, t]
  );

  const undoLastEdit = useCallback(
    async () => runEdit({ action: "undo_last" }, () => t("sf.pdf.undoneToast")),
    [runEdit, t]
  );

  const applyTextItems = useCallback(
    async (textItems: PdfFreeTextDraftItem[], saveAsCopy: boolean) =>
      runEdit(
        { action: "add_text", textItems, saveAsCopy },
        (res) =>
          saveAsCopy && res.relativePath
            ? t("sf.pdf.savedFormCopy", { path: res.relativePath })
            : t("sf.pdf.text.savedToast"),
        !saveAsCopy
      ),
    [runEdit, t]
  );

  const applyStampItems = useCallback(
    async (stampItems: PdfStampDraftItem[], saveAsCopy: boolean) =>
      runEdit(
        { action: "add_stamp", stampItems, saveAsCopy },
        (res) =>
          saveAsCopy && res.relativePath
            ? t("sf.pdf.savedFormCopy", { path: res.relativePath })
            : t("sf.pdf.stamp.savedToast"),
        !saveAsCopy
      ),
    [runEdit, t]
  );

  const applyRedactions = useCallback(
    async (redactedPages: PdfRedactedPagePayload[], saveAsCopy: boolean) =>
      runEdit(
        { action: "redact", redactedPages, saveAsCopy },
        (res) =>
          saveAsCopy && res.relativePath
            ? t("sf.pdf.redact.savedCopyToast", { path: res.relativePath })
            : t("sf.pdf.redact.savedToast"),
        !saveAsCopy
      ),
    [runEdit, t]
  );

  const updateAnnotation = useCallback(
    async (item: PdfAnnotationItem, nextNote: string): Promise<boolean> => {
      if (!annotations.includes(item)) {
        toast.error(t("sf.pdf.editFailed", { error: t("sf.pdf.annotationChanged") }));
        return false;
      }
      const saved = await runEdit(
        {
          action: "update_annotation",
          updateAnnotation: { page: item.page, indexOnPage: item.indexOnPage, note: nextNote.trim() },
        },
        () => t("sf.pdf.updatedAnnot")
      );
      if (saved) setSelectedAnnotationId(null);
      return saved;
    },
    [annotations, runEdit, t, toast]
  );

  const deleteAnnotation = useCallback(
    async (item: PdfAnnotationItem) => {
      const ok = await runEdit(
        {
          action: "delete_annotation",
          deleteAnnotation: { page: item.page, indexOnPage: item.indexOnPage },
        },
        () => t("sf.pdf.deletedAnnot")
      );
      if (ok) setSelectedAnnotationId(null);
      return ok;
    },
    [runEdit, t]
  );

  const saveForm = useCallback(
    async (fields: Record<string, string | boolean | string[]>, flatten: boolean, saveAsCopy: boolean) =>
      runEdit(
        { action: "fill_form", fields, flatten, saveAsCopy },
        (res) =>
          saveAsCopy && res.relativePath
            ? t("sf.pdf.savedFormCopy", { path: res.relativePath })
            : t("sf.pdf.savedForm"),
        !saveAsCopy
      ),
    [runEdit, t]
  );

  const applyPageChanges = useCallback(
    async (opts: { order: number[]; deletePages: number[]; rotations: Record<string, number> }) =>
      runEdit(
        {
          action: "reorder_rotate_delete",
          order: opts.order,
          deletePages: opts.deletePages,
          rotations: opts.rotations,
        },
        (res) => t("sf.pdf.savedPages", { count: res.pageCount ?? opts.order.length })
      ),
    [runEdit, t]
  );

  const extractPages = useCallback(
    async (pages: number[]) =>
      runEdit(
        { action: "extract_pages", pages, saveAsCopy: true },
        (res) =>
          t("sf.pdf.extractedPages", {
            count: res.pageCount ?? pages.length,
            path: res.relativePath ?? "",
          }),
        false
      ),
    [runEdit, t]
  );

  const canMergePdf = typeof tryGetVeloomClient()?.files?.pickLocalAttachments === "function";

  const mergePdfs = useCallback(async () => {
    const pickLocalAttachments = tryGetVeloomClient()?.files?.pickLocalAttachments;
    if (!canEdit || !filePath || !projectRoot || typeof pickLocalAttachments !== "function") return false;
    try {
      const picked = await pickLocalAttachments(projectRoot);
      const pdfPaths = picked.attachments
        .map((a) => a.path)
        .filter((p): p is string => Boolean(p && p.toLowerCase().endsWith(".pdf")));
      if (pdfPaths.length === 0) {
        if (picked.attachments.length > 0) {
          toast.info(t("sf.pdf.orgNoPdfPicked"));
        }
        return false;
      }
      return runEdit({ action: "merge", mergePaths: pdfPaths }, (res) =>
        t("sf.pdf.mergedPdfs", { count: res.pageCount ?? 0 })
      );
    } catch (err) {
      toast.error(t("sf.pdf.editFailed", { error: err instanceof Error ? err.message : String(err) }));
      return false;
    }
  }, [canEdit, filePath, projectRoot, runEdit, toast, t]);

  const applyWatermark = useCallback(
    async (opts: {
      watermark: string;
      header: string;
      footer: string;
      pageNumbers: boolean;
      opacity?: number;
      saveAsCopy: boolean;
    }) => {
      if (!opts.watermark.trim() && !opts.header.trim() && !opts.footer.trim() && !opts.pageNumbers) {
        toast.info(t("sf.pdf.wmNeedInput"));
        return false;
      }
      return runEdit(
        {
          action: "watermark_header_footer",
          watermark: opts.watermark.trim() || undefined,
          header: opts.header.trim() || undefined,
          footer: opts.footer.trim() || undefined,
          pageNumbers: opts.pageNumbers,
          ...(opts.opacity !== undefined ? { opacity: opts.opacity } : {}),
          saveAsCopy: opts.saveAsCopy,
        },
        (res) =>
          opts.saveAsCopy && res.relativePath
            ? t("sf.pdf.savedWatermarkCopy", { path: res.relativePath })
            : t("sf.pdf.savedWatermark"),
        !opts.saveAsCopy
      );
    },
    [runEdit, toast, t]
  );

  return {
    editMode,
    setEditMode,
    toggleEditMode,
    activePanel,
    setActivePanel,
    togglePanel,
    saving: saving || preparing,
    setPreparing,
    canUndo,
    docRevision,
    annotations,
    formFields,
    selectedAnnotationId,
    setSelectedAnnotationId,
    addAnnotation,
    undoLastEdit,
    applyTextItems,
    applyStampItems,
    applyRedactions,
    updateAnnotation,
    deleteAnnotation,
    saveForm,
    applyPageChanges,
    extractPages,
    canMergePdf,
    mergePdfs,
    applyWatermark,
  };
}
