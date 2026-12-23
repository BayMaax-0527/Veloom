import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { LiteRequest, LiteView } from "../../packages/shared/src/LoomLite.js";
import { samples, model, newParagraph } from "./LibraryDesktopFixture.js";
import type { Browser } from "./LibraryDesktopBrowser.js";

export async function verifyCurrentLibrary(
  b: Browser,
  step: "seed" | "exercise" | "reopen",
  project: string,
  checks: string[]
) {
  const lite = (input: LiteRequest) =>
    b.read<LiteView>("window.veloom.loom2.core.lite(" + JSON.stringify(input) + ")");
  const view = () => lite({ op: "view" });
  const initial = await view();
  assert.equal(initial.work.length, 1);
  assert.equal(initial.work[0].kind, "owner_todo");
  assert.ok(initial.work[0].title.includes("年度预算") && initial.work[0].citations.length);
  assert.ok(
    initial.cards.some((c) => c.workId === initial.work[0].id && c.facets.advice?.steps?.length === 2)
  );
  checks.push("单待办、工作证据及准备建议");
  if (step === "seed") return;
  await b.click("button", "Loomi");
  if (step === "exercise") {
    const request: LiteRequest = {
      op: "chat",
      domain: "work",
      providerId: "api:fixture",
      modelId: model,
      text: "BUDGET-DOC-452 依据现有任务，生成年度预算汇总方案及市场部、销售部催交和财务部澄清三份文稿。只保留草稿。",
    };
    await lite(request);
    const card = (await view()).cards.find((c) => c.facets.artifacts?.length === 4);
    assert.ok(card);
    const doc = card.facets.artifacts![0];
    assert.ok(doc.revision);
    const edit: LiteRequest = {
      op: "edit",
      cardId: card.id,
      productId: doc.id,
      revision: doc.revision,
      bodyText: doc.content + "\n" + newParagraph,
    };
    await lite(edit);
    await assert.rejects(lite(edit), /已更新/);
    checks.push("已手改文稿，拒绝覆盖新版本");
  }
  const docs = (await view()).cards.flatMap((c) => c.facets.artifacts ?? []);
  assert.equal(docs.length, 4);
  assert.ok(docs.every((d) => !d.filePath && d.content?.includes("年度预算")));
  assert.equal(docs.filter((d) => d.edited && d.content?.includes(newParagraph)).length, 1);
  checks.push("四份本地文稿及手改段落");
  for (const sample of samples)
    assert.equal(readFileSync(join(project, sample.locator), "utf8"), sample.text);
  await b.see("body", "年度预算");
  await b.shot("Loomi" + step);
  checks.push("原件逐字未变，桌面可见年度预算");
}
