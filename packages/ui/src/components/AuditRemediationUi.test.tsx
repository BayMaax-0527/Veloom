import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveMindMapImageAbsPath } from "./mindmap/Export.js";
import { OfficeDocPreview } from "./OfficeDocPreview.js";
import { SpreadsheetPreview } from "./SpreadsheetPreview.js";

const mockTermWrites: string[] = [];
const mockTermResets = vi.fn();

vi.mock("@xterm/xterm", () => ({
  Terminal: class MockTerminal {
    cols = 80;
    rows = 24;
    options: Record<string, unknown> = {};
    loadAddon() {}
    open() {}
    focus() {}
    dispose() {}
    onData() {
      return { dispose() {} };
    }
    write(data: string) {
      mockTermWrites.push(data);
    }
    reset() {
      mockTermResets();
    }
  },
}));

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class MockFitAddon {
    fit() {}
  },
}));

import SettingsCliAuthTerminal from "./SettingsCliAuthTerminal.js";

afterEach(() => {
  cleanup();
  mockTermWrites.length = 0;
  mockTermResets.mockReset();
  vi.clearAllMocks();
});

describe("Full project audit UI remediation regressions", () => {
  it("P1-24(a): SettingsCliAuthTerminal appends by monotonic chunk ID even after sliding-window trimming", () => {
    const { rerender } = render(
      <SettingsCliAuthTerminal
        active
        chunks={[
          { id: 1, data: "line-1\n" },
          { id: 2, data: "line-2\n" },
        ]}
        onData={() => {}}
        onResize={() => {}}
      />
    );
    expect(mockTermWrites).toEqual(["line-1\n", "line-2\n"]);
    expect(mockTermResets).not.toHaveBeenCalled();

    // Simulate sliding window cap where chunk 1 is dropped and chunk 3 arrives (array length stays 2!)
    rerender(
      <SettingsCliAuthTerminal
        active
        chunks={[
          { id: 2, data: "line-2\n" },
          { id: 3, data: "line-3\n" },
        ]}
        onData={() => {}}
        onResize={() => {}}
      />
    );
    expect(mockTermWrites).toEqual(["line-1\n", "line-2\n", "line-3\n"]);
    expect(mockTermResets).not.toHaveBeenCalled();

    // Emptying chunks resets terminal cleanly for a new auth session
    rerender(<SettingsCliAuthTerminal active={false} chunks={[]} onData={() => {}} onResize={() => {}} />);
    expect(mockTermResets).toHaveBeenCalledTimes(1);
  });

  it("P2-22: resolveMindMapImageAbsPath normalizes Windows drive-letter roots without corrupting drive prefix and blocks traversal", () => {
    expect(
      resolveMindMapImageAbsPath(
        "assets/pic.png",
        "C:\\Users\\alice\\docs\\map.vmap",
        "C:\\Users\\alice\\docs"
      )
    ).toBe("C:/Users/alice/docs/assets/pic.png");
    expect(
      resolveMindMapImageAbsPath(
        "../shared/shot.png",
        "C:\\Users\\alice\\proj\\sub\\map.vmap",
        "C:\\Users\\alice\\proj"
      )
    ).toBe("C:/Users/alice/proj/shared/shot.png");
    expect(
      resolveMindMapImageAbsPath(
        "../../escape.png",
        "C:\\Users\\alice\\proj\\map.vmap",
        "C:\\Users\\alice\\proj"
      )
    ).toBeNull();
    expect(
      resolveMindMapImageAbsPath("assets/pic.png", "/Users/alice/docs/map.vmap", "/Users/alice/docs")
    ).toBe("/Users/alice/docs/assets/pic.png");
  });

  it("L2-17: SpreadsheetPreview renders max column count across ragged rows instead of truncating to row 0", () => {
    render(
      <SpreadsheetPreview
        fileName="ragged.csv"
        relativePath="ragged.csv"
        filePath="/project/ragged.csv"
        projectRoot="/project"
        onRangeSelected={() => {}}
        onAskAiForRange={() => {}}
        data={{
          truncated: false,
          sheets: [
            {
              name: "Sheet1",
              totalRows: 2,
              totalCols: 4,
              rows: [["ColA"], ["v1", "v2", "v3", "v4-tail"]],
            },
          ],
        }}
      />
    );
    expect(screen.getByText("ColA")).toBeTruthy();
    expect(screen.getByText("v4-tail")).toBeTruthy();
  });

  it("L2-17: OfficeDocPreview renders readable PDF fallback when pdfBase64 is unavailable instead of empty PPT shell", () => {
    render(
      <OfficeDocPreview
        fileName="report.pdf"
        relativePath="docs/report.pdf"
        filePath="/project/docs/report.pdf"
        onAnchorChange={() => {}}
        onAskAi={() => {}}
        data={{
          kind: "pdf",
        }}
      />
    );
    expect(screen.getByText(/无法加载该 PDF 预览内容/)).toBeTruthy();
    expect(screen.queryByText(/演示文稿|幻灯片/)).toBeNull();
  });
});
