import assert from "node:assert/strict";
import test from "node:test";
import "./LoomCoreWorkerTestHarness.js";
import { conversationContext } from "../apps/desktop/src/LoomiContext.js";
import { surfaceRecord } from "../apps/desktop/src/SurfaceStorage.js";
import { chat, createManual } from "../packages/context-loom/src/lite/LoomConversation.js";
import { LoomLiteDb } from "../packages/context-loom/src/lite/LoomLiteDb.js";
import { createManualStylePreference } from "../packages/context-loom/src/lite/LoomOutboundFollowUp.js";
import { buildPreMeetingBrief } from "../packages/context-loom/src/lite/LoomPreMeetingBrief.js";
import { publishUpcomingPreMeetingBriefs } from "../packages/context-loom/src/lite/LoomPreMeetingPush.js";
import { viewLoom } from "../packages/context-loom/src/lite/LoomView.js";
import { type LiteIO, permitted } from "../packages/context-loom/src/lite/LoomWork.js";
import { owner } from "./fixtures/CoreSamples.js";

const { appendReadOnlyFactInspectCards } = await import("../apps/desktop/src/LiteDeliveryFeedback.js");

test("brief contributors retain their grants across Surface and subsequent cloud history", async () => {
  const now = Date.parse("2026-12-31T10:00:00+08:00");
  const marker = "蓝杉预算合议内参";
  for (const external of [false, true]) {
    const store = new LoomLiteDb(":memory:");
    const db = store.db;
    store.source({
      source_id: "cal",
      category: "calendar",
      domain: "work",
      collection_state: "active",
      access_tier: "full",
    });
    const cal = store.ingest({
      source_id: "cal",
      domain: "work",
      external_object: "event",
      version_stamp: "v1",
      origin_class: "direct",
      title: "合同评审会",
      locator: "cal:1",
      raw_text: "合同评审会",
      occurred_at: now,
      observed_at: now,
      metadata_json: JSON.stringify({
        calendar: {
          start: new Date(now + 1200000).toISOString(),
          end: new Date(now + 4800000).toISOString(),
          organizer: "vendor@example.invalid",
          attendees: ["vendor@example.invalid"],
        },
      }),
    });
    createManual(
      store,
      { op: "create", domain: "work", requestId: "manual-1", title: "合同评审会 讨论" + marker },
      now - 1000,
      { local: true }
    );

    store.fact(
      {
        domain: "work",
        fact_kind: "constraint",
        basis_kind: "owner",
        confidence: 1,
        topic_key: "rule",
        scope_target: "*",
        narrative: "下季规则",
        valid_from: now + 31 * 86400000,
        citations_json: JSON.stringify([{ originalId: cal }]),
      },
      now - 500
    );
    const rule = createManualStylePreference(store, { domain: "work", text: "只写三段", now: now - 100 });
    const brief = buildPreMeetingBrief(store, { domain: "work", meetingOriginalId: cal, external, now });
    const [id] = await publishUpcomingPreMeetingBriefs(store, { now, external });

    assert.ok(id);
    const turn = db.prepare("SELECT * FROM agent_turns WHERE turn_id=?").get(id) as {
      domain: "work";
      citations_json: string;
      content_md: string;
    };
    assert.equal(turn.content_md.includes(marker), !external);
    assert.equal(brief.recentOriginals.length, 0);
    assert.deepEqual(
      brief.applicableConstraints.map((f) => f.id),
      [rule]
    );
    const view = viewLoom(db, true, 100, now);
    const cardView = view.cards.find((c) => c.turnId === id);
    assert.equal(cardView?.citations.find((ref) => ref.factId === rule)?.title, "本人设定");
    assert.equal(cardView?.facts.find((f) => f.id === rule)?.citations[0]?.title, "本人设定");
    const inspected = appendReadOnlyFactInspectCards(db, view, true, new Set([rule]));
    assert.equal(
      inspected.cards.find((c) => c.id === "fact-inspect:" + rule)?.citations[0]?.title,
      "本人设定"
    );
    assert.equal(
      surfaceRecord(
        db,
        { owner: { kind: "loomi", domain: "work", turnId: id }, slot: 0, digest: "sample" },
        "loomi"
      ).canShare,
      external
    );
    const card = db
      .prepare("SELECT domain,citations_json FROM work_cards WHERE turn_id=?")
      .get(id) as typeof turn;
    assert.equal(permitted(db, card, true), external);
    const io: LiteIO = {
      now: now + 1000,
      owner: "test",
      role: "assistant",
      infer: () => {
        throw Error("must not call");
      },
      signal: new AbortController().signal,
    };
    const req = { op: "chat", domain: "work", text: "今天还有哪些安排？" } as const;
    const stop = Error("stopped locally before transmit");
    await assert.rejects(
      chat(store, io, req, false, undefined, {
        auth: { selection: owner, engine: "test", bindings: [], revision: 1 },
        userId: "u",
        replyId: "r",
        finish: () => {},
        execute: async (input) => {
          const c = conversationContext(store, io, req, input, {
            historyGrantScope: "mock",
            isCloudModel: true,
          });
          assert.equal(
            JSON.stringify(c.buildDataMessages({ role: "user", content: req.text })).includes(marker),
            false
          );
          throw stop;
        },
      }),
      stop
    );
    if (external) {
      // The source-only permission is still attached even though it has no document to open.
      db.prepare("UPDATE sources_cursor SET access_tier='local_only' WHERE source_id=?").run(
        "owner:work:shared"
      );
      assert.equal(permitted(db, card, true), false);
      assert.equal(permitted(db, card, false), true);
    }
    db.close();
  }
});
