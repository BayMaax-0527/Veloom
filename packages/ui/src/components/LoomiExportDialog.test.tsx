import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { VeloomApi } from "@veloom/shared/BridgeTypes.js";
import type { LoomBriefExportPreview, LoomBriefExportResult } from "@veloom/shared/LoomBriefExportTypes.js";
import type { CoreState } from "@veloom/shared/LoomCoreTypes.js";
import type { LiteTurn, LiteView } from "@veloom/shared/LoomLite.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useProactiveAgent } from "../app/UseProactiveAgent.js";
import {
  createMockVeloomClient,
  installMockVeloomClient,
  VeloomClientProvider,
} from "../services/VeloomClient.js";
import { LoomiExportDialog } from "./LoomiExportDialog.js";
import { ProactiveAgentView } from "./ProactiveAgentView.js";

afterEach(cleanup);

function makePreview(
  overrides?: Partial<Extract<LoomBriefExportPreview, { ok: true }>>
): LoomBriefExportPreview {
  return {
    ok: true,
    mode: "turn",
    isCompiledDaily: false,
    title: "2026 Q2 采购比价汇总",
    domain: "work",
    versionDigest: "digest-v1",
    sensitiveNotices: ["检测到敏感合同条款提示（不写入导出正文）"],
    redactedCredentialsCount: 1,
    counts: {
      turns: 1,
      body: 1,
      tables: 1,
      artifacts: 1,
      charts: 1,
      events: 1,
      sources: 1,
      replyDrafts: 1,
    },
    items: [],
    ...overrides,
  };
}

function makeMockClient(opts: {
  previewBriefExport: (
    input: import("@veloom/shared/LoomBriefExportTypes.js").LoomBriefExportPreviewRequest
  ) => Promise<LoomBriefExportPreview>;
  exportBrief: (
    input: import("@veloom/shared/LoomBriefExportTypes.js").LoomBriefExportRequest
  ) => Promise<LoomBriefExportResult>;
}): VeloomApi {
  return createMockVeloomClient({
    loom2: {
      core: {
        previewBriefExport: (input) => opts.previewBriefExport(input),
        exportBrief: (input) => opts.exportBrief(input),
      },
    },
  });
}

function ProactiveExportHarness({ snapshot }: { snapshot: CoreState }) {
  const agent = useProactiveAgent(true, 0);
  return (
    <ProactiveAgentView
      agent={agent}
      snapshot={snapshot}
      defaultDomain="work"
      enterKeyMode="enter"
      running={false}
      onSettings={vi.fn()}
      onRun={vi.fn().mockResolvedValue(undefined)}
      onRefresh={vi.fn().mockResolvedValue(undefined)}
    />
  );
}

describe("B4-02 LoomiExportDialog & ProactiveAgentView export entrypoints", () => {
  it("keeps reply drafts unchecked by default with unsent badge, isolates sensitive notices, switches to compiled daily, and renders partial failures truthfully", async () => {
    const previewBriefExport = vi
      .fn()
      .mockResolvedValueOnce(makePreview())
      .mockResolvedValueOnce(
        makePreview({
          mode: "compiled_daily",
          isCompiledDaily: true,
          title: "2026-05-16 汇编日报",
          counts: {
            turns: 3,
            body: 3,
            tables: 0,
            artifacts: 0,
            charts: 0,
            events: 0,
            sources: 1,
            replyDrafts: 0,
          },
        })
      );
    const partialResult: LoomBriefExportResult = {
      status: "partial",
      format: "pdf",
      isCompiledDaily: false,
      folder: "/tmp/exports",
      writtenFiles: [{ relativePath: "chart-1.png", kind: "image", sha256: "abc", bytes: 1024 }],
      failedItems: [{ label: "2026 Q2 采购比价汇总", issue: "unavailable" }],
      unverifiedItems: [{ label: "校验项", file: "Veloom-导出-2026.pdf", issue: "unverified" }],
      error: "部分文件已写入，但另有失败或待核对项，请逐项检查后再分享。",
    };
    const exportBrief = vi
      .fn()
      .mockResolvedValueOnce({
        status: "canceled",
        format: "docx",
        isCompiledDaily: false,
        writtenFiles: [],
        failedItems: [],
        unverifiedItems: [],
      })
      .mockResolvedValueOnce(partialResult);

    const client = makeMockClient({ previewBriefExport, exportBrief });
    const onSwitchScope = vi.fn();
    const onClose = vi.fn();

    const { rerender } = render(
      <VeloomClientProvider client={client}>
        <LoomiExportDialog
          scope={{ mode: "turn", turnId: "turn-1" }}
          compileDateFallback="2026-05-16"
          onSwitchScope={onSwitchScope}
          onClose={onClose}
        />
      </VeloomClientProvider>
    );

    await screen.findByText("2026 Q2 采购比价汇总");

    // Sensitive notice isolated from body
    expect(screen.getByText(/敏感信息提示（与正文隔离，不写入导出文件）/)).toBeTruthy();
    expect(screen.getByText(/检测到敏感合同条款提示/)).toBeTruthy();
    expect(screen.getByText(/已自动过滤 1 处潜在密钥或凭据片段/)).toBeTruthy();

    // Reply draft checkbox is unchecked by default and carries "未发送" badge
    const draftCheckbox = screen.getByLabelText(/回信草稿/) as HTMLInputElement;
    expect(draftCheckbox.checked).toBe(false);
    expect(screen.getByText("未发送")).toBeTruthy();
    const bodyCheckbox = screen.getByLabelText(/正文内容/) as HTMLInputElement;
    expect(bodyCheckbox.checked).toBe(true);

    // Sensitive notices require explicit acknowledgment before export
    const exportBtn = screen.getByRole("button", { name: "选择文件夹并导出" });
    expect(exportBtn.hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByLabelText(/我已了解以上敏感提示/));
    expect(exportBtn.hasAttribute("disabled")).toBe(false);

    // Choose Word format and cancel export -> dialog stays open cleanly with no error banner
    fireEvent.click(screen.getByRole("radio", { name: /Word/ }));
    fireEvent.click(exportBtn);
    await waitFor(() => expect(exportBrief).toHaveBeenCalledTimes(1));
    expect(exportBrief.mock.calls[0]?.[0]).toMatchObject({
      format: "docx",
      versionDigest: "digest-v1",
      include: expect.objectContaining({ body: true, tables: true, charts: true, replyDrafts: false }),
    });
    expect(screen.queryByText(/部分文件已写入/)).toBeNull();

    // Opt into replyDrafts, select PDF, export -> partial failure displays written, failed & unverified items
    fireEvent.click(draftCheckbox);
    expect(draftCheckbox.checked).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: /PDF/ }));
    fireEvent.click(screen.getByRole("button", { name: "选择文件夹并导出" }));
    await screen.findByText(/部分文件已写入/);
    expect(screen.getByText(/已生成：chart-1\.png/)).toBeTruthy();
    expect(screen.getByText(/未写入：2026 Q2 采购比价汇总/)).toBeTruthy();
    expect(screen.getByText(/待核对：Veloom-导出-2026\.pdf/)).toBeTruthy();

    // Switch to compiled daily
    fireEvent.click(screen.getByRole("button", { name: "按当日记录汇编导出" }));
    expect(onSwitchScope).toHaveBeenCalledWith({
      mode: "compiled_daily",
      date: "2026-05-16",
      domain: "all",
    });

    rerender(
      <VeloomClientProvider client={client}>
        <LoomiExportDialog
          scope={{ mode: "compiled_daily", date: "2026-05-16", domain: "all" }}
          onSwitchScope={onSwitchScope}
          onClose={onClose}
        />
      </VeloomClientProvider>
    );
    await screen.findByText("按时间顺序离线汇编");
    expect(screen.getByText("汇编")).toBeTruthy();
  });

  it("exposes Export Turn and Export Brief triggers in ProactiveAgentView without adding header buttons", async () => {
    const previewBriefExport = vi.fn().mockResolvedValue(makePreview({ mode: "brief", title: "今日简报" }));
    const turn: LiteTurn = {
      id: "digest:work:2026-05-15",
      domain: "work",
      role: "assistant_proactive",
      text: "今日重点简报内容",
      unread: false,
      createdAt: new Date(2026, 4, 15, 9, 0, 0).getTime(),
    };
    const view: LiteView = {
      turns: [turn],
      cards: [
        {
          id: "c1",
          domain: "work",
          turnId: turn.id,
          title: "采购事项一",
          statusBadge: "待确认",
          preparedSummary: "报价待确认",
          citations: [],
          facts: [],
          state: "open",
          facets: {},
          updatedAt: turn.createdAt,
        },
        {
          id: "c2",
          domain: "work",
          turnId: turn.id,
          title: "采购事项二",
          statusBadge: "待审核",
          preparedSummary: "合同待审核",
          citations: [],
          facts: [],
          state: "open",
          facets: {},
          updatedAt: turn.createdAt,
        },
      ],
      work: [],
      gaps: [],
      more: false,
      models: [],
    };

    const client = createMockVeloomClient({
      loom2: {
        core: {
          lite: async () => view,
          previewBriefExport: (input) => previewBriefExport(input),
        },
      },
    });
    installMockVeloomClient(client);

    const snapshot: CoreState = {
      options: {
        enabled: true,
        revision: 1,
        selection: {
          name: "林岚",
          role: "采购负责人",
          rules: "",
          captures: false,
          projectIds: [],
          chatIds: [],
          paused: [],
          mailIds: [],
          calendarIds: [],
          connectors: [],
        },
        sources: [],
        projects: [],
        mail: [],
        calendars: [],
        connectors: [],
        provider: "openai",
        model: "gpt-4.1",
        unavailable: "",
      },
      coverage: [],
      actions: [],
      documents: [],
    };

    render(
      <VeloomClientProvider client={client}>
        <ProactiveExportHarness snapshot={snapshot} />
      </VeloomClientProvider>
    );

    await screen.findByRole("button", { name: "导出本轮" });
    const briefBtn = screen.getByRole("button", { name: "导出简报" });
    fireEvent.click(briefBtn);
    await waitFor(() =>
      expect(previewBriefExport).toHaveBeenCalledWith({
        scope: { mode: "brief", turnId: "digest:work:2026-05-15" },
      })
    );
    await screen.findByRole("dialog", { name: "导出已有成果" });
  });
});
