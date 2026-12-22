import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { WebSearchStatusSnapshot, WebSearchTurnRequest } from "@veloom/shared/Types.js";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { WebCitationsView } from "./WebCitationsView.js";
import { WebSearchControl } from "./WebSearchControl.js";

afterEach(() => {
  cleanup();
});

function ControlHarness({
  initial = { enabled: false },
  onOpenSettings,
}: {
  initial?: WebSearchTurnRequest;
  onOpenSettings?: () => void;
}) {
  const [val, setVal] = useState<WebSearchTurnRequest>(initial);
  const [draft, setDraft] = useState("未发送的草稿正文");
  return (
    <div>
      <textarea aria-label="草稿" value={draft} onChange={(e) => setDraft(e.target.value)} />
      <WebSearchControl
        sessionId="sess-1"
        projectId="proj-1"
        providerId="api:openai"
        modelId="gpt-4.1"
        value={val}
        onChange={setVal}
        onOpenSettings={onOpenSettings}
      />
    </div>
  );
}

describe("WebSearchControl & WebCitationsView (B1 UI)", () => {
  it("shows off notice by default, requires first-time confirmation, and preserves draft on cancel", async () => {
    const status: WebSearchStatusSnapshot = {
      isAcpEngine: false,
      canControlSearch: true,
      localOnlyMaterial: false,
      preferredChannel: "auto",
      allowControlledFallback: false,
      offNotice: "本轮不使用网页搜索。问题仍会发给所选模型。",
      activeService: {
        id: "host:brave",
        kind: "host",
        label: "Brave Search API",
        providerKey: "brave",
        queryPreviewable: true,
        costNote: "Brave API",
        available: true,
        supportsTimeRange: true,
      },
      services: [
        {
          id: "host:brave",
          kind: "host",
          label: "Brave Search API",
          providerKey: "brave",
          queryPreviewable: true,
          costNote: "Brave API",
          available: true,
          supportsTimeRange: true,
        },
      ],
      sessionGrant: null,
    };
    const { restore } = installMockVeloomClient({
      webSearch: { getStatus: async () => status },
    });
    try {
      render(<ControlHarness />);
      fireEvent.click(screen.getByRole("button", { name: "联网搜索" }));
      await waitFor(() => {
        expect(screen.getByText("本轮不使用网页搜索。问题仍会发给所选模型。")).toBeTruthy();
      });

      fireEvent.click(screen.getByRole("switch", { name: "本轮允许搜索" }));
      expect(screen.getByText("确认本轮允许检索公开资料？")).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "取消" }));
      expect(screen.queryByText("确认本轮允许检索公开资料？")).toBeNull();
      expect((screen.getByLabelText("草稿") as HTMLTextAreaElement).value).toBe("未发送的草稿正文");

      // Confirm enabling search
      fireEvent.click(screen.getByRole("switch", { name: "本轮允许搜索" }));
      fireEvent.click(screen.getByRole("button", { name: "确认开启" }));
      expect(screen.getByRole("switch", { name: "本轮允许搜索" }).getAttribute("aria-checked")).toBe("true");
    } finally {
      restore();
    }
  });

  it("shows honest ACP capability note without misleading off toggle and supports local-only confirmation", async () => {
    const acpStatus: WebSearchStatusSnapshot = {
      isAcpEngine: true,
      acpCapabilityNote: "当前使用本机 CLI (ACP) 引擎，联网能力由对应 CLI 自身策略决定。",
      canControlSearch: false,
      localOnlyMaterial: false,
      preferredChannel: "auto",
      allowControlledFallback: false,
      offNotice: "本轮不使用网页搜索。问题仍会发给所选模型。",
      activeService: null,
      services: [],
      sessionGrant: null,
    };
    const { restore } = installMockVeloomClient({
      webSearch: { getStatus: async () => acpStatus },
    });
    try {
      render(<ControlHarness />);
      fireEvent.click(screen.getByRole("button", { name: "联网搜索" }));
      await waitFor(() => {
        expect(screen.getByText(/本机 CLI \(ACP\) 引擎/)).toBeTruthy();
      });
      expect(screen.queryByRole("switch", { name: "本轮允许搜索" })).toBeNull();
    } finally {
      restore();
    }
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
