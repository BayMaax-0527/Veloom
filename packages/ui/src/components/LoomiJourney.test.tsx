import { afterEach, it, expect } from "vitest";
import { cleanup, render, renderHook, act } from "@testing-library/react";
import type { LiteFactView, LiteCardView } from "@veloom/shared/LoomLite.js";
import type { AgentController } from "../app/UseProactiveAgent.js";
import { useLoomiDrafts } from "../app/UseLoomiDrafts.js";
import { LoomiMemoryCard } from "./LoomiRichCards.js";

afterEach(cleanup);

it("跨模式继承空草稿范围，已有文字、附件和其他项目隔离", () => {
  const { result, rerender } = renderHook((project: string) => useLoomiDrafts(project), {
    initialProps: "one",
  });
  const active = () => result.current.current(true);
  act(() => result.current.setMode("record", "personal"));
  expect(active().draft.domain).toBe("personal");
  act(() => result.current.edit(active().key, { text: "private note" }));
  act(() => result.current.setMode("todo", "personal"));
  expect(active().draft.domain).toBe("personal");
  act(() =>
    result.current.edit(active().key, {
      attachments: [{ id: "1", kind: "file", name: "a", path: "/a", isExternal: true }],
    })
  );
  act(() => result.current.setMode("chat", "work"));
  act(() => result.current.setMode("todo", "work"));
  expect(active().draft.domain).toBe("personal");
  expect(active().draft.attachments).toHaveLength(1);
  act(() => result.current.setMode("record", "work"));
  expect(active().draft.text).toBe("private note");
  expect(active().draft.domain).toBe("personal");
  rerender("two");
  expect(active().draft.domain).toBeUndefined();
  expect(active().draft.text).toBe("");
});

it("前三条优先当前事实，旧值列示被替代时间或有效区间", () => {
  const now = Date.now();
  const fact = (id: string, patch: Partial<LiteFactView> = {}): LiteFactView => ({
    id,
    text: id,
    createdAt: now - 100,
    validFrom: now - 100,
    citations: [],
    ...patch,
  });
  const facts = [
    fact("替代18", { recordedUntil: now - 5 }),
    fact("过期18", { invalidAt: now - 10 }),
    fact("过期17", { invalidAt: now - 10 }),
    fact("最新21"),
  ];
  const ui = render(
    <LoomiMemoryCard facts={facts} agent={{} as AgentController} card={{ title: "记忆" } as LiteCardView} />
  );
  const text = ui.container.textContent!;
  expect(text.indexOf("最新21")).toBeGreaterThan(-1);
  expect(text.indexOf("最新21")).toBeLessThan(text.indexOf("替代18"));
  expect(text).toMatch(/已被替代|Superseded/);
  expect(text).toMatch(/有效期|Valid from/);
  expect(text).not.toContain("过期17");
});
