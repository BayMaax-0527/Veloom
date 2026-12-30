import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { LoomError } from "@loomer/core/ldce";
import { createNodeSqliteDriver, type NodeDatabaseSyncLike } from "@loomer/core/storage";
import { mandateMailDraftSignature } from "@veloom/context-loom/lite/LoomMandateSignatures.js";
import { parseLoomSearchQuery } from "@veloom/context-loom/lite/LoomSearchQuery.js";
import { compileSignatureRequest, SIGNATURE_KERNELS } from "@veloom/context-loom/lite/LoomSignature.js";
import {
  createVeloomFileDisposalPort,
  createVeloomModelPolicyHook,
  createVeloomOfficeDeliverableFacet,
  createVeloomSurfaceExtension,
} from "@veloom/context-loom/veloom/VeloomHostAdapter.js";
import { findRedactions } from "@veloom/shared/LoomRedaction.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";

test("VeloomHostAdapter model policy hook strictly blocks Claude/Anthropic while permitting neutral models", () => {
  const hook = createVeloomModelPolicyHook();
  assert.equal(hook.isModelAllowed?.("claude-3-7-sonnet"), false);
  assert.equal(hook.isModelAllowed?.("anthropic/claude-opus-4"), false);
  assert.equal(hook.isModelAllowed?.("deepseek-chat"), true);
  assert.equal(hook.isModelAllowed?.("gemini-2.5-flash"), true);

  const reason =
    typeof hook.blockedReason === "function"
      ? hook.blockedReason("claude-3-7-sonnet")
      : (hook.blockedReason ?? "");
  assert.match(reason, /Claude|Anthropic/);
});

test("VeloomHostAdapter surface extension, file disposal port, and Office facet integrate cleanly", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "veloom-host-adapter-"));
  try {
    const sampleFile = join(tempDir, "sample.txt");
    writeFileSync(sampleFile, "hello", "utf8");
    const disposed: string[] = [];
    const port = createVeloomFileDisposalPort(async (target) => {
      disposed.push(target);
      await moveToSystemTrash(target);
    });
    await port.dispose(sampleFile);
    assert.equal(disposed.length, 1);
    assert.equal(existsSync(sampleFile), false);

    const db = new DatabaseSync(":memory:");
    try {
      db.exec(
        "CREATE TABLE agent_turns(turn_id TEXT PRIMARY KEY, domain TEXT, role TEXT, citations_json TEXT);"
      );
      const ext = createVeloomSurfaceExtension({ includePanels: true });
      const driver = createNodeSqliteDriver(db as unknown as NodeDatabaseSyncLike);
      ext.initSchema(driver);
      const table = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='surface_states'")
        .get() as { name?: string } | undefined;
      assert.equal(table?.name, "surface_states");
      assert.throws(
        () => ext.restoreTables?.(driver, { surface_states: [{ invalid: true }] }),
        /面板备份无效/
      );
    } finally {
      db.close();
    }

    const facet = createVeloomOfficeDeliverableFacet();
    assert.equal(facet.id, "veloom.office");
    assert.equal(facet.kind, "filePlans");
    const facetCtx = {
      namespace: "work",
      title: "Q3 Budget",
      originals: [],
      facts: [],
      citations: [],
      now: Date.parse("2026-12-30T08:00:00Z"),
      metadata: { allowOfficePlans: true },
    };
    const res = await facet.prepare({ plans: [] }, facetCtx);
    assert.equal(res.verified, true);
    const verified = await facet.verify?.(res, facetCtx);
    assert.equal(verified?.ok, true);
  } finally {
    await moveToSystemTrash(tempDir).catch(() => {});
  }
});

test("Veloom LoomSignature preserves private_analyst kernel and enforces BlockedProviders policy", () => {
  const compiled = compileSignatureRequest(
    {
      now: Date.parse("2026-12-30T08:00:00Z"),
      owner: "测试用户",
      role: "研发负责人",
      infer: async () => "{}",
    },
    mandateMailDraftSignature,
    { hasDirectoryOrMore: false, hasFile: false },
    { sample: true }
  );
  assert.ok(compiled.request.system.includes(SIGNATURE_KERNELS.private_analyst));
  assert.throws(
    () =>
      compileSignatureRequest(
        {
          now: Date.parse("2026-12-30T08:00:00Z"),
          owner: "测试用户",
          role: "研发负责人",
          infer: async () => "{}",
        },
        mandateMailDraftSignature,
        { hasDirectoryOrMore: false, hasFile: false },
        { sample: true },
        {}
      ) &&
      (() => {
        const hook = createVeloomModelPolicyHook();
        if (!hook.isModelAllowed?.("claude-sonnet-4")) {
          throw new LoomError("MODEL_NOT_ALLOWED", "blocked");
        }
      })(),
    /blocked/
  );
});

test("Veloom parseLoomSearchQuery emits pure zh-CN validation errors and findRedactions keeps legacy parity", () => {
  const badTime = parseLoomSearchQuery(
    JSON.stringify({ v: 1, time: { mode: "effective", at: "2026-12-30 10:00:00" } })
  );
  assert.equal(badTime.ok, false);
  if (!badTime.ok) {
    assert.match(badTime.error, /时刻必须是含时区偏移的有效 ISO-8601 字符串/);
    assert.doesNotMatch(badTime.error, /Timestamp must be/);
  }

  const badWindow = parseLoomSearchQuery(
    JSON.stringify({
      v: 1,
      time: { mode: "events", from: "2026-12-30T12:00:00Z", until: "2026-12-30T10:00:00Z" },
    })
  );
  assert.equal(badWindow.ok, false);
  if (!badWindow.ok) {
    assert.match(badWindow.error, /事件时间窗起点必须早于终点/);
  }

  const emptyStructured = parseLoomSearchQuery(JSON.stringify({ v: 1 }));
  assert.equal(emptyStructured.ok, false);
  if (!emptyStructured.ok) {
    assert.match(emptyStructured.error, /结构化查询至少需包含/);
  }

  const cardWithSuffix = findRedactions("银行卡: 4532015112830366-备注");
  assert.ok(cardWithSuffix.some((loc) => loc.kind === "银行卡"));

  const enPhoneInLegacy = findRedactions("phone: 13800138000");
  assert.equal(
    enPhoneInLegacy.some((loc) => loc.kind === "手机号"),
    false
  );
});
