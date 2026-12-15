/** Only original synthetic materials live here. No judgments or review labels. */
import { hash, iso, type Binding, type Original } from "../../packages/context-loom/src/core/Contracts.js";
import { dayMs } from "../../packages/context-loom/src/core/Journal.js";
import type { Archive, HistoryPlan, HistorySlice } from "../loom-eval/HistoryInput.js";
import { fixtureModels } from "../loom-eval/HistoryModels.js";
import { capture, mailbox, original, owner, samples, sent, workspace } from "./CoreSamples.js";

export const reviewDigest = "de58b91b3a1f181058e6c472c9327f25afe42fcf0ffd61c511d36db654add1ca";
const first = Date.parse("2026-11-02T09:00:00.000Z");
export const time = (day: number, minutes = 0) => iso(first + (day - 1) * dayMs + minutes * 60000);
const bindings = [workspace, mailbox, sent, capture];
export function syntheticHistory(
  reviewHash: string,
  alternate = false
): Archive & { slices: HistorySlice[] } {
  const slices: HistorySlice[] = Array.from({ length: 30 }, (_, index) => ({
    until: time(index + 1),
    sources: bindings.map((b) => ({ source: b.source, state: "listed" as const, events: [] })),
  }));
  const row = (day: number, binding: Binding) =>
    slices[day - 1].sources.find((s) => s.source === binding.source)!;
  const put = (
    day: number,
    binding: Binding,
    object: string,
    content: string,
    created = day,
    extra: Partial<Original> = {}
  ) =>
    row(day, binding).events.push({
      op: "put",
      at: time(day, -10),
      item: original(content, object, { when: time(created, -60), ...extra }),
    });
  const sender = "operations@example.test";
  const mail = (message: string) => ({
    actor: sender,
    mail: { message, replyTo: "", recipient: mailbox.account, direct: true, sentBySelf: false },
  });
  put(1, mailbox, "ask", samples.ask, 1, mail("ask"));
  put(1, mailbox, "pilot", samples.pilot, 1, mail("pilot"));
  put(1, workspace, "说明书.md", samples.guide);
  put(1, workspace, "roster", samples.roster);
  put(1, workspace, "minutes", samples.meeting);
  put(1, workspace, "sales", samples.sales, -8);
  put(1, workspace, "calendar", "评审组 2026年四季度 启动会。周五上午开会。");
  put(3, workspace, "calendar", "评审组 2026年四季度 启动会。改到下周一上午开会。");
  const old = samples.role.replace("北辰试点", "南辰试点");
  const replacement = samples.newRole.replace("北辰试点", "南辰试点");
  put(4, workspace, "handoff", old, 1); // Backdated minutes, initially invisible.
  put(5, workspace, "handoff", replacement, 1);
  put(6, workspace, "update", samples.correction);
  row(7, mailbox).events.push({ op: "remove", at: time(7), object: "pilot" });
  put(8, workspace, "handoff", replacement, 1); // A replay of an already observed version.
  put(10, workspace, "roster-two", samples.meeting.replace("人才盘点", "候选资格"));
  if (!alternate) put(16, workspace, "minutes", samples.approved);
  put(20, sent, "answer", samples.answer, 20, {
    actor: sent.account,
    mail: { message: "receipt", replyTo: "ask", recipient: sender, direct: true, sentBySelf: true },
  });
  put(21, capture, "note", "支持组 2026年四季度 设备清查。暂未开始。");
  row(25, capture).state = "revoked";
  row(26, capture).state = "restored";
  put(26, capture, "note2", "支持组 2026年四季度 设备清查。记录核查进展。");
  const plan: HistoryPlan = {
    format: "veloom-history-1",
    material: "synthetic",
    purpose: "calibration",
    approval: "fixture",
    timezone: "Asia/Shanghai",
    owner: { name: owner.name, role: owner.role, rules: owner.rules },
    sources: bindings.map((b) => ({ ...b, coveredFrom: time(-29) })),
    days: slices.map((s) => ({ until: s.until, digest: hash(s) })),
    models: structuredClone(fixtureModels),
    budget: { calls: 400, inputChars: 3_000_000, dayMs: 60000 },
    reviewHash,
  };
  return { slices, plan, readSlice: (day) => slices[day - 1] };
}
