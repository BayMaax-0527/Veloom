import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderInfo } from "@veloom/shared/Types.js";
import { WebCitationsView } from "./WebCitationsView.js";
import { TaskMenuContext, useTaskAccess } from "./TaskAccessMenu.js";
import { EnginePicker } from "./EnginePicker.js";
afterEach(cleanup);

function ComposerMenu({ cli = false }: { cli?: boolean }) {
  const id = cli ? "codex" : "api:demo";
  const [session, activate] = useState("draft");
  const menu = useTaskAccess(session, id, "model", "project");
  return (
    <TaskMenuContext.Provider value={menu}>
      <textarea aria-label="草稿" defaultValue="未发送的草稿正文" />
      <EnginePicker
        providerId={id}
        providers={[{ id, kind: cli ? "acp" : "api", label: "Demo", ready: true } as ProviderInfo]}
        config={null}
        loadingConfig={false}
        onSelectProvider={() => {}}
        onSelectMode={() => {}}
        onSelectModel={() => {}}
        onSelectThoughtLevel={() => {}}
        selectedModelId="model"
        selectedThoughtLevel={null}
      />
      <output>{menu.value.preset}</output>
      <button
        type="button"
        onClick={() => {
          menu.bindDraft("created", "project");
          activate("created");
        }}
      >
        模拟发送
      </button>
      <button type="button" onClick={() => activate("other")}>
        新对话
      </button>
    </TaskMenuContext.Provider>
  );
}
describe("Permissions and web citations", () => {
  it("uses the existing API submenu and keeps the draft untouched", async () => {
    render(<ComposerMenu />);
    fireEvent.click(screen.getByRole("button", { name: /选择供应商/ }));
    fireEvent.click(screen.getByText("授权模式"));
    await waitFor(() => expect(screen.getByText("帮我批准")).toBeTruthy());
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByText("联网搜索")).toBeNull();
    fireEvent.click(screen.getByText("调整范围"));
    fireEvent.click(screen.getByText("只读"));
    expect(screen.getByText("只读").closest("button")?.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByText("帮我批准"));
    expect(screen.getByText("assist")).toBeTruthy();
    expect((screen.getByLabelText("草稿") as HTMLTextAreaElement).value).toBe("未发送的草稿正文");
  });
  it("requires explicit full access, preserves it for follow-ups and isolates new chats", async () => {
    render(<ComposerMenu />);
    fireEvent.click(screen.getByRole("button", { name: /选择供应商/ }));
    fireEvent.click(screen.getByText("授权模式"));
    fireEvent.click(await screen.findByText("完全访问权限"));
    expect(screen.getByText("ask")).toBeTruthy();
    fireEvent.click(screen.getByText("确认在本对话中使用"));
    expect(screen.getByText("full")).toBeTruthy();
    fireEvent.click(screen.getByText("模拟发送"));
    expect(screen.getByText("full")).toBeTruthy();
    fireEvent.click(screen.getByText("模拟发送"));
    expect(screen.getByText("full")).toBeTruthy();
    fireEvent.click(screen.getByText("新对话"));
    expect(screen.getByText("ask")).toBeTruthy();
  });
  it("never offers API permissions for an ACP connection without modes", async () => {
    render(<ComposerMenu cli />);
    fireEvent.click(screen.getByRole("button", { name: /选择供应商/ }));
    fireEvent.click(screen.getByText("授权模式"));
    await waitFor(() => expect(screen.getByText(/内部联网由 CLI 管理/)).toBeTruthy());
    expect(screen.queryByText("完全访问权限")).toBeNull();
    expect(screen.queryByRole("switch")).toBeNull();
  });
  it("renders WebCitationsView safely: blocks unsafe URLs, shows unverified warning & Gemini Google chips", () => {
    const onOpenWebUrl = vi.fn();
    render(
      <WebCitationsView
        onOpenWebUrl={onOpenWebUrl}
        grounding={{
          provider: "gemini",
          serviceLabel: "Google Gemini Search",
          channelKind: "native",
          searchCount: 1,
          persistAllowed: false,
          unverifiedNotice: "未能联网核实：部分查询受限。",
          citations: [
            {
              index: 1,
              title: "RFC 9110",
              url: "https://www.rfc-editor.org/rfc/rfc9110",
              provider: "gemini",
            },
            { index: 2, title: "Evil XSS", url: "javascript:alert(1)", provider: "gemini" },
          ],
          searchSuggestions: [{ label: "HTTP Semantics", url: "https://www.google.com/search?q=RFC+9110" }],
        }}
      />
    );

    expect(screen.getByText(/未能联网核实/)).toBeTruthy();
    expect(screen.queryByText(/Evil XSS/)).toBeNull();
    fireEvent.click(screen.getByText("RFC 9110"));
    expect(onOpenWebUrl).toHaveBeenCalledWith("https://www.rfc-editor.org/rfc/rfc9110");
    fireEvent.click(screen.getByText("HTTP Semantics"));
    expect(onOpenWebUrl).toHaveBeenCalledWith("https://www.google.com/search?q=RFC+9110");
    expect(screen.getByText(/不写入本地数据库/)).toBeTruthy();
  });

  it("renders retentionNotice even when persisted ephemeral grounding has zero citations", () => {
    render(
      <WebCitationsView
        grounding={{
          provider: "gemini",
          serviceLabel: "Gemini 原生搜索（Google Search）",
          channelKind: "native",
          searchCount: 1,
          persistAllowed: false,
          retentionNotice: "遵循 Gemini 服务条款：仅限当前会话展示。",
          citations: [],
        }}
      />
    );
    expect(screen.getByText(/仅限当前会话展示/)).toBeTruthy();
  });
});
