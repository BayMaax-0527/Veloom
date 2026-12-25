import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownView } from "../MarkdownView.js";
import { MessageTimeline } from "../MessageTimeline.js";
import { createMockVeloomClient, resetVeloomClient, setVeloomClient } from "../../services/VeloomClient.js";

const SANDBOX_URL = "veloom-app://sandbox/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

afterEach(() => {
  resetVeloomClient();
});

describe("Wave A: Standard HTML inline interactive stage & snippet preview", () => {
  it("mounts complete ```html document as on-demand AppBlock cover card in raw mode and runs on click", async () => {
    const appMock = vi.fn(async () => SANDBOX_URL);
    setVeloomClient(createMockVeloomClient({ surface: { app: appMock } }));
    const expandMock = vi.fn();

    const htmlCode =
      "<!doctype html><html><head><title>像素画板</title></head><body><canvas id='c'></canvas></body></html>";
    render(
      <MarkdownView
        content={"```html\n" + htmlCode + "\n```"}
        surface={{ allowApp: true }}
        onPreviewArtifact={expandMock}
      />
    );

    // Default state: cover card, zero auto-execution before manual click
    expect(await screen.findByText("像素画板")).toBeTruthy();
    expect(appMock).not.toHaveBeenCalled();

    // Clicking Run prepares raw-mode inline stage sandbox URL
    fireEvent.click(screen.getByRole("button", { name: /运行|Run/ }));
    await waitFor(() => expect(appMock).toHaveBeenCalledOnce());
    expect(appMock).toHaveBeenCalledWith(htmlCode, { mode: "raw", inlineStage: true });

    const iframe = await screen.findByTitle(/应用预览|App Preview/);
    expect(iframe.getAttribute("src")).toBe(SANDBOX_URL);
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts allow-forms");

    // Scale toggle button switches Auto <-> 100%
    const scaleBtn = screen.getByRole("button", { name: /自动|Auto/ });
    expect(scaleBtn.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(scaleBtn);
    expect(scaleBtn.getAttribute("aria-pressed")).toBe("false");
    expect(scaleBtn.textContent).toBe("100%");
  });

  it("keeps short HTML snippet as a code block with an inline Run toggle button", async () => {
    const appMock = vi.fn(async () => SANDBOX_URL);
    setVeloomClient(createMockVeloomClient({ surface: { app: appMock } }));

    render(
      <MarkdownView
        content={"```html\n<button onclick='alert(1)'>Hi</button>\n```"}
        surface={{ allowApp: true }}
      />
    );

    const runInlineBtn = screen.getByRole("button", { name: /原地运行|Run inline/ });
    expect(runInlineBtn).toBeTruthy();
    expect(appMock).not.toHaveBeenCalled();

    fireEvent.click(runInlineBtn);
    await waitFor(() => expect(appMock).toHaveBeenCalledOnce());
  });

  it("adds an inline expand button on .html file deliverable cards in MessageTimeline", async () => {
    const appMock = vi.fn(async () => SANDBOX_URL);
    setVeloomClient(createMockVeloomClient({ surface: { app: appMock } }));
    const prevVeloom = window.veloom;
    Object.defineProperty(window, "veloom", {
      configurable: true,
      value: {
        ...(prevVeloom ?? {}),
        files: {
          ...(prevVeloom?.files ?? {}),
          readText: vi.fn(async () => ({
            content: "<!doctype html><html><head><title>互动报表</title></head><body>OK</body></html>",
            revision: "1",
          })),
        },
      },
    });
    try {
      render(
        <MessageTimeline
          providerLabel="DeepSeek"
          projectRoot="/workspace"
          onOpenLocalFile={vi.fn()}
          blocks={[
            {
              id: "b1",
              type: "tool",
              tool: {
                toolCallId: "t1",
                name: "veloom_present_files",
                title: "present_files",
                kind: "edit",
                status: "completed",
                locations: [{ path: "/workspace/report.html" }],
              },
            },
          ]}
        />
      );

      const expandInline = screen.getByRole("button", { name: /原地展开|Expand inline/ });
      fireEvent.click(expandInline);
      expect(await screen.findByText("互动报表")).toBeTruthy();
    } finally {
      Object.defineProperty(window, "veloom", { configurable: true, value: prevVeloom });
    }
  });
});
