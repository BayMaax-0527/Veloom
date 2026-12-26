import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { t } from "@veloom/shared/I18n.js";
import { afterEach, expect, it, vi } from "vitest";
import { PptLightweightEditor } from "./PptLightweightEditor.js";
import { WordDocPreview } from "./WordDocPreview.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

for (const kind of ["docx", "pptx"]) {
  for (const outcome of ["conflict", "partial"]) {
    it(`${kind}: a ${outcome} result and a background refresh cannot rebase the unsaved draft`, async () => {
      const editOffice = vi.fn(async (_input: { expectedRevision?: string }) => ({
        ok: false,
        revision: "new",
        conflict: outcome === "conflict",
        ...(outcome === "partial" ? { appliedOps: 1, warnings: ["Partial write"] } : {}),
        error: "reload first",
      }));
      vi.stubGlobal("veloom", { files: { editOffice } });
      const saved = vi.fn();
      const editor = (revision: string) => {
        const path = "Review." + kind;
        const props = {
          revision,
          projectRoot: "/proj",
          filePath: "/proj/" + path,
          relativePath: path,
          displayName: path,
          backLabel: "Back",
        };
        const text = revision === "base" ? "BEFORE" : "EXTERNAL";
        return kind === "docx" ? (
          <WordDocPreview
            {...props}
            blocks={[
              { id: "p1", index: 1, type: "paragraph", text },
              { id: "p2", index: 2, type: "paragraph", text: "Second" },
            ]}
            hasPdfLayer={false}
            locatedBlockId={null}
            onSwitchToPdf={vi.fn()}
            onAnchorChange={vi.fn()}
            onAskAi={vi.fn()}
            onReloadFromDisk={saved}
          />
        ) : (
          <PptLightweightEditor
            {...props}
            slides={[
              {
                slideNumber: 1,
                title: "Deck",
                notes: text,
                blocks: [
                  { id: "a", kind: "title", text: "Deck" },
                  { id: "b", kind: "text", text: "Second" },
                ],
              },
            ]}
            initialSlideIndex={0}
            onExitEditMode={vi.fn()}
            onSaved={saved}
          />
        );
      };
      const view = render(editor("base"));
      if (kind === "docx") fireEvent.click(screen.getByText(t("sf.officeEdit.edit")));
      fireEvent.change(screen.getByDisplayValue("BEFORE"), { target: { value: "LOCAL" } });
      fireEvent.change(screen.getByDisplayValue("Second"), { target: { value: "Another edit" } });
      await act(async () => {
        fireEvent.click(screen.getByText(t("sf.officeEdit.save")));
      });
      view.rerender(editor("new"));
      await act(async () => {
        fireEvent.keyDown(screen.getByDisplayValue("LOCAL"), { key: "s", metaKey: true });
      });
      expect(editOffice.mock.calls.map(([input]) => input.expectedRevision)).toEqual(["base", "base"]);
      expect(screen.getByDisplayValue("Another edit")).toBeTruthy();
      expect(saved).not.toHaveBeenCalled();
    });
  }
}
