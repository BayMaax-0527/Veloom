import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getDocumentMock = vi.fn();

vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: { workerSrc: "" },
  getDocument: (...args: unknown[]) => getDocumentMock(...args),
  Util: {
    transform: (_a: number[], b: number[]) => b,
  },
}));

import { createMockVeloomClient, resetVeloomClient, setVeloomClient } from "../services/VeloomClient.js";
import { PdfPageOrganizerPanel } from "./PdfEditOverlays.js";
import { PdfPreview, resolveBrowserPdfJsAssetOptions } from "./PdfPreview.js";
import SurfaceCard, { collectSurfaceExportCss } from "./surface/SurfaceCard.js";

function createDeferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakePdfDoc(numPages = 2, opts?: { failGetPage?: boolean }) {
  let destroyed = false;
  const getPage = vi.fn(async (pageNo: number) => {
    if (destroyed || opts?.failGetPage) {
      throw new Error("Transport destroyed");
    }
    return {
      pageNumber: pageNo,
      getViewport: ({ scale }: { scale: number }) => ({
        width: 595 * scale,
        height: 842 * scale,
        transform: [scale, 0, 0, -scale, 0, 842 * scale],
      }),
      render: () => ({
        promise: Promise.resolve(),
        cancel: vi.fn(),
      }),
      getTextContent: async () => ({
        items: [{ str: `Page ${pageNo} content`, transform: [1, 0, 0, 1, 10, 20] }],
      }),
    };
  });
  return {
    numPages,
    getPage,
    cleanup: vi.fn(async () => {}),
    markDestroyed: () => {
      destroyed = true;
    },
  };
}

beforeEach(() => {
  getDocumentMock.mockReset();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () =>
      ({
        clearRect: vi.fn(),
        save: vi.fn(),
        restore: vi.fn(),
      }) as unknown as CanvasRenderingContext2D
  );
});

afterEach(() => {
  cleanup();
  resetVeloomClient();
  vi.restoreAllMocks();
});

describe("R1-P1-21: PdfPageOrganizerPanel resets draft after apply so transforms never double-stack", () => {
  it("resets rotation, order, and selection immediately after a successful same-page-count apply", async () => {
    const onApply = vi.fn(async () => true);
    render(
      <PdfPageOrganizerPanel
        numPages={3}
        currentPage={1}
        saving={false}
        onJumpPage={vi.fn()}
        onApply={onApply}
        onExtract={vi.fn(async () => true)}
        onMerge={vi.fn(async () => true)}
        onClose={vi.fn()}
      />
    );

    const applyBtn = screen.getByRole("button", { name: /应用更改|Apply Changes/i }) as HTMLButtonElement;
    expect(applyBtn.disabled).toBe(true);

    // Rotate page 1 (+90°), move page 2 left (swap 1 and 2), and check a checkbox
    const rotateBtns = screen.getAllByRole("button", { name: /顺时针旋转|Rotate 90/i });
    const moveLeftBtns = screen.getAllByRole("button", { name: /前移一页|Move left/i });
    const checkboxes = screen.getAllByRole("checkbox") as HTMLInputElement[];

    fireEvent.click(rotateBtns[0]!);
    fireEvent.click(moveLeftBtns[1]!);
    fireEvent.click(checkboxes[0]!);

    expect(screen.getByText("+90°")).toBeTruthy();
    expect(checkboxes[0]!.checked).toBe(true);
    expect(applyBtn.disabled).toBe(false);

    // Apply changes -> succeeds with same numPages=3
    fireEvent.click(applyBtn);
    await waitFor(() => expect(onApply).toHaveBeenCalledTimes(1));
    expect(onApply).toHaveBeenCalledWith({
      order: [2, 1, 3],
      deletePages: [],
      rotations: { "1": 90 },
    });

    // Draft must immediately reset: +90° badge gone, checkboxes cleared, Apply disabled
    await waitFor(() => {
      expect(screen.queryByText("+90°")).toBeNull();
      expect(applyBtn.disabled).toBe(true);
    });
    for (const cb of screen.getAllByRole("checkbox") as HTMLInputElement[]) {
      expect(cb.checked).toBe(false);
    }
  });

  it("preserves pending organizer draft when onApply fails, and resets when reloadNonce changes", async () => {
    const onApply = vi.fn(async () => false);
    const { rerender } = render(
      <PdfPageOrganizerPanel
        numPages={2}
        currentPage={1}
        saving={false}
        reloadNonce={0}
        onJumpPage={vi.fn()}
        onApply={onApply}
        onExtract={vi.fn(async () => true)}
        onMerge={vi.fn(async () => true)}
        onClose={vi.fn()}
      />
    );

    fireEvent.click(screen.getAllByRole("button", { name: /顺时针旋转|Rotate 90/i })[0]!);
    expect(screen.getByText("+90°")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /应用更改|Apply Changes/i }));
    await waitFor(() => expect(onApply).toHaveBeenCalledTimes(1));
    expect(screen.getByText("+90°")).toBeTruthy();

    // External reloadNonce increment resets the draft cleanly
    rerender(
      <PdfPageOrganizerPanel
        numPages={2}
        currentPage={1}
        saving={false}
        reloadNonce={1}
        onJumpPage={vi.fn()}
        onApply={onApply}
        onExtract={vi.fn(async () => true)}
        onMerge={vi.fn(async () => true)}
        onClose={vi.fn()}
      />
    );
    expect(screen.queryByText("+90°")).toBeNull();
  });
});

describe("R2-P1-21 & R5-P1-17: PdfPreview asset URLs and same-file reload recovery", () => {
  it("resolves browser cMapUrl/cMapPacked/standardFontDataUrl with trailing slashes for http and file origins", () => {
    const devOpts = resolveBrowserPdfJsAssetOptions("http://localhost:5179/index.html");
    expect(devOpts).toEqual({
      cMapUrl: "http://localhost:5179/pdfjs/cmaps/",
      cMapPacked: true,
      standardFontDataUrl: "http://localhost:5179/pdfjs/standard_fonts/",
    });

    const prodOpts = resolveBrowserPdfJsAssetOptions("file:///Applications/Veloom.app/dist/ui/index.html");
    expect(prodOpts).toEqual({
      cMapUrl: "file:///Applications/Veloom.app/dist/ui/pdfjs/cmaps/",
      cMapPacked: true,
      standardFontDataUrl: "file:///Applications/Veloom.app/dist/ui/pdfjs/standard_fonts/",
    });
  });

  it("passes cMapUrl/cMapPacked/standardFontDataUrl, clears stale pdfDoc during same-file reload, and clears error after reload recovery", async () => {
    const doc1 = makeFakePdfDoc(3);
    const task1 = {
      promise: Promise.resolve(doc1),
      destroy: vi.fn(async () => {
        doc1.markDestroyed();
      }),
    };

    const deferred2 = createDeferred<ReturnType<typeof makeFakePdfDoc>>();
    const task2 = {
      promise: deferred2.promise,
      destroy: vi.fn(async () => {}),
    };

    const doc3 = makeFakePdfDoc(3);
    const task3 = {
      promise: Promise.resolve(doc3),
      destroy: vi.fn(async () => {
        doc3.markDestroyed();
      }),
    };

    getDocumentMock.mockReturnValueOnce(task1).mockReturnValueOnce(task2).mockReturnValueOnce(task3);

    const baseProps = {
      relativePath: "contract.pdf",
      filePath: "/proj/contract.pdf",
      projectRoot: "/proj",
      onAnchorChange: vi.fn(),
      onAskAi: vi.fn(),
    };

    const { rerender, container } = render(<PdfPreview {...baseProps} pdfBase64="JVBERi0xLjQ=" />);

    // Verify R5-P1-17 getDocument options
    expect(getDocumentMock).toHaveBeenCalledTimes(1);
    const firstArg = getDocumentMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(firstArg.cMapPacked).toBe(true);
    expect(String(firstArg.cMapUrl)).toMatch(/\/pdfjs\/cmaps\/$/);
    expect(String(firstArg.standardFontDataUrl)).toMatch(/\/pdfjs\/standard_fonts\/$/);

    await waitFor(() => expect(doc1.getPage).toHaveBeenCalledWith(1));
    const doc1CallsBeforeReload = doc1.getPage.mock.calls.length;

    // Trigger same-file reload (task1 is destroyed immediately in cleanup while task2 is still pending)
    rerender(<PdfPreview {...baseProps} pdfBase64="JVBERi0xLjU=" />);
    expect(task1.destroy).toHaveBeenCalled();

    // Trigger zoom while task2 is pending -> must NOT call getPage on destroyed doc1 or show Transport destroyed error
    const zoomInBtns = screen.queryAllByRole("button", { name: /放大|Zoom in/i });
    if (zoomInBtns[0]) fireEvent.click(zoomInBtns[0]);
    await act(async () => {
      await Promise.resolve();
    });
    expect(doc1.getPage.mock.calls.length).toBe(doc1CallsBeforeReload);
    expect(container.querySelector(".error-banner")).toBeNull();

    // Fail task2 -> error banner appears cleanly
    await act(async () => {
      deferred2.reject(new Error("Temporary load failure"));
    });
    await waitFor(() => {
      expect(container.querySelector(".error-banner")?.textContent).toContain("Temporary load failure");
    });

    // Reload same file again with valid bytes (task3) -> error must clear and doc3 must render
    rerender(<PdfPreview {...baseProps} pdfBase64="JVBERi0xLjY=" />);
    await waitFor(() => {
      expect(doc3.getPage).toHaveBeenCalledWith(1);
      expect(container.querySelector(".error-banner")).toBeNull();
    });
  });
});

describe("R5-P1-18: SurfaceCard snapshot CSS collector includes Surface/Chart modules past large Theme.css", () => {
  it("filters out >600KB unrelated Theme.css rules and retains Surface/Chart @layer, @container, and @keyframes rules", () => {
    const bigUnrelatedRules = Array.from({ length: 1200 }, (_, i) => ({
      selectorText: `.unrelated-workbench-${i} .sidebar-item-${i}`,
      cssText: `.unrelated-workbench-${i} .sidebar-item-${i} { padding: 12px 16px; margin: 4px; background: var(--vl-bg); /* ${"x".repeat(500)} */ }`,
    }));

    const themeLayerRule = {
      cssText: "@layer components { ... }",
      cssRules: [
        {
          selectorText: ":root",
          cssText: ":root { --vl-bg: white; --vl-ink: black; }",
        },
        ...bigUnrelatedRules,
      ],
    };

    const surfaceLayerRule = {
      cssText: "@layer components { ... }",
      cssRules: [
        {
          selectorText: ".panel_abc, .error_abc",
          cssText: ".panel_abc, .error_abc { display: flex; flex-direction: column; }",
        },
        {
          selectorText: ".panelBody_abc",
          cssText: ".panelBody_abc { padding: 0 14px 12px; gap: var(--vl-space-3); }",
        },
        {
          selectorText: ".chartCard_xyz:not(.hidden_xyz)",
          cssText:
            ".chartCard_xyz:not(.hidden_xyz) { border: 1px solid var(--vl-border-l2); animation: pulseDot 1s infinite; }",
        },
        {
          selectorText: ".unusedRule_xyz",
          cssText: ".unusedRule_xyz { display: none; }",
        },
        {
          cssText: "@container (max-width: 540px) { ... }",
          cssRules: [
            {
              selectorText: '.grid_abc[data-cols="4"]',
              cssText: '.grid_abc[data-cols="4"] { grid-template-columns: repeat(2, minmax(0, 1fr)); }',
            },
          ],
        },
        {
          name: "pulseDot",
          cssText: "@keyframes pulseDot { 0% { opacity: 0.4; } 100% { opacity: 1; } }",
        },
        {
          name: "unusedAnim",
          cssText: "@keyframes unusedAnim { 0% { opacity: 0; } 100% { opacity: 1; } }",
        },
      ],
    };

    const fakeSheets = [
      { href: "file:///dist/ui/assets/index-12345678.css", cssRules: [themeLayerRule] },
      { href: "file:///dist/ui/assets/SurfaceCard-87654321.css", cssRules: [surfaceLayerRule] },
    ] as unknown as CSSStyleSheet[];

    const clone = document.createElement("div");
    clone.innerHTML =
      '<div class="grid_abc" data-cols="4"><div class="chartCard_xyz" data-chart-type="line"></div></div>';

    const css = collectSurfaceExportCss(["panel_abc", "panelBody_abc"], clone, fakeSheets, 400_000);
    expect(css.length).toBeLessThan(10_000);
    expect(css).toContain(":root { --vl-bg: white; --vl-ink: black; }");
    expect(css).toContain(".panel_abc, .error_abc");
    expect(css).toContain(".panelBody_abc");
    expect(css).toContain(".chartCard_xyz:not(.hidden_xyz)");
    expect(css).toContain("@container (max-width: 540px)");
    expect(css).toContain('.grid_abc[data-cols="4"]');
    expect(css).toContain("@keyframes pulseDot");
    expect(css).not.toContain("unrelated-workbench-0");
    expect(css).not.toContain(".unusedRule_xyz");
    expect(css).not.toContain("@keyframes unusedAnim");
  });

  it("SurfaceCard export PDF includes Surface & Chart CSS even when preceded by a >450KB stylesheet in document.head", async () => {
    const exportHtmlToPdf = vi.fn(async (_opts: { defaultFileName: string; html: string }) => ({
      ok: true,
      savedPath: "/tmp/out.pdf",
    }));
    setVeloomClient(createMockVeloomClient({ files: { exportHtmlToPdf } }));

    // Inject a >450KB dummy unrelated stylesheet BEFORE the Surface/Chart rule stylesheet
    const hugeStyle = document.createElement("style");
    const bigRules: string[] = [];
    for (let i = 0; i < 900; i += 1) {
      bigRules.push(`.unrelated-giant-${i} { padding: 8px; content: "${"a".repeat(500)}"; }`);
    }
    hugeStyle.textContent = bigRules.join("\n");

    const surfaceStyle = document.createElement("style");
    surfaceStyle.textContent =
      ".panel { border-radius: 12px; } .panelBody { gap: 12px; } .card { background: var(--vl-chart-card-bg); }";

    document.head.appendChild(hugeStyle);
    document.head.appendChild(surfaceStyle);

    try {
      const code = JSON.stringify({
        root: "card",
        state: { amount: 100 },
        elements: {
          card: { type: "Card", props: { title: "Export Style Check" }, children: ["chart"] },
          chart: {
            type: "VeloomChart",
            props: {
              title: "Growth Curve",
              chartType: "line",
              seriesExpr: { $math: ["compoundSeries", { $state: "/amount" }, 5, 4] },
            },
          },
        },
      });
      render(<SurfaceCard code={code} bridge={{}} />);
      const exportBtn = await screen.findByRole("button", { name: /导出 PDF|Export PDF/i });
      fireEvent.click(exportBtn);

      await waitFor(() => expect(exportHtmlToPdf).toHaveBeenCalledTimes(1));
      const { html } = exportHtmlToPdf.mock.calls[0]![0] as { html: string };
      expect(html).toContain("@layer tokens, base, vendor, components, themes, overrides;");
      expect(html).toContain(".panel");
      expect(html).toContain(".panelBody");
      expect(html).toContain(".card");
      expect(html).not.toContain(".unrelated-giant-0");
    } finally {
      hugeStyle.remove();
      surfaceStyle.remove();
    }
  });
});
