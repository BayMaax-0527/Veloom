import assert from "node:assert/strict";
import test from "node:test";
import { ActionJournal, type DeliveryMaterial } from "../src/delivery/Index.js";
import { hash } from "../src/ldce/Index.js";
import { createLoomerMcpServer } from "../src/mcp/Index.js";
import { combineMemoryBackups, MemoryDb } from "../src/memory/Index.js";
import {
  appendConversationTurn,
  createConversation,
  createProactiveAgent,
  listConversationTurns,
} from "../src/proactive/Index.js";

const BASE_TIME = Date.parse("2026-08-10T10:00:00.000Z");

function seedSource(
  db: MemoryDb,
  sourceId: string,
  opts?: { domain?: string; category?: string; access?: "full" | "local_only"; project?: string | null }
) {
  db.source({
    source_id: sourceId,
    domain: opts?.domain ?? "work",
    category: opts?.category ?? "mail",
    collection_state: "active",
    access_tier: opts?.access ?? "full",
    project_scope_id: opts?.project ?? null,
    cursor_token: JSON.stringify({ fingerprint: "fp1", at: BASE_TIME }),
    last_synced_at: BASE_TIME,
    last_gap_note: "",
  });
}

function seedOriginal(
  db: MemoryDb,
  sourceId: string,
  extObj: string,
  text: string,
  opts?: {
    domain?: string;
    actorId?: string;
    actorName?: string;
    threadKey?: string;
    originClass?: "owner" | "direct" | "group_or_cc" | "system";
    occurredAt?: number;
    metadata?: Record<string, unknown>;
  }
) {
  return db.ingest({
    source_id: sourceId,
    domain: opts?.domain ?? "work",
    external_object: extObj,
    version_stamp: "v1",
    origin_class: opts?.originClass ?? "direct",
    channel_kind: "human",
    actor_id: opts?.actorId ?? "alice@corp.test",
    actor_name: opts?.actorName ?? "Alice",
    thread_key: opts?.threadKey ?? "",
    title: extObj,
    locator: extObj,
    raw_text: text,
    metadata_json: JSON.stringify({ stamp: "v1", ...(opts?.metadata ?? {}) }),
    occurred_at: opts?.occurredAt ?? BASE_TIME,
    observed_at: opts?.occurredAt ?? BASE_TIME,
  });
}

test("P2-R2-E-P0-2 & P2-R2-E-P2-6: ActionJournal listReceipts is read-only, namespace-scoped, and preserves mandate status/replay", () => {
  let clock = BASE_TIME;
  const db = new MemoryDb(":memory:");
  seedSource(db, "mail:work", { domain: "work", category: "mail" });
  seedSource(db, "mail:personal", { domain: "personal", category: "mail" });
  const journal = new ActionJournal(":memory:", { history: db.driver, now: () => clock });
  try {
    const mkMat = (id: string, source: string, actionSeed: string, body: string): DeliveryMaterial => ({
      item: { id, revision: 1, proposal: "p1" },
      kind: "draft",
      title: "Status update",
      risk: "",
      source,
      origin: "o1",
      grant: 1,
      action: hash("act", actionSeed),
      destination: hash("dest", source),
      output: hash("out", body),
      refs: [],
      from: "me@corp.test",
      target: "bob@corp.test",
      subject: "Hello",
      body,
      seal: hash("seal", actionSeed, body),
      standaloneMail: { to: ["bob@corp.test"], sentSource: source },
    });

    const mWork = mkMat("item-work", "mail:work", "w1", "Weekly report");
    const mPersonal = mkMat("item-personal", "mail:personal", "p1", "Dinner note");
    const route = hash("route", "default");
    const win = {
      notBefore: new Date(clock).toISOString(),
      expiresAt: new Date(clock + 3600_000).toISOString(),
    };

    const authWork = journal.handle(
      { op: "authorize", item: mWork.item, seal: mWork.seal, route, window: win },
      () => mWork
    );
    const authPersonal = journal.handle(
      { op: "authorize", item: mPersonal.item, seal: mPersonal.seal, route, window: win },
      () => mPersonal
    );
    assert.equal(authWork.receipt?.status, "authorized");
    assert.equal(authPersonal.receipt?.status, "authorized");

    // Read-only MCP deliveryStatus must NOT call materialResolver or flip status to "changed"
    const mcp = createLoomerMcpServer({
      namespace: "work",
      allowedNamespaces: ["work"],
      actionJournal: journal,
      now: () => clock,
    });
    const statusRes = mcp.deliveryStatus({ limit: 20 });
    assert.equal(statusRes.ok, true);
    const receipts = statusRes.payload.receipts as Array<{
      ticket: string;
      status: string;
      namespace?: string;
    }>;
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0]?.ticket, authWork.receipt?.ticket);
    assert.equal(receipts[0]?.status, "authorized");
    assert.equal(receipts[0]?.namespace, "work");
    mcp.close();

    // Standing mandate mail compaction keeps status & guards() omits delivery-copy-v1
    const mandateId = "m-weekly";
    const startIso = new Date(clock - 1000).toISOString();
    const endIso = new Date(clock + 7200_000).toISOString();
    journal.mandates.register({
      id: mandateId,
      domain: "work",
      userId: "u1",
      requestHash: hash("req"),
      sources: ["mail:work"],
      permission: hash("perm"),
      route,
      registeredAt: clock - 1000,
      grant: {
        operation: "compose_and_send_mail",
        trigger: "time",
        startsAt: startIso,
        expiresAt: endIso,
        windows: [
          { start: startIso, end: new Date(clock + 3600_000).toISOString() },
          { start: new Date(clock + 3600_000).toISOString(), end: endIso },
        ],
        from: "me@corp.test",
        to: "bob@corp.test",
        scope: "weekly ping",
        condition: "scheduled",
        quiet: true,
      },
    });
    const occ1Action = hash(
      "mandate-mail",
      mandateId,
      hash("window", { start: startIso, end: new Date(clock + 3600_000).toISOString() })
    );
    const occ1: DeliveryMaterial = {
      ...mkMat(`mandate:${mandateId}`, "mail:work", "occ1", "Same template"),
      action: occ1Action,
    };
    const auth1 = journal.handle(
      { op: "authorize", item: occ1.item, seal: occ1.seal, route, window: win },
      () => occ1
    );
    const claim1 = journal.handle(
      { op: "claim", ticket: auth1.receipt!.ticket, seal: occ1.seal, route },
      () => occ1
    );
    journal.handle(
      { op: "permit", ticket: auth1.receipt!.ticket, nonce: claim1.nonce!, seal: occ1.seal, route },
      () => occ1
    );
    journal.handle(
      {
        op: "finish",
        ticket: auth1.receipt!.ticket,
        nonce: claim1.nonce!,
        status: "accepted",
        result: occ1.output,
      },
      () => occ1
    );
    journal.handle({ op: "verified", ticket: auth1.receipt!.ticket, route, result: occ1.output }, () => occ1);

    // Export guards and import into fresh journal; same template body in window 2 must still be allowed
    const exportedGuards = journal.guards();
    clock += 40 * 86_400_000;
    const listedAfterCompact = journal.handle({ op: "list", revalidate: true }, () => {
      throw new Error("should not call");
    });
    assert.ok(Array.isArray(listedAfterCompact.list));
    assert.equal(
      journal.mandates.delivery(
        {
          id: mandateId,
          domain: "work",
          userId: "u1",
          requestHash: "",
          sources: [],
          permission: "",
          route,
          registeredAt: 0,
          grant: {
            operation: "compose_and_send_mail",
            trigger: "time",
            startsAt: startIso,
            expiresAt: endIso,
            windows: [],
            from: "me@corp.test",
            to: "bob@corp.test",
            scope: "",
            condition: "",
            quiet: true,
          },
        },
        hash("window", { start: startIso, end: new Date(BASE_TIME + 3600_000).toISOString() })
      ),
      "verified"
    );

    const journal2 = new ActionJournal(":memory:", { history: db.driver, now: () => BASE_TIME + 3700_000 });
    journal2.importGuards(exportedGuards);
    journal2.mandates.register({
      id: mandateId,
      domain: "work",
      userId: "u1",
      requestHash: hash("req"),
      sources: ["mail:work"],
      permission: hash("perm"),
      route,
      registeredAt: BASE_TIME - 1000,
      grant: {
        operation: "compose_and_send_mail",
        trigger: "time",
        startsAt: startIso,
        expiresAt: endIso,
        windows: [{ start: new Date(BASE_TIME + 3600_000).toISOString(), end: endIso }],
        from: "me@corp.test",
        to: "bob@corp.test",
        scope: "weekly ping",
        condition: "scheduled",
        quiet: true,
      },
    });
    const occ2Action = hash(
      "mandate-mail",
      mandateId,
      hash("window", { start: new Date(BASE_TIME + 3600_000).toISOString(), end: endIso })
    );
    const occ2: DeliveryMaterial = {
      ...mkMat(`mandate:${mandateId}`, "mail:work", "occ2", "Same template"),
      action: occ2Action,
    };
    const auth2 = journal2.handle(
      {
        op: "authorize",
        item: occ2.item,
        seal: occ2.seal,
        route,
        window: { notBefore: new Date(BASE_TIME + 3700_000).toISOString(), expiresAt: endIso },
      },
      () => occ2
    );
    assert.equal(auth2.receipt?.status, "authorized");
    journal2.close();
  } finally {
    journal.close();
    db.close();
  }
});

test("P2-R2-E-P0-3: Triage defers normal items during quiet hours, ignores removed/local_only anti-evidence, and clears immediate notifyAt", () => {
  const quietNow = Date.parse("2026-08-10T15:00:00.000Z"); // 23:00 CST or inside custom UTC quiet window
  const agent = createProactiveAgent({
    namespace: "work",
    externalModel: true,
    quietHours: { start: "00:00", end: "23:59" },
    cardProjection: true,
    now: () => quietNow,
  });
  try {
    seedSource(agent.db, "mail:full", { access: "full" });
    seedSource(agent.db, "mail:local", { access: "local_only" });
    const oFull = seedOriginal(agent.db, "mail:full", "m1", "Please send Q3 deck", {
      threadKey: "t1",
      occurredAt: quietNow - 10_000,
    });
    // Local-only owner reply in the same thread must NOT suppress external triage or leak original_id
    seedOriginal(agent.db, "mail:local", "m-local", "Already sent privately", {
      threadKey: "t1",
      originClass: "owner",
      occurredAt: quietNow - 5_000,
    });

    const deferred = agent.evaluateProposal({
      title: "Send Q3 deck",
      attribution: "direct_request",
      citations: [{ originalId: oFull }],
      now: quietNow,
      quiet: true,
    });
    assert.equal(deferred.kind, "ActionProposed");
    if (deferred.kind === "ActionProposed") {
      assert.equal(deferred.delivery, "later");
    }

    // Immediate delivery must clear notifyAt in next_steps_json
    const imm = agent.evaluateProposal({
      title: "Immediate deck follow-up",
      attribution: "direct_request",
      citations: [{ originalId: oFull }],
      now: quietNow + 60_000,
      quiet: false,
      urgency: "urgent",
      workId: "w-imm",
    });
    assert.equal(imm.kind, "ActionProposed");
    if (imm.kind === "ActionProposed") {
      assert.equal(imm.delivery, "immediate");
      const row = agent.db.driver
        .prepare("SELECT next_steps_json FROM work_items WHERE work_id='w-imm'")
        .get<{ next_steps_json: string }>();
      assert.equal(JSON.parse(row!.next_steps_json).notifyAt, undefined);
    }

    // Cooldown prevents spamming immediate notifications for same work item
    const secondImm = agent.evaluateProposal({
      title: "Immediate deck follow-up",
      attribution: "direct_request",
      citations: [{ originalId: oFull }],
      now: quietNow + 61_000,
      quiet: false,
      urgency: "urgent",
      workId: "w-imm",
    });
    assert.equal(secondImm.kind, "ActionProposed");
    if (secondImm.kind === "ActionProposed") {
      assert.equal(secondImm.delivery, "later");
    }
  } finally {
    agent.close();
  }
});

test("P2-R2-E-P0-4: listConversationTurns filters namespace/tainted and returns latest limit turns", () => {
  const agent = createProactiveAgent({ namespace: "work", externalModel: true, now: () => BASE_TIME });
  try {
    createConversation(agent.db.driver, { conversationId: "c1", namespace: "work", now: BASE_TIME });
    for (let i = 1; i <= 45; i += 1) {
      appendConversationTurn(agent.db.driver, {
        conversationId: "c1",
        namespace: "work",
        role: i % 2 === 1 ? "user" : "assistant",
        content: `turn-${i}`,
        tainted: i === 44,
        now: BASE_TIME + i * 1000,
      });
    }
    appendConversationTurn(agent.db.driver, {
      conversationId: "c1",
      namespace: "other",
      role: "user",
      content: "cross-ns-secret",
      now: BASE_TIME + 50_000,
    });

    const latest = listConversationTurns(agent.db.driver, "c1", 5, {
      namespace: "work",
      externalModel: true,
    });
    assert.ok(latest.some((t) => t.content_md === "turn-45"));
    assert.ok(!latest.some((t) => t.content_md === "turn-1"));
    assert.ok(!latest.some((t) => t.content_md === "turn-44"));
    assert.ok(!latest.some((t) => t.content_md === "cross-ns-secret"));

    const compiled = agent.compileForeground({
      conversationId: "c1",
      namespace: "work",
      externalModel: true,
      query: "",
      currentUserMessage: "latest?",
    });
    const historyText = compiled.prompt.messages.map((m) => m.content).join("\n");
    assert.ok(historyText.includes("turn-45"));
    assert.ok(!historyText.includes("turn-44"));
    assert.ok(!historyText.includes("cross-ns-secret"));
  } finally {
    agent.close();
  }
});

test("P2-R1-C-P1-3, P2-R2-E-P1-3, P2-R2-E-P1-4: backup merge preserves extensions, rewrites owner:* citations, enforces monotonic local_only, and clears proactive tables without double recovery", () => {
  const agent = createProactiveAgent({
    namespace: "work",
    externalModel: false,
    cardProjection: true,
    now: () => BASE_TIME,
  });
  try {
    seedSource(agent.db, "mail:local", { access: "local_only" });
    seedSource(agent.db, "owner:work:shared", { category: "agent_decision", access: "full" });
    const o1 = seedOriginal(agent.db, "mail:local", "loc1", "Confidential board memo");
    const oOwner = seedOriginal(agent.db, "owner:work:shared", "own1", "Owner style note", {
      originClass: "owner",
    });
    agent.db.fact({
      domain: "work",
      fact_kind: "preference",
      basis_kind: "owner",
      topic_key: "style",
      narrative: "Be concise",
      valid_from: BASE_TIME,
      citations_json: JSON.stringify([{ sourceId: "owner:work:shared" }]),
    });
    agent.evaluateProposal({
      title: "Board memo review",
      attribution: "direct_request",
      citations: [{ originalId: o1 }],
      now: BASE_TIME,
    });

    const snapLocal = agent.backup();
    assert.ok((snapLocal.data.work_items ?? []).length >= 1);

    // Combine rewrites owner:* inside citations_json and merges extension tables
    const merged = combineMemoryBackups(
      {
        format: snapLocal.format,
        data: { sources_cursor: [], originals: [], narrative_facts: [] },
        digest: hash({ sources_cursor: [], originals: [], narrative_facts: [] }),
      },
      snapLocal
    );
    const mergedFact = merged.data.narrative_facts.find((f) => f.topic_key === "style");
    assert.ok(String(mergedFact?.citations_json).includes("restored:owner:work:shared"));
    assert.ok((merged.data.work_items ?? []).length >= 1);

    // Merge restore must NOT wipe local proactive rows or downgrade local_only -> full
    const target = createProactiveAgent({ namespace: "work", externalModel: false, now: () => BASE_TIME });
    try {
      seedSource(target.db, "mail:local", { access: "local_only" });
      const oKeep = seedOriginal(target.db, "mail:local", "keep", "Keep me");
      target.evaluateProposal({
        title: "Local work",
        attribution: "direct_request",
        citations: [{ originalId: oKeep }],
        now: BASE_TIME,
      });
      const olderFullSnap = {
        ...snapLocal,
        data: {
          ...snapLocal.data,
          sources_cursor: snapLocal.data.sources_cursor.map((s) =>
            s.source_id === "mail:local" ? { ...s, access_tier: "full" } : s
          ),
        },
      };
      olderFullSnap.digest = hash(olderFullSnap.data);
      target.restore(olderFullSnap, { merging: true });
      assert.equal(target.db.getSource("mail:local")?.access_tier, "local_only");
      const workCount = target.db.driver.prepare("SELECT count(*) n FROM work_items").get<{ n: number }>()?.n;
      assert.ok((workCount ?? 0) >= 2);
    } finally {
      target.close();
    }

    // clearOriginals removes proactive rows citing erased original & avoids double recovery
    const origs = [o1, oOwner];
    agent.db.clearOriginals(origs, true);
    const remainingWorks = agent.db.driver
      .prepare("SELECT count(*) n FROM work_items")
      .get<{ n: number }>()?.n;
    assert.equal(remainingWorks, 0);
  } finally {
    agent.close();
  }
});

test("P2-R2-E-P1-1 & P2-R2-E-P2-2: FactMutations prevents local_only/project supersession of full/global facts and sets retiredAt on undo", () => {
  const db = new MemoryDb(":memory:");
  try {
    seedSource(db, "mail:full", { access: "full", project: null });
    seedSource(db, "mail:local", { access: "local_only", project: null });
    seedSource(db, "ws:projA", { category: "workspace", access: "full", project: "projA" });
    const oFull = seedOriginal(db, "mail:full", "f1", "Global cap 500k");
    const oLocal = seedOriginal(db, "mail:local", "l1", "Local override 100k");
    const oProjA = seedOriginal(db, "ws:projA", "p1", "ProjA cap 200k");

    const fGlobal = db.fact(
      {
        domain: "work",
        fact_kind: "decision",
        basis_kind: "evidence",
        topic_key: "budget",
        supersession_key: "budget:cap",
        narrative: "Global cap 500k",
        valid_from: BASE_TIME,
        citations_json: JSON.stringify([{ originalId: oFull }]),
      },
      BASE_TIME
    );

    db.fact(
      {
        domain: "work",
        fact_kind: "decision",
        basis_kind: "evidence",
        topic_key: "budget",
        supersession_key: "budget:cap",
        narrative: "Local override 100k",
        valid_from: BASE_TIME + 1000,
        citations_json: JSON.stringify([{ originalId: oLocal }]),
      },
      BASE_TIME + 1000
    );
    assert.equal(db.getFact(fGlobal)?.recorded_until, null);

    db.fact(
      {
        domain: "work",
        fact_kind: "decision",
        basis_kind: "evidence",
        topic_key: "budget",
        supersession_key: "budget:cap",
        narrative: "ProjA cap 200k",
        valid_from: BASE_TIME + 2000,
        citations_json: JSON.stringify([{ originalId: oProjA }]),
      },
      BASE_TIME + 2000
    );
    assert.equal(db.getFact(fGlobal)?.recorded_until, null);

    // undoCorrection stamps $.retiredAt and $.retiredReason
    const correctedId = db.correct(fGlobal, "Global cap 600k", BASE_TIME + 3000, BASE_TIME + 3000);
    const correctedFact = db.getFact(correctedId)!;
    const corrOrigId = (JSON.parse(correctedFact.citations_json) as Array<{ originalId: string }>)[0]!
      .originalId;
    db.undoCorrection(correctedId, BASE_TIME + 4000);
    const meta = JSON.parse(db.getOriginal(corrOrigId)!.metadata_json) as {
      retiredAt?: number;
      retiredReason?: string;
    };
    assert.equal(meta.retiredAt, BASE_TIME + 4000);
    assert.equal(meta.retiredReason, "withdrawn");
  } finally {
    db.close();
  }
});
