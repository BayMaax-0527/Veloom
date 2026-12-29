import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { setActiveLocale } from "@veloom/shared/I18n.js";
import type { CoreProposal } from "@veloom/shared/LoomCoreTypes.js";
import type { DeliveryReview } from "@veloom/shared/LoomDelivery.js";
import type {
  LiteCardView,
  LiteFilePlan,
  LiteSearchHit,
  LiteSearchResult,
  LiteSupplementCandidate,
  LiteTurn,
  LiteWorkView,
} from "@veloom/shared/LoomLite";
import { formatTextHunksPreview } from "@veloom/shared/TolerantTextPatch.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatSecondaryActions } from "../app/UseChatSecondaryActions.js";
import type { AgentController } from "../app/UseProactiveAgent.js";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { ReviewContent } from "./CoreDeliveryReviewParts.js";
import { FloatingToastViewport } from "./FloatingToast.js";
import { LoomiTurnCards } from "./LoomiCards.js";
import styles from "./LoomiCards.module.css";
import { LoomiDismissActionButton } from "./LoomiDismissFeedback.js";
import { LoomiMultiBriefCard } from "./LoomiMultiBriefCard.js";
import { Workbook } from "./LoomiProducts.js";
import { LoomiSupplementCandidates } from "./LoomiSupplementCandidates.js";
import { LoomiTimelineSearchBar } from "./LoomiTimelineSearchBar.js";
import { DeliverableCard } from "./RightAgentWorkCards.js";
import { WorkSources } from "./RightAgentWorkEditors.js";
import { RightAgentWorkTab } from "./RightAgentWorkTab.js";

let restoreClient: (() => void) | null = null;

afterEach(() => {
  for (const btn of document.querySelectorAll<HTMLButtonElement>(".vl-floating-toast-close")) {
    fireEvent.click(btn);
  }
  cleanup();
  setActiveLocale("zh-CN");
  vi.restoreAllMocks();
  restoreClient?.();
  restoreClient = null;
});

function makeAgent(overrides: Partial<AgentController> = {}): AgentController {
  return {
    view: { turns: [], cards: [], work: [], gaps: [] },
    pending: undefined,
    chatPending: false,
    submittingChatKey: null,
    setSubmittingChatKey: vi.fn(),
    pendingChat: undefined,
    product: undefined,
    stop: vi.fn(async () => {}),
    error: "",
    setError: vi.fn(),
    filter: "all",
    setFilter: vi.fn(),
    selection: undefined,
    focusedDomain: "work",
    focus: vi.fn(),
    focusWork: vi.fn(),
    card: undefined,
    work: undefined,
    run: vi.fn(async () => true),
    create: vi.fn(async () => true),
    refresh: vi.fn(async () => {}),
    brief: undefined,
    setBrief: vi.fn(),
    searchOpen: false,
    setSearchOpen: vi.fn(),
    searchTimeline: vi.fn(async () => null),
    jumpToTurn: vi.fn(async () => ({ found: true })),
    returnToLatest: vi.fn(async () => {}),
    returnToOrigin: vi.fn(async () => {}),
    canReturnOrigin: false,
    windowAnchor: null,
    highlightedTurnId: null,
    clearHighlight: vi.fn(),
    draft: "",
    setDraft: vi.fn(),
    attachments: [],
    setAttachments: vi.fn(),
    mode: "chat",
    setMode: vi.fn(),
    domain: "work",
    setDomain: vi.fn(),
    canLoad: false,
    loadMore: vi.fn(),
    ...overrides,
  } as unknown as AgentController;
}

function makeCard(overrides: Partial<LiteCardView> = {}): LiteCardView {
  return {
    id: "card-1",
    domain: "work",
    title: "测试事项",
    statusBadge: "待核对",
    preparedSummary: "",
    facets: {},
    citations: [],
    facts: [],
    state: "open",
    updatedAt: 1734000000000,
    ...overrides,
  };
}

function makeTurn(overrides: Partial<LiteTurn> = {}): LiteTurn {
  return {
    id: "turn-1",
    role: "assistant_proactive",
    text: "简报",
    createdAt: 1734000000000,
    domain: "work",
    unread: false,
    ...overrides,
  };
}

function makeWork(overrides: Partial<LiteWorkView> = {}): LiteWorkView {
  return {
    id: "work-1",
    revision: 1,
    kind: "owner_todo",
    domain: "work",
    title: "审批合同",
    progress: "open",
    note: "",
    muted: false,
    paths: [],
    citations: [],
    updatedAt: 1734000000000,
    ...overrides,
  };
}

function makeSupplementCandidate(overrides: Partial<LiteSupplementCandidate> = {}): LiteSupplementCandidate {
  return {
    id: "cand-1",
    code: "ab12cd34",
    projectId: "proj-1",
    projectName: "星海工程",
    relativePath: "finance/budget.md",
    label: "星海工程 / finance/budget.md",
    purpose: "核对二期预算底价",
    domain: "work",
    ...overrides,
  };
}

describe("Loomi Memory V2 UI audit fixes", () => {
  it("P1-13: ReviewContent renders every replace_hunks deletion in <del>, replacements in <ins>, and omits empty deletion <ins>", () => {
    const body = formatTextHunksPreview([
      { before: "旧条款一", after: "新条款一" },
      { before: "待删冗余段落", after: "" },
      { before: "旧条款三", after: "新条款三" },
    ]);
    const view: DeliveryReview = {
      reviewId: "rev-hunks",
      kind: "patch",
      title: "批量修订合同",
      target: "contract.md",
      from: "星海工程",
      subject: "contract.md",
      body,
      risk: "",
      expiresAt: "2026-12-30T00:00:00.000Z",
      item: { id: "card-1", proposal: "prop-1", revision: 1 },
    };
    const proposal: Pick<
      CoreProposal,
      "id" | "kind" | "state" | "targetRef" | "refs" | "body" | "target" | "title" | "risk" | "edited"
    > = {
      id: "prop-1",
      kind: "patch",
      state: "preview",
      refs: [],
      body,
      risk: "",
      target: "contract.md",
      title: "批量修订合同",
      edited: false,
    };

    const { container } = render(<ReviewContent entry={{ view, proposal }} />);
    const dels = [...container.querySelectorAll("del")].map((el) => el.textContent);
    const inss = [...container.querySelectorAll("ins")].map((el) => el.textContent);

    expect(dels).toEqual(["− 旧条款一", "− 待删冗余段落", "− 旧条款三"]);
    expect(inss).toEqual(["+ 新条款一", "+ 新条款三"]);
    expect(inss.join("\n")).not.toContain("待删冗余段落");
    expect(inss.join("\n")).not.toContain("旧条款三");
    expect(inss.join("\n")).not.toContain("@@");
  });

  it("P1-14: Workbook branches cleanly on append_detail_row, update_cells, and move_detail without negative equations", () => {
    const appendPlan: LiteFilePlan = {
      id: "plan-append",
      revision: 1,
      fileRef: "o-xlsx",
      verified: true,
      intent: { op: "append_detail_row", sheet: "采购明细", values: ["服务器采购", 150000] },
      workbook: {
        source: "采购明细",
        row: 5,
        destination: "采购明细",
        cells: [
          { label: "项目", value: "服务器采购" },
          { label: "金额", value: "150000" },
        ],
        totals: [{ label: "金额", before: 700000, remaining: 850000, moved: -150000 }],
      },
    };
    const updatePlan: LiteFilePlan = {
      id: "plan-update",
      revision: 1,
      fileRef: "o-xlsx",
      verified: true,
      intent: {
        op: "update_cells",
        sheet: "采购明细",
        rowRef: "4",
        edits: [{ columnHeader: "金额", beforeValue: 200000, afterValue: 100000 }],
      },
      workbook: {
        source: "采购明细",
        row: 4,
        destination: "采购明细",
        cells: [{ label: "金额", value: "200000 → 100000" }],
        totals: [{ label: "金额", before: 700000, remaining: 600000, moved: 100000 }],
      },
    };
    const movePlan: LiteFilePlan = {
      id: "plan-move",
      revision: 1,
      fileRef: "o-xlsx",
      verified: true,
      intent: { op: "move_detail", rowRef: "5", destinationSheet: "归档" },
      workbook: {
        source: "采购明细",
        row: 5,
        destination: "归档",
        cells: [{ label: "项目", value: "服务器采购" }],
        totals: [{ label: "金额", before: 700000, remaining: 550000, moved: 150000 }],
      },
    };

    const { rerender, container } = render(<Workbook plan={appendPlan} />);
    expect(screen.getByText("采购明细 追加第 5 行明细")).toBeTruthy();
    expect(container.textContent).toContain("700,000");
    expect(container.textContent).toContain("→ 850,000");
    expect(container.textContent).toContain("(+150,000)");
    expect(container.textContent).not.toContain("+ -150,000");
    expect(container.textContent).not.toContain("= 850,000");

    // Compact append mode: sheet name shown once, clean delta
    rerender(<Workbook plan={appendPlan} compact />);
    expect(container.textContent?.match(/采购明细/g)?.length).toBe(1);
    expect(container.textContent).toContain("追加第 5 行");
    expect(container.textContent).toContain("700,000 → 850,000 (+150,000)");

    // Update cells detail mode: negative delta uses clean minus sign
    rerender(<Workbook plan={updatePlan} />);
    expect(screen.getByText("采购明细 第 4 行单元格更新")).toBeTruthy();
    expect(container.textContent).toContain("→ 600,000");
    expect(container.textContent).toContain("(−100,000)");

    // Move detail preserves move equation
    rerender(<Workbook plan={movePlan} />);
    expect(screen.getByText("采购明细 第 5 行 → 归档")).toBeTruthy();
    expect(container.textContent).toContain("= 550,000");
    expect(container.textContent).toContain("+ 150,000");

    // English locale parity check
    setActiveLocale("en-US");
    rerender(<Workbook plan={appendPlan} />);
    expect(screen.getByText("采购明细 append row 5")).toBeTruthy();
  });

  it("P1-15: LoomiDismissActionButton gates mute-similar toast on citable sources and reports errors on failed mute", async () => {
    const close = vi.fn();
    const run = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const citedCard = makeCard({
      id: "card-cited",
      workId: "work-1",
      citations: [{ originalId: "orig-1", title: "周报邮件" }],
    });

    const { rerender } = render(
      <>
        <FloatingToastViewport scope="app" />
        <LoomiDismissActionButton card={citedCard} pending={false} run={run} close={close} />
      </>
    );

    fireEvent.click(screen.getByRole("button", { name: "忽略并静音" }));
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    const routeBtn = await screen.findByRole("button", { name: "此类动态改为汇总提醒" });
    fireEvent.click(routeBtn);

    await waitFor(() =>
      expect(run).toHaveBeenCalledWith({ op: "dismiss", cardId: "card-cited", muteTopic: true })
    );
    expect((await screen.findByRole("alert")).textContent).toContain("未能将此类动态改为汇总提醒");
    expect(screen.queryByText("已将此类动态改为汇总提醒")).toBeNull();

    // Successful muteTopic pushes success toast
    const okRun = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(true);
    rerender(
      <>
        <FloatingToastViewport scope="app" />
        <LoomiDismissActionButton card={citedCard} pending={false} run={okRun} close={close} />
      </>
    );
    fireEvent.click(screen.getByRole("button", { name: "忽略并静音" }));
    fireEvent.click(await screen.findByRole("button", { name: "此类动态改为汇总提醒" }));
    expect(await screen.findByText("已将此类动态改为汇总提醒")).toBeTruthy();

    // Card without any citations must NOT offer the mute-similar action
    const uncitedRun = vi.fn().mockResolvedValue(true);
    const uncitedCard = makeCard({ id: "card-no-cites", citations: [] });
    rerender(
      <>
        <FloatingToastViewport scope="app" />
        <LoomiDismissActionButton card={uncitedCard} pending={false} run={uncitedRun} close={close} />
      </>
    );
    fireEvent.click(screen.getByRole("button", { name: "忽略这条建议" }));
    await waitFor(() => expect(uncitedRun).toHaveBeenCalledWith({ op: "dismiss", cardId: "card-no-cites" }));
    expect(screen.queryByRole("button", { name: "此类动态改为汇总提醒" })).toBeNull();
  });

  it("P2-14 & P3-6: LoomiSupplementCandidates uses single offer-level Decline, non-pointer row, error toast, and mounts in MultiBrief + focused RightAgentWorkTab", async () => {
    const candA = makeSupplementCandidate({
      id: "cand-a",
      code: "f00dbabe",
      relativePath: "finance/q4-a.md",
      label: "星海工程 / finance/q4-a.md",
    });
    const candB = makeSupplementCandidate({
      id: "cand-b",
      code: "f00dbabe",
      relativePath: "finance/q4-b.md",
      label: "星海工程 / finance/q4-b.md",
    });
    const run = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const cardWithSupps = makeCard({
      id: "card-supp",
      title: "核对二期底价",
      supplementCandidates: [candA, candB],
      facets: {
        supplementCandidates: [candA, candB],
        filePlans: [
          {
            id: "plan-text-1",
            revision: 1,
            fileRef: "orig-doc",
            title: "项目说明.md",
            intent: { op: "replace_hunks", hunks: [{ before: "旧句", after: "" }] },
            verified: true,
          },
        ],
      },
    });
    const agent = makeAgent({
      run,
      card: cardWithSupps,
      view: { turns: [], cards: [cardWithSupps], work: [], gaps: [] },
    });

    const { container } = render(
      <>
        <FloatingToastViewport scope="app" />
        <LoomiSupplementCandidates card={cardWithSupps} agent={agent} />
      </>
    );

    // Only ONE offer-level decline button for the 2 sibling candidates sharing code `f00dbabe`
    const declineBtns = screen.getAllByRole("button", { name: "拒绝本次补查" });
    expect(declineBtns).toHaveLength(1);
    const approveBtns = screen.getAllByRole("button", { name: "允许单次读取" });
    expect(approveBtns).toHaveLength(2);
    // Non-pointer `.supplementMain` container (must NOT reuse clickable `.subMain`)
    expect(container.querySelector(`.${styles.supplementMain}`)).toBeTruthy();
    expect(container.querySelector(`.${styles.subMain}`)).toBeNull();

    // Failed approve pushes error toast
    fireEvent.click(approveBtns[1]!);
    await waitFor(() =>
      expect(run).toHaveBeenCalledWith(
        expect.objectContaining({
          op: "approve_supplement",
          candidateId: "cand-b",
          relativePath: "finance/q4-b.md",
        })
      )
    );
    expect((await screen.findByRole("alert")).textContent).toContain("补查操作未能完成");

    // Successful offer-level decline calls backend with decline: true
    fireEvent.click(declineBtns[0]!);
    await waitFor(() =>
      expect(run).toHaveBeenCalledWith(
        expect.objectContaining({ op: "approve_supplement", code: "f00dbabe", decline: true })
      )
    );

    // MultiBrief mounts LoomiSupplementCandidates and uses document icon (NOT sheet icon) for text replace_hunks
    const secondCard = makeCard({ id: "card-2", title: "常规事项" });
    const briefRender = render(
      <LoomiMultiBriefCard cards={[cardWithSupps, secondCard]} agent={agent} turn={makeTurn()} />
    );
    expect(within(briefRender.container).getByText("待核实 2 份文件")).toBeTruthy();
    expect(within(briefRender.container).getByRole("button", { name: "拒绝本次补查" })).toBeTruthy();
    expect(briefRender.container.querySelector(`.${styles.subIconDoc}`)).toBeTruthy();
    expect(briefRender.container.querySelector(`.${styles.subIconSheet}`)).toBeNull();

    // Focused RightAgentWorkTab deliverable view still mounts LoomiSupplementCandidates
    const mock = installMockVeloomClient();
    restoreClient = mock.restore;
    const focusedAgent = makeAgent({
      card: cardWithSupps,
      selection: { cardId: cardWithSupps.id, productId: "plan-text-1" },
      view: { turns: [], cards: [cardWithSupps], work: [], gaps: [] },
    });
    const tabRender = render(<RightAgentWorkTab agent={focusedAgent} refreshSignal={0} />);
    expect(within(tabRender.container).getByRole("button", { name: "拒绝本次补查" })).toBeTruthy();
  });

  it("P1-16 & P2-15: RightAgentWorkTab preserves fact-inspect badge/actions, renders Advice pros/risk/unknowns, and disables real stale history cards", () => {
    const factInspectCard = makeCard({
      id: "fact-inspect:fact-99",
      state: "superseded",
      statusBadge: "仅本机",
      title: "偏好核查",
      facets: {
        memoryInspect: ["fact-99"],
        advice: {
          summary: "建议分两阶段推进",
          options: [
            {
              id: "opt-a",
              title: "方案 A：先行试点",
              recommended: true,
              pros: "风险可控且回滚成本低",
              risk: "首月覆盖率偏低",
            },
          ],
          unknowns: ["法务合规最终签批日期尚未确认"],
        },
      },
      facts: [
        {
          id: "fact-99",
          text: "给张总发邮件需附一页摘要",
          validFrom: 1734000000000,
          createdAt: 1734000000000,
          factKind: "preference",
          basisKind: "inferred",
          preferenceEvidenceCount: 3,
          ownerCorrection: true,
          citations: [],
        },
      ],
    });
    const run = vi.fn(async () => true);
    const agent = makeAgent({ card: factInspectCard, run });
    const { rerender } = render(<RightAgentWorkTab agent={agent} refreshSignal={0} />);

    // Preserves "仅本机" instead of overwriting with "历史版本"
    expect(screen.getByText("仅本机")).toBeTruthy();
    expect(screen.queryByText("历史版本")).toBeNull();
    // Renders Advice rich fields
    expect(screen.getByText("推荐")).toBeTruthy();
    expect(screen.getByText("优势：风险可控且回滚成本低")).toBeTruthy();
    expect(screen.getByText("风险：首月覆盖率偏低")).toBeTruthy();
    expect(screen.getByText("待核实 / 不确定项")).toBeTruthy();
    expect(screen.getByText("法务合规最终签批日期尚未确认")).toBeTruthy();
    // Fact-level controls remain enabled on fact-inspect cards while card-level dismiss stays hidden
    expect(screen.getByRole("button", { name: "更正记忆" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "停止采用" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "撤销更正" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "忽略这条建议" })).toBeNull();

    // Real superseded historical card shows "历史版本" and hides fact mutation actions
    const staleHistoryCard = makeCard({
      id: "card-old-version",
      state: "superseded",
      statusBadge: "待核对",
      facts: factInspectCard.facts,
    });
    rerender(
      <RightAgentWorkTab
        agent={makeAgent({ card: staleHistoryCard, selection: { cardId: staleHistoryCard.id, basis: true } })}
        refreshSignal={0}
      />
    );
    expect(screen.getByText("历史版本")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "更正记忆" })).toBeNull();
  });

  it("P1-16: LoomiTimelineSearchBar guards await agent.refresh() against stale race and UseChatSecondaryActions calls refreshLoom without fake window focus", async () => {
    let resolveRefresh!: () => void;
    const refreshPromise = new Promise<void>((res) => {
      resolveRefresh = res;
    });
    const hit: LiteSearchHit = {
      id: "loom2:fact:f-race",
      kind: "fact",
      targetId: "fact:f-race",
      cardId: "fact-inspect:f-race",
      domain: "work",
      createdAt: 1734000000000,
      title: "预算规则",
      subtitle: "工作记忆",
      hasDeliverables: false,
    };
    const searchRes: LiteSearchResult = {
      hits: [hit],
      indexing: {
        complete: true,
        indexedTurns: 1,
        totalTurns: 1,
        indexedCards: 1,
        totalCards: 1,
        pendingDirty: 0,
      },
    };
    const focus = vi.fn();
    const refresh = vi.fn(() => refreshPromise);
    const searchTimeline = vi.fn(async () => searchRes);
    const agent = makeAgent({ focus, refresh, searchTimeline });
    const onOpenRightPane = vi.fn();

    render(<LoomiTimelineSearchBar agent={agent} onClose={vi.fn()} onOpenRightPane={onOpenRightPane} />);
    const option = await screen.findByRole("option");
    fireEvent.click(option);
    expect(refresh).toHaveBeenCalledTimes(1);

    // Mutate query while refresh() is still pending -> stale click must NOT focus or open pane!
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "新查询" } });
    await act(async () => {
      resolveRefresh();
      await refreshPromise;
    });
    expect(focus).not.toHaveBeenCalled();
    expect(onOpenRightPane).not.toHaveBeenCalled();

    // UseChatSecondaryActions calls explicit refreshLoom and NEVER dispatches fake window "focus"
    const focusEventSpy = vi.fn();
    window.addEventListener("focus", focusEventSpy);
    const refreshLoom = vi.fn();
    const focusLoomSelection = vi.fn();
    try {
      const actions = createChatSecondaryActions({
        navTab: "loom",
        activeProject: null,
        activeProjectId: null,
        activeProjectPathRef: { current: undefined },
        displayedProjectId: { current: null },
        activeSessionId: null,
        activeSessionRef: { current: null },
        searchQuery: "",
        setSearchQuery: vi.fn(),
        pendingJumpSessionIdRef: { current: null },
        setActiveProjectId: vi.fn(),
        setActiveSessionId: vi.fn(),
        setSessions: vi.fn(),
        setMessages: vi.fn(),
        setAttachments: vi.fn(),
        isStreaming: false,
        sendingRef: { current: new Set() },
        compactingSession: false,
        setCompactingSession: vi.fn(),
        pendingPermission: null,
        setPendingPermissionsBySession: vi.fn(),
        setErrorText: vi.fn(),
        setMessageTarget: vi.fn(),
        stickToBottomRef: { current: true },
        setShowRightPane: vi.fn(),
        setRequestedFilePath: vi.fn(),
        setNavTab: vi.fn(async () => true),
        recordVisit: vi.fn(),
        openSpaceFile: vi.fn(),
        openInboxDate: vi.fn(),
        focusTodoAction: vi.fn(),
        focusLoomSelection,
        refreshLoom,
        flashSessionToast: vi.fn(),
      });
      await actions.handleOpenSearchItem(
        {
          id: "loom2:fact:f-42",
          kind: "loom_note",
          targetId: "fact:f-42",
          cardId: "fact-inspect:f-42",
          title: "预算规则",
          subtitle: "记忆",
        },
        "预算"
      );
      expect(focusLoomSelection).toHaveBeenCalledWith(
        expect.objectContaining({ cardId: "fact-inspect:f-42", basis: true })
      );
      expect(refreshLoom).toHaveBeenCalledTimes(1);
      expect(focusEventSpy).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("focus", focusEventSpy);
    }
  });

  it("P2-15 & P3-6: LoomiTurnCards & DeliverableCard omit blank deletion rows, render recommended tag + doc icon, and WorkSources renders https publicEvidence links", () => {
    const deletePlan: LiteFilePlan = {
      id: "plan-del",
      revision: 1,
      fileRef: "orig-md",
      title: "需求说明.md",
      intent: { op: "replace_text", before: "冗余废话", after: "" },
      verified: true,
    };
    const card = makeCard({
      id: "card-del",
      workId: "work-1",
      title: "精简需求文档",
      facets: {
        filePlans: [deletePlan],
        advice: {
          options: [{ id: "o1", title: "精简表述", recommended: true }],
        },
      },
    });
    const agent = makeAgent({ view: { turns: [], cards: [card], work: [makeWork()], gaps: [] } });

    const turnRender = render(<LoomiTurnCards cards={[card]} agent={agent} turn={makeTurn()} />);
    expect(within(turnRender.container).getByText("推荐")).toBeTruthy();
    expect(turnRender.container.querySelector(`.${styles.diffDel}`)?.textContent).toBe("− 冗余废话");
    expect(turnRender.container.querySelector(`.${styles.diffAdd}`)).toBeNull();
    // Text plan uses neutral document icon tone, NOT green spreadsheet tone
    expect(turnRender.container.querySelector(`.${styles.toneDoc}`)).toBeTruthy();
    expect(turnRender.container.querySelector(`.${styles.toneSheet}`)).toBeNull();

    const mock = installMockVeloomClient();
    restoreClient = mock.restore;
    const delivRender = render(
      <DeliverableCard
        agent={agent}
        card={card}
        product={deletePlan}
        history={{ items: [], loading: false, refresh: vi.fn(async () => {}), error: "" } as never}
        editProduct={vi.fn()}
      />
    );
    expect(delivRender.container.querySelector(`.${styles.diffDel}`)?.textContent).toBe("− 冗余废话");
    expect(delivRender.container.querySelector(`.${styles.diffAdd}`)).toBeNull();

    // WorkSources renders https:// publicEvidence links and excludes non-https links
    const srcRender = render(
      <WorkSources
        list={[
          {
            originalId: "orig-pub",
            title: "外部核实记录",
            quote: "申报顺延",
            publicEvidence: [
              {
                url: "https://notice.gov.cn/2026/bid",
                title: "主管部门公告",
                quote: "顺延至12月18日",
              },
              {
                url: "javascript:alert(1)",
                title: "恶意链接",
                quote: "忽略",
              },
            ],
          },
        ]}
      />
    );
    const link = srcRender.getByRole("link", { name: "主管部门公告" });
    expect(link.getAttribute("href")).toBe("https://notice.gov.cn/2026/bid");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(srcRender.queryByText("恶意链接")).toBeNull();
  });
});
