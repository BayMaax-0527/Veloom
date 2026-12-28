import type { PdfAnnotationItem } from "@veloom/shared";
import { PdfAnnotationsPanel } from "./PdfAnnotationsPanel.js";
import { PdfFormFieldsPanel, type PdfWatermarkLivePreview, PdfWatermarkPanel } from "./PdfEditOverlays.js";
import { PdfRedactPanel } from "./PdfRedactPanel.js";
import { PdfSignaturePanel } from "./PdfSignaturePanel.js";
import { PdfTextInspector } from "./PdfTextInspector.js";
import type { usePdfDraftOverlays } from "./UsePdfDraftOverlays.js";
import type { PdfWorkbenchController } from "./UsePdfWorkbench.js";

export interface PdfRightInspectorHostProps {
  compact: boolean;
  overlay: boolean;
  workbench: PdfWorkbenchController;
  drafts: ReturnType<typeof usePdfDraftOverlays>;
  onJumpSelectAnnotation: (item: PdfAnnotationItem) => void;
  onWatermarkPreviewChange: (preview: PdfWatermarkLivePreview | null) => void;
}

export function PdfRightInspectorHost({
  compact,
  overlay,
  workbench,
  drafts,
  onJumpSelectAnnotation,
  onWatermarkPreviewChange,
}: PdfRightInspectorHostProps) {
  const closePanel = () => workbench.setActivePanel("none");

  switch (workbench.activePanel) {
    case "annotations":
      return (
        <PdfAnnotationsPanel
          compact={compact}
          overlay={overlay}
          annotations={workbench.annotations}
          selectedId={workbench.selectedAnnotationId}
          saving={workbench.saving}
          onJumpSelect={onJumpSelectAnnotation}
          onDelete={(item) => void workbench.deleteAnnotation(item)}
          onClose={closePanel}
        />
      );
    case "forms":
      return (
        <PdfFormFieldsPanel
          compact={compact}
          overlay={overlay}
          fields={workbench.formFields}
          saving={workbench.saving}
          onSave={workbench.saveForm}
          onClose={closePanel}
        />
      );
    case "watermark":
      return (
        <PdfWatermarkPanel
          compact={compact}
          overlay={overlay}
          saving={workbench.saving}
          onPreviewChange={onWatermarkPreviewChange}
          onApply={workbench.applyWatermark}
          onClose={closePanel}
        />
      );
    case "text":
      return (
        <PdfTextInspector
          compact={compact}
          overlay={overlay}
          saving={workbench.saving}
          draftText={drafts.draftText}
          fontSizePt={drafts.fontSizePt}
          color={drafts.inkColor}
          items={drafts.textItems}
          onDraftTextChange={drafts.setDraftText}
          onFontSizeChange={drafts.setFontSizePt}
          onColorChange={drafts.setInkColor}
          onRemoveItem={drafts.removeText}
          onClearItems={() => drafts.setTextItems([])}
          onApply={drafts.applyDraftTexts}
          onClose={closePanel}
        />
      );
    case "stamp":
      return (
        <PdfSignaturePanel
          compact={compact}
          overlay={overlay}
          saving={workbench.saving}
          items={drafts.stampItems}
          onPlaceSignature={drafts.placeSignature}
          onRemoveItem={drafts.removeStamp}
          onClearItems={() => drafts.setStampItems([])}
          onApply={drafts.applyDraftStamps}
          onClose={closePanel}
        />
      );
    case "redact":
      return (
        <PdfRedactPanel
          compact={compact}
          overlay={overlay}
          saving={workbench.saving}
          items={drafts.redactions}
          onRemoveItem={drafts.removeRedaction}
          onClearItems={() => drafts.setRedactions([])}
          onApply={drafts.applyDraftRedactions}
          onClose={closePanel}
        />
      );
    default:
      return null;
  }
}
