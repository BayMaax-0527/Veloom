import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type {
  ApiProviderProfile,
  ModelRetryPreviewResult,
  ModelRetryExecuteRequest,
  ProviderInfo,
  SessionRecord,
} from "@veloom/shared/Types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { BranchOriginBanner, ChildBranchesStrip, ModelRetryMenu } from "./ModelRetryMenu.js";

afterEach(() => {
  cleanup();
});

const readyApiProfile: ApiProviderProfile = {
  id: "openai-1",
  name: "OpenAI",
  protocol: "openai-compatible",
  baseUrl: "https://api.openai.com/v1",
  apiKey: "sk-openai-ready",
  models: ["gpt-4.1", "claude-sonnet-4"],
  defaultModel: "gpt-4.1",
  enabled: true,
};

const disabledApiProfile: ApiProviderProfile = {
  id: "disabled-1",
  name: "DisabledAPI",
  protocol: "openai-compatible",
  baseUrl: "https://example.com/v1",
  apiKey: "",
  models: ["disabled-model"],
  defaultModel: "disabled-model",
  enabled: false,
};

const acpProviders: ProviderInfo[] = [
  {
    id: "codex",
    label: "Codex CLI",
    vendor: "OpenAI",
    protocol: "acp-native",
    kind: "acp",
    cliInstalled: true,
    cliPath: "/usr/local/bin/codex",
    cliVersion: "1.0.0",
    adapterAvailable: true,
    launchCommand: "codex",
    launchArgs: [],
    ready: true,
  },
  {
    id: "unready-cli",
    label: "Unready CLI",
    vendor: "Other",
    protocol: "acp-native",
    kind: "acp",
    cliInstalled: false,
    cliPath: null,
    cliVersion: null,
    adapterAvailable: false,
    launchCommand: null,
    launchArgs: [],
    ready: false,
  },
];

describe("ModelRetryMenu & branch jump banners (B3-03 UI)", () => {
  it("lists only ready non-blocked models, defaults to new_branch, and blocks double-click submission", async () => {
    const preview: ModelRetryPreviewResult = {
      ok: true,
      historyMessageCount: 3,
      attachmentCount: 1,
      imageAttachmentCount: 0,
      hasLocalOnlyMaterial: false,
      subsequentTurnsCount: 1,
      sourceProviderLabel: "DeepSeek",
      sourceModelId: "deepseek-chat",
      targetProviderLabel: "OpenAI",
      targetModelId: "gpt-4.1",
      targetKind: "api",
      disclosureWarnings: ["目标模型服务商已变化，前 3 条对话历史及 1 个附件将发送给「OpenAI」。"],
    };
    const onRetryWithModel = vi.fn(async (_req: ModelRetryExecuteRequest) => true);
    const { restore } = installMockVeloomClient({
      providers: {
        list: async () => acpProviders,
        listApiProfiles: async () => [readyApiProfile, disabledApiProfile],
      },
      chat: {
        previewModelRetry: async () => preview,
      },
    });
    try {
      render(
        <ModelRetryMenu
          sessionId="sess-1"
          messageId="msg-2"
          currentProviderId="api:deepseek"
          currentModelId="deepseek-chat"
          onRetryWithModel={onRetryWithModel}
        />
      );

      fireEvent.click(screen.getByRole("button", { name: "换模型重答" }));
      await waitFor(() => {
        expect(screen.getByRole("menuitem", { name: /OpenAI · gpt-4\.1/ })).toBeTruthy();
      });
      // Blocked Claude model, disabled API profile, and unready CLI MUST NOT appear
      expect(screen.queryByText(/claude-sonnet-4/i)).toBeNull();
      expect(screen.queryByText(/DisabledAPI/)).toBeNull();
      expect(screen.queryByText(/Unready CLI/)).toBeNull();
      expect(screen.getByRole("menuitem", { name: /Codex CLI/ })).toBeTruthy();

      fireEvent.click(screen.getByRole("menuitem", { name: /OpenAI · gpt-4\.1/ }));
      await waitFor(() => {
        expect(screen.getByText("前 3 条消息")).toBeTruthy();
      });
      expect(screen.getByText(/目标模型服务商已变化/)).toBeTruthy();

      const confirmBtn = screen.getByRole("button", { name: "在新分支回答" });
      fireEvent.click(confirmBtn);
      fireEvent.click(confirmBtn);
      await waitFor(() => {
        expect(onRetryWithModel).toHaveBeenCalledTimes(1);
      });
      expect(onRetryWithModel.mock.calls[0]?.[0]).toMatchObject({
        sessionId: "sess-1",
        messageId: "msg-2",
        mode: "new_branch",
        target: { providerId: "api:openai-1", modelId: "gpt-4.1" },
      });
    } finally {
      restore();
    }
  });

  it("blocks confirmation when target model lacks vision capability for image attachments", async () => {
    const onRetryWithModel = vi.fn(async (_req: ModelRetryExecuteRequest) => true);
    const { restore } = installMockVeloomClient({
      providers: {
        list: async () => [],
        listApiProfiles: async () => [readyApiProfile],
      },
      chat: {
        previewModelRetry: async () => ({
          ok: false,
          error: "历史问题包含 1 张图片，但目标模型不支持识图",
          capabilityError: "历史问题包含 1 张图片，但目标模型不支持识图",
          historyMessageCount: 1,
          attachmentCount: 1,
          imageAttachmentCount: 1,
          hasLocalOnlyMaterial: false,
          subsequentTurnsCount: 0,
          sourceProviderLabel: "OpenAI",
          sourceModelId: "gpt-4.1",
          targetProviderLabel: "DeepSeek",
          targetModelId: "deepseek-chat",
          targetKind: "api",
          disclosureWarnings: [],
        }),
      },
    });
    try {
      render(<ModelRetryMenu sessionId="sess-1" messageId="msg-2" onRetryWithModel={onRetryWithModel} />);
      fireEvent.click(screen.getByRole("button", { name: "换模型重答" }));
      await waitFor(() => {
        expect(screen.getByRole("menuitem", { name: /OpenAI · gpt-4\.1/ })).toBeTruthy();
      });
      fireEvent.click(screen.getByRole("menuitem", { name: /OpenAI · gpt-4\.1/ }));
      await waitFor(() => {
        expect(screen.getByRole("alert").textContent).toContain("不支持识图");
      });
      expect((screen.getByRole("button", { name: "在新分支回答" }) as HTMLButtonElement).disabled).toBe(true);
    } finally {
      restore();
    }
  });

  it("renders bidirectional BranchOriginBanner and ChildBranchesStrip jump triggers", () => {
    const onJump = vi.fn();
    const branchSession: SessionRecord = {
      id: "sess-branch-1",
      projectId: "proj-1",
      providerId: "api:openai-1",
      modelId: "gpt-4.1",
      thoughtLevel: null,
      acpSessionId: null,
      title: "原问题（OpenAI · gpt-4.1）",
      groupId: null,
      pinned: false,
      archived: false,
      sortOrder: 0,
      parentSessionId: "sess-parent",
      parentMessageId: "msg-user-1",
      branchOriginMessageId: "msg-branch-user-1",
      branchModelLabel: "OpenAI · gpt-4.1",
      createdAt: "2026-12-22T00:00:00Z",
      updatedAt: "2026-12-22T00:00:00Z",
    };

    render(
      <div>
        <BranchOriginBanner session={branchSession} onJumpToParent={onJump} />
        <ChildBranchesStrip
          branches={[
            {
              sessionId: "sess-branch-1",
              title: branchSession.title,
              parentSessionId: "sess-parent",
              parentMessageId: "msg-user-1",
              branchOriginMessageId: "msg-branch-user-1",
              providerId: "api:openai-1",
              modelId: "gpt-4.1",
              branchModelLabel: "OpenAI · gpt-4.1",
              createdAt: "2026-12-22T00:00:00Z",
            },
          ]}
          onJumpToBranch={onJump}
        />
      </div>
    );

    fireEvent.click(screen.getByRole("button", { name: "回到原问题" }));
    expect(onJump).toHaveBeenCalledWith("sess-parent", "msg-user-1");

    fireEvent.click(screen.getByRole("button", { name: /查看分支回答 · OpenAI · gpt-4\.1/ }));
    expect(onJump).toHaveBeenCalledWith("sess-branch-1", "msg-branch-user-1");
  });
});
