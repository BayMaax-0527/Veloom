import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { iso, type Request, type Services } from "../packages/context-loom/src/core/Contracts.js";
import { changeMemory, memoryView } from "../packages/context-loom/src/core/Memory.js";
import { entries } from "../packages/context-loom/src/core/MemoryStore.js";
import { letter, setUp, task } from "./fixtures/CoreHarness.js";
import { mailbox, original, workspace } from "./fixtures/CoreSamples.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { writingInputs, writingReplay, writingSamples } from "./fixtures/WritingSamples.js";

function reports(t: TestContext) {
  const h = setUp(t, [workspace, mailbox], "2026-01-28T04:00:00.000Z");
  const month = async (index: number, adoption?: string, actor = "ops@example.test", order = true) => {
    const period = "2026年" + index + "月";
    const [question, record] = writingInputs(writingSamples[2]).map((s) => s.replace("2026年四季度", period));
    const when = iso(h.journal.now());
    h.set(mailbox, { ...letter(question, "ask" + index), when, actor });
    h.set(workspace, original(record, "巡检" + index, { when }));
    const calls: Request[] = [];
    const services: Services = {
      ...h.service,
      async infer(request) {
        calls.push(request);
        return {
          reported: fixtureModel,
          text: JSON.stringify(writingReplay(request)).replaceAll("2026年四季度", period),
        };
      },
    };
    const result = await h.run(services);
    assert.equal(result.status, "completed", result.issues.join());
    const current = () => h.docs.list().find((d) => d.period === period)!;
    const doc = current();
    assert.equal(doc.proposals[0]?.kind, "document");
    if (order) {
      const body = "异常：本期暂无新增异常。\n原因：巡检记录第" + index + "期，内容仅供复核。";
      h.docs.change("preview", { ...task(doc.id, doc.revision), proposal: doc.proposals[0].id, body });
    }
    if (adoption)
      changeMemory(h.journal, { ...task(doc.id, current().revision), kind: "adopted", text: adoption });
    h.advance(31 * 86400000);
    return { doc: current(), calls };
  };
  return { ...h, month };
}

const edit = "我已采纳修改后的月报";
test("D45 three independent adopted structural edits inform a matching draft and a stop overrides them", async (t) => {
  const h = reports(t);
  for (let i = 1; i <= 3; i++) {
    const { calls } = await h.month(i, edit);
    assert.ok(calls.filter((c) => c.stage === "S4").every((c) => !JSON.parse(c.input).memory));
  }
  const { calls, doc } = await h.month(4, undefined, undefined, false);
  const draft = JSON.parse(calls.find((c) => c.stage === "S4")!.input);
  assert.deepEqual(
    draft.memory?.map((p: { text: string }) => p.text),
    ["先列异常，再列原因"]
  );
  assert.doesNotMatch(JSON.stringify(draft.memory), /仅供复核|暂无新增|@/);
  assert.ok(
    memoryView(h.journal, doc).some((m) => m.kind === "preference" && !m.canUndo && m.text.includes("推断"))
  );
  assert.ok(entries(h.db).every((p) => p.kind === "adopted"));
  changeMemory(h.journal, { ...task(doc.id, doc.revision), kind: "preference", text: "以后别这么写。" });
  assert.ok(
    (await h.month(5)).calls.filter((c) => c.stage === "S4").every((c) => !JSON.parse(c.input).memory)
  );
});

test("D45 an unedited preview, temporary adoption and a different audience cannot train a general rule", async (t) => {
  const h = reports(t);
  await h.month(1, edit);
  await h.month(2, edit);
  await h.month(3, edit, undefined, false);
  await h.month(4, "临时采用修改后的月报");
  await h.month(5, edit, "another@example.test");
  const { calls } = await h.month(6);
  assert.ok(calls.filter((c) => c.stage === "S4").every((c) => !JSON.parse(c.input).memory));
});
