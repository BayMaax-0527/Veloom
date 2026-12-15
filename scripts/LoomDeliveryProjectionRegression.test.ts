import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { CoreWorkerClient } from "../apps/desktop/src/CoreWorkerClient.js";
import { verifyWorkspaceVersion } from "../apps/desktop/src/CoreSources.js";
import { hash, key } from "../packages/context-loom/src/core/Contracts.js";
import { projectActivePreviews } from "../packages/context-loom/src/core/DeliveryProjection.js";
import type { DeliverySelection } from "../packages/shared/src/LoomDelivery.js";
import {
  judgmentText,
  pendingJudgment,
  progressWarning,
} from "../packages/ui/src/components/CoreOverview.js";
import { deliverySample } from "./fixtures/DeliveryServices.js";
import { task } from "./fixtures/CoreHarness.js";
import { isolatedRoot, noon } from "./fixtures/CoreSamples.js";

test("delivery projection: worker restart against the persisted single-writer database", async (t) => {
  const outfile = join(isolatedRoot(t), "CoreWorker.cjs");
  await build({
    entryPoints: [fileURLToPath(new URL("../apps/desktop/src/CoreWorker.ts", import.meta.url))],
    bundle: true,
    platform: "node",
    target: "node24",
    format: "cjs",
    outfile,
    // Use the original fixture clock only in this isolated worker, including across restarts.
    banner: { js: "Date.now = () => " + Date.parse(noon) + ";" },
  });
  const open = (root: string) =>
    new CoreWorkerClient(
      root,
      async () => assert.fail("unexpected host request"),
      () => assert.fail("unexpected run"),
      (message) => assert.fail(message),
      pathToFileURL(outfile)
    );

  await t.test(
    "a verified heading change does not turn into an expired preview after notes or restart",
    async (t) => {
      const { h, issue, path, guide, project, events } = await deliverySample(t);
      const receipt = await issue("patch");
      assert.equal(receipt.status, "verified");
      const { id, proposal, revision } = receipt.item;
      const before = h.docs.list().find((d) => d.id === id)!;
      const preview = before.proposals.find((p) => p.id === proposal)!;
      const target = before.evidence.find((e) => e.id === preview.targetRef)!;
      assert.equal(
        await verifyWorkspaceVersion(project, target.source, target.locator, target.version),
        false
      );
      const written = guide.replace("# 试点流程", "## 试点流程");
      assert.equal(readFileSync(path, "utf8"), written);
      h.db.close();
      const body = before.body + "\n\n本人复核 · 仅处理标题格式。";
      for (let pass = 0; pass < 2; pass++) {
        const client = open(h.root);
        try {
          for (const stale of [[proposal], []]) {
            const view = await client.call("view", stale);
            const doc = view.documents.find((d) => d.id === id)!;
            assert.equal(pendingJudgment(doc), "");
            assert.equal(doc.conclusion, before.conclusion);
            assert.deepEqual(doc.verifiedActions, ["patch"]);
            assert.match(judgmentText(doc), /^文件修改已核验 · 签发前判断/);
            assert.doesNotMatch(progressWarning(view), /待核实或重试/);
            assert.equal(
              doc.proposals.some((p) => p.id === proposal),
              false
            );
            assert.equal(doc.body, pass ? body : before.body);
            assert.equal(doc.revision, revision + pass);
            assert.equal(
              view.actions.some((a) => a.actionId === proposal),
              false
            );
            assert.equal(
              view.brief!.items.some((i) => i.proposal === proposal),
              false
            );
          }
          assert.deepEqual((await client.call("delivery", { op: "list" })).list, [receipt]);
          if (!pass) await client.call("edit", { ...task(id, revision), title: before.title, body });
          assert.deepEqual(
            (await client.call("history", id)).map((v) => v.body),
            [before.body, body]
          );
        } finally {
          await client.close();
        }
      }
      assert.equal(readFileSync(path, "utf8"), written);
      assert.equal(events.smtpConnections + events.imapConnections, 0);
    }
  );

  await t.test(
    "only the verified reply retires, the other reply and a subsequent rewrite stay visible",
    async (t) => {
      const { h, issue, desktop, events } = await deliverySample(t, [], true);
      const first = await issue();
      assert.equal(first.status, "accepted");
      const receipt = await desktop.deliveryVerify(first.ticket);
      assert.equal(receipt.status, "verified");
      const { id, proposal, revision } = receipt.item;
      const original = h.docs.list().find((d) => d.id === id)!;
      const remaining = original.proposals.filter((p) => p.id !== proposal);
      assert.ok(remaining.some((p) => p.kind === "draft"));
      const imap = events.imapConnections;
      h.db.close();
      const client = open(h.root);
      try {
        const view = await client.call("view");
        assert.deepEqual(view.documents.find((d) => d.id === id)!.proposals, remaining);
        assert.deepEqual(view.documents.find((d) => d.id === id)!.verifiedActions, ["draft"]);
        assert.equal(
          view.actions.some((a) => a.actionId === proposal),
          false
        );
        const body = "调整回信内容，仅供核对。";
        await client.call("editPreview", { ...task(id, revision), proposal, body });
        const doc = (await client.call("view")).documents.find((d) => d.id === id)!;
        assert.equal(doc.proposals.find((p) => p.id === proposal)?.body, body);
        assert.equal(doc.verifiedActions, undefined);
        await assert.rejects(
          client.call("delivery", { op: "review", item: { id, proposal, revision: doc.revision } }),
          /重复/
        );
        assert.deepEqual((await client.call("delivery", { op: "list" })).list, [receipt]);
      } finally {
        await client.close();
      }
      assert.equal(events.imapConnections, imap);
      assert.equal(events.payloads.length, 1);
    }
  );

  await t.test("a changed unsigned file still warns and hides its stale diff", async (t) => {
    const { h, item, path, guide } = await deliverySample(t);
    const { id, proposal } = item("patch");
    writeFileSync(path, guide + "\n新内容");
    h.db.close();
    const client = open(h.root);
    try {
      const view = await client.call("view", [proposal]);
      const doc = view.documents.find((d) => d.id === id)!;
      const changed = doc.proposals.find((p) => p.id === proposal)!;
      assert.equal(changed.state, "changed");
      assert.equal(changed.body, "");
      assert.match(progressWarning(view), /1 个事项待核实或重试/);
      assert.equal(pendingJudgment(doc), "旧预览已失效");
    } finally {
      await client.close();
    }
  });

  await t.test("verification alone does not manufacture a new change or strip a disclosure", async (t) => {
    const { h, issue, desktop } = await deliverySample(t);
    const first = await issue();
    const receipt = await desktop.deliveryVerify(first.ticket);
    assert.equal(receipt.status, "verified");
    const { id } = receipt.item;
    const before = h.docs.list().find((d) => d.id === id)!;
    assert.ok(before.risk);
    h.db.close();
    const client = open(h.root);
    try {
      const view = await client.call("view");
      const doc = view.documents.find((d) => d.id === id)!;
      assert.equal(doc.proposals.length, 0);
      assert.equal(doc.risk, before.risk);
      assert.equal(
        view.brief!.changes.some((c) => c.matter === id),
        false
      );
      assert.equal(
        view.brief!.items.some((item) => item.matter === id),
        false
      );
    } finally {
      await client.close();
    }
  });

  for (const status of ["accepted", "unknown"] as const) {
    await t.test(status + " does not count as verification or allow a resend", async (t) => {
      const { h, issue, events } = await deliverySample(t);
      if (status === "unknown") events.response = "";
      const receipt = await issue();
      assert.equal(receipt.status, status);
      const { id, proposal } = receipt.item;
      h.db.close();
      const client = open(h.root);
      try {
        const view = await client.call("view");
        const doc = view.documents.find((d) => d.id === id)!;
        assert.ok(doc.proposals.some((p) => p.id === proposal && p.state === "preview"));
        assert.equal(
          view.actions.some((a) => a.actionId === proposal),
          false
        );
        await assert.rejects(client.call("delivery", { op: "review", item: receipt.item }), /重复/);
        assert.deepEqual((await client.call("delivery", { op: "list" })).list, [receipt]);
      } finally {
        await client.close();
      }
      assert.equal(events.payloads.length, 1);
    });
  }
});

test("delivery projection: an unproven result must never retire a live preview", async (t) => {
  const { h, issue } = await deliverySample(t);
  const receipt = await issue("patch");
  const { id, proposal, revision } = receipt.item;
  const { db } = h;
  const row = "delivery:" + receipt.ticket;
  const record = db.meta<{ item: DeliverySelection; route: string }>(row);
  const docs = h.docs.list();
  const visible = () =>
    projectActivePreviews(db, docs)
      .find((d) => d.id === id)!
      .proposals.some((p) => p.id === proposal);
  const output = hash("other file");
  const invalid = [
    { status: "unknown" },
    { status: "rejected" },
    { status: "changed" },
    { status: "revoked" },
    { submitted: false },
    { nonce: undefined },
    { ticket: crypto.randomUUID() },
    { proof: undefined },
    { proof: hash("wrong") },
    { item: { id: key("other"), revision, proposal } },
    { item: { id, revision, proposal: key("other") } },
    { item: { id, revision: revision + 1, proposal } },
    { kind: "draft" },
    { action: hash("other") },
    { origin: key("other") },
    { source: "workspace:other" },
    { destination: hash("other") },
    { output, proof: hash("checked", receipt.ticket, output, record.route) },
  ];
  for (const change of invalid) {
    db.set(row, { ...record, ...change });
    assert.equal(visible(), true, Object.keys(change).join(" "));
  }
  db.set(row, record);
  const changes = () => db.sql.prepare("SELECT total_changes() AS n").get()!.n;
  const n = changes();
  assert.equal(visible(), false);
  const doc = docs.find((d) => d.id === id)!;
  const p = doc.proposals.find((p) => p.id === proposal)!;
  for (const item of [
    { ...p, state: "changed" as const },
    { ...p, state: "pending" as const },
    { ...p, edited: true },
    { ...p, targetRef: undefined },
    { ...p, target: "另一份说明书.md" },
    { ...p, request: key("other") },
    { ...p, body: "− # 试点流程\n+ ### 试点流程" },
    { ...p, body: "不完整对比" },
  ]) {
    const changed = { ...doc, proposals: [item] };
    assert.deepEqual(projectActivePreviews(db, [changed]), [changed]);
  }
  assert.equal(changes(), n);
  assert.deepEqual(h.docs.list(), docs);
  assert.deepEqual(db.meta(row), record);
});

test("delivery projection: inconsistent SQLite identity or locator cannot reuse a real completion", async (t) => {
  const { h, issue } = await deliverySample(t);
  const receipt = await issue("patch");
  const docs = h.docs.list();
  const { db } = h;
  const { origin } = db.meta<{ origin: string }>("delivery:" + receipt.ticket);
  const row = db.sql.prepare("SELECT identity,object,data FROM originals WHERE id=?").get(origin)!;
  assert.notDeepEqual(projectActivePreviews(db, docs), docs);
  db.run("UPDATE originals SET identity=? WHERE id=?", key("other"), origin);
  assert.deepEqual(projectActivePreviews(db, docs), docs);
  db.run("UPDATE originals SET identity=?,object=? WHERE id=?", row.identity, "改名.md", origin);
  assert.deepEqual(projectActivePreviews(db, docs), docs);
  db.run("UPDATE originals SET object=?,data='{' WHERE id=?", row.object, origin);
  assert.deepEqual(projectActivePreviews(db, docs), docs);
  db.run("UPDATE originals SET data=? WHERE id=?", row.data, origin);
  assert.notDeepEqual(projectActivePreviews(db, docs), docs);
});

test("delivery projection: a new original version at the same path and proposal retains its preview", async (t) => {
  const { h, issue, workspace } = await deliverySample(t);
  const receipt = await issue("patch");
  const { id, proposal } = receipt.item;
  const existing = h.sources.get(workspace.source)!;
  const stamp = hash("new metadata for identical text");
  h.set(
    workspace,
    ...existing.map((o) => (o.object === "说明书.md" ? { ...o, stamp, version: hash(o.text, stamp) } : o))
  );
  h.advance(5000);
  assert.equal((await h.run()).status, "completed");
  const docs = h.docs.list();
  const doc = docs.find((d) => d.id === id)!;
  assert.ok(doc.revision > receipt.item.revision);
  assert.ok(doc.proposals.some((p) => p.id === proposal && p.state === "preview"));
  assert.deepEqual(projectActivePreviews(h.db, docs), docs);
});
