// @vitest-environment happy-dom

import type { LiteRequest, LiteView } from "@veloom/shared/LoomLite.js";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { LoomiMemoryDrawer } from "./LoomiMemoryDrawer.js";
import { LoomiPreMeetingSheet } from "./LoomiPreMeetingSheet.js";

const now = Date.parse("2026-12-31T10:00:00+08:00");
let restoreMock: (() => void) | null = null;
let calls: LiteRequest[] = [];

beforeEach(() => {
  calls = [];
  restoreMock = installMockVeloomClient({
    loom2: {
      core: {
        lite: vi.fn(async (req: LiteRequest): Promise<LiteView> => {
          calls.push(req);
          if (req.op === "memoryDrawer") {
            return {
              turns: [],
              cards: [],
              work: [],
              gaps: [],
              memoryDrawer: {
                domain: req.domain ?? "work",
                generatedAt: now,
                rulesAndPreferences: [
                  {
                    id: "f-pref-1",
                    text: "给总监发汇报时先给三点结论。",
                    validFrom: now - 3600_000,
                    createdAt: now - 3600_000,
                    factKind: "preference",
                    basisKind: "inferred",
                    scopeTarget: "director@corp.example",
                    preferenceEvidenceCount: 2,
                    citations: [],
                  },
                ],
                keyFacts: [
                  {
                    id: "f-fact-1",
                    text: "发布窗口定在周五晚 20:00。",
                    validFrom: now - 1800_000,
                    createdAt: now - 1800_000,
                    factKind: "decision",
                    basisKind: "evidence",
                    citations: [],
                  },
                ],
                aliases: [
                  {
                    canonical: "Alice Lin",
                    members: ["Alice Lin", "alice@corp.example"],
                    factIds: [],
                  },
                ],
                unboundAliases: [],
                mutedWorks: [
                  {
                    workId: "w-muted-1",
                    revision: 2,
                    title: "旧项目月度盘点",
                    kind: "owner_todo",
                    updatedAt: now - 7200_000,
                  },
                ],
                downgradedTopics: [],
              },
            };
          }
          if (req.op === "preMeetingBrief") {
            return {
              turns: [],
              cards: [],
              work: [],
              gaps: [],
              preMeetingBrief: {
                domain: req.domain ?? "work",
                generatedAt: now,
                query: req.personQuery ?? "Q1 发布评审",
                meeting: {
                  originalId: "cal-1",
                  title: "Q1 发布评审",
                  startAt: now + 15 * 60_000,
                  endAt: now + 75 * 60_000,
                  attendees: ["Alice Lin"],
                },
                matchedEntities: ["alice@corp.example"],
                ambiguousAliases: [],
                openTodos: [
                  {
                    id: "w-1",
                    domain: "work",
                    kind: "owner_todo",
                    revision: 1,
                    title: "确认发布清单",
                    progress: "open",
                    note: "",
                    muted: false,
                    updatedAt: now,
                    paths: [],
                    citations: [],
                  },
                ],
                awaitingOthers: [],
                ownCommitments: [],
                recentOriginals: [],
                applicableConstraints: [],
              },
            };
          }
          return { turns: [], cards: [], work: [], gaps: [] };
        }),
      },
    },
  }).restore;
});

afterEach(() => {
  cleanup();
  restoreMock?.();
  restoreMock = null;
});

describe("VEL-DEEP-04 Loomi Memory Drawer & Pre-Meeting Brief UI", () => {
  it("loads all 4 lists in LoomiMemoryDrawer and dispatches stopPreference & unbindAlias", async () => {
    render(<LoomiMemoryDrawer open onOpenChange={() => {}} loomiName="Loomi" />);

    await screen.findByText("给总监发汇报时先给三点结论。");
    fireEvent.click(screen.getByRole("button", { name: "停止采用" }));
    await waitFor(() => {
      expect(calls.some((c) => c.op === "stopPreference" && c.factId === "f-pref-1")).toBe(true);
    });

    const aliasTab = screen.getByRole("tab", { name: /人物别名/ });
    fireEvent.mouseDown(aliasTab);
    fireEvent.click(aliasTab);
    await screen.findByText("alice@corp.example");
    fireEvent.click(screen.getByRole("button", { name: "解除合并" }));
    await waitFor(() => {
      expect(
        calls.some(
          (c) => c.op === "unbindAlias" && c.left === "Alice Lin" && c.right === "alice@corp.example"
        )
      ).toBe(true);
    });
  });

  it("loads upcoming meeting brief and supports on-demand person query in LoomiPreMeetingSheet", async () => {
    render(
      <LoomiPreMeetingSheet
        open
        onOpenChange={() => {}}
        initialMeeting={{
          originalId: "cal-1",
          title: "Q1 发布评审",
          startAt: now + 15 * 60_000,
          endAt: now + 75 * 60_000,
          attendees: ["Alice Lin"],
        }}
      />
    );

    await screen.findByText("确认发布清单");
    expect(calls.some((c) => c.op === "preMeetingBrief" && c.meetingOriginalId === "cal-1")).toBe(true);

    const input = screen.getByPlaceholderText(/输入人名/);
    fireEvent.change(input, { target: { value: "Bob" } });
    fireEvent.click(screen.getByRole("button", { name: "速览" }));
    await waitFor(() => {
      expect(calls.some((c) => c.op === "preMeetingBrief" && c.personQuery === "Bob")).toBe(true);
    });
  });

  it("adds an explicit writing/reporting style rule from LoomiMemoryDrawer", async () => {
    render(<LoomiMemoryDrawer open onOpenChange={() => {}} loomiName="Loomi" />);

    await screen.findByText("给总监发汇报时先给三点结论。");
    fireEvent.click(screen.getByRole("button", { name: "新增写作/汇报风格条" }));
    fireEvent.change(screen.getByPlaceholderText(/适用对象或场景/), {
      target: { value: "ceo@corp.example" },
    });
    fireEvent.change(screen.getByPlaceholderText(/例如：给产品团队汇报/), {
      target: { value: "周报开头用三行摘要列出本周关键结果。" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存风格条" }));

    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.op === "addStyleRule" &&
            c.scopeTarget === "ceo@corp.example" &&
            c.text === "周报开头用三行摘要列出本周关键结果。"
        )
      ).toBe(true);
    });
  });
});
