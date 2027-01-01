import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Dialog, DialogContent, DialogDescription, DialogTitle, Switch } from "../primitives/Index.js";
import { CommandPalette } from "./CommandPalette.js";
import { dismissFloatingToast, FloatingToastViewport, pushFloatingToast } from "./FloatingToast.js";
import { GlobalOpticalTooltip } from "./GlobalOpticalTooltip.js";

function DialogPortalGuardHarness({ onClose }: { onClose: () => void }) {
  const [open, setOpen] = useState(true);
  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) onClose();
        }}
      >
        <DialogContent showCloseButton>
          <DialogTitle>Schedule Review</DialogTitle>
          <DialogDescription>Pick a date and time</DialogDescription>
          <button type="button">Inner action</button>
        </DialogContent>
      </Dialog>
      <div className="vl-picker-popover" data-testid="picker-portal">
        <button type="button">Date Cell 12</button>
      </div>
    </>
  );
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("Wave7A design & a11y regressions", () => {
  it("guards Dialog against closing on portaled popover pointer/escape interactions", () => {
    const onClose = vi.fn();
    render(<DialogPortalGuardHarness onClose={onClose} />);

    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(document.querySelector('[data-vl-modal-overlay="true"]')).not.toBeNull();

    const dateBtn = screen.getByTestId("picker-portal").querySelector("button")!;
    expect(dialog.querySelector(".floatingCloseBtn")).not.toBeNull();
    fireEvent.pointerDown(dateBtn);
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("keeps FloatingToastViewport aria-live container mounted when empty and pauses timer on focus", () => {
    vi.useFakeTimers();
    const { container } = render(<FloatingToastViewport scope="app" />);
    const live = container.querySelector('.vl-toast-viewport.is-app[aria-live="polite"]');
    expect(live).not.toBeNull();
    expect(live?.textContent).toBe("");

    let id = 0;
    act(() => {
      id = pushFloatingToast("Saved successfully", {
        tone: "success",
        durationMs: 2000,
        scope: "app",
        action: { label: "Undo", onClick: () => {} },
      });
    });

    const actionBtn = screen.getByRole("button", { name: "Undo" });
    fireEvent.focus(actionBtn);
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.getByText("Saved successfully")).not.toBeNull();

    fireEvent.blur(actionBtn);
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(screen.queryByText("Saved successfully")).toBeNull();
    dismissFloatingToast(id);
  });

  it("links aria-describedby on GlobalOpticalTooltip and preserves accessible name & disabled hover", () => {
    vi.useFakeTimers();
    render(
      <>
        <GlobalOpticalTooltip />
        <button type="button" title="Copy snippet" style={{ width: 28, height: 28 }}>
          <svg width="14" height="14" />
        </button>
        <button type="button" disabled data-tooltip="Blocked by workspace policy">
          Disabled Action
        </button>
      </>
    );

    const iconBtn = screen.getByRole("button", { name: "Copy snippet" });
    vi.spyOn(iconBtn, "getBoundingClientRect").mockReturnValue({
      x: 10,
      y: 10,
      top: 10,
      left: 10,
      right: 38,
      bottom: 38,
      width: 28,
      height: 28,
      toJSON: () => ({}),
    });

    fireEvent.pointerOver(iconBtn, { pointerType: "mouse" });
    act(() => {
      vi.advanceTimersByTime(200);
    });

    // Stashing title must preserve accessible name on nameless icon button
    expect(iconBtn.getAttribute("aria-label")).toBe("Copy snippet");
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip.id).toBeTruthy();
    expect(iconBtn.getAttribute("aria-describedby")).toContain(tooltip.id);

    fireEvent.pointerOut(iconBtn);
    expect(iconBtn.getAttribute("aria-label")).toBeNull();
    expect(iconBtn.getAttribute("title")).toBe("Copy snippet");

    // Disabled button with explicit data-tooltip should show tooltip
    const disabledBtn = screen.getByRole("button", { name: "Disabled Action" });
    vi.spyOn(disabledBtn, "getBoundingClientRect").mockReturnValue({
      x: 60,
      y: 10,
      top: 10,
      left: 60,
      right: 160,
      bottom: 38,
      width: 100,
      height: 28,
      toJSON: () => ({}),
    });
    fireEvent.pointerOver(disabledBtn, { pointerType: "mouse" });
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.getByRole("tooltip").textContent).toBe("Blocked by workspace policy");
  });

  it("allows normal Tab traversal in CommandPalette and switches mode on Ctrl+Tab", () => {
    render(
      <CommandPalette
        open
        onClose={() => {}}
        projectId="proj-1"
        projectRoot="/tmp/proj"
        theme="light"
        actions={[]}
        onOpenSearchItem={() => {}}
      />
    );

    const dialog = screen.getByRole("dialog");
    const input = dialog.querySelector("input") as HTMLInputElement;
    input.focus();

    const contentTab = dialog.querySelector(".cmdk-mode-btn:not(.is-active)") as HTMLButtonElement;
    expect(contentTab).not.toBeNull();

    fireEvent.keyDown(input, { key: "Tab" });
    // Forward Tab should NOT switch mode; mode buttons remain with "all" active
    expect(contentTab.classList.contains("is-active")).toBe(false);

    fireEvent.keyDown(input, { key: "Tab", ctrlKey: true });
    expect(contentTab.classList.contains("is-active")).toBe(true);
  });

  it("renders checked Switch cleanly", () => {
    render(<Switch checked onCheckedChange={() => {}} aria-label="Enable notifications" />);
    const sw = screen.getByRole("switch", { name: "Enable notifications" });
    expect(sw.getAttribute("data-state")).toBe("checked");
  });
});
