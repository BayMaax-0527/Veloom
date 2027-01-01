import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { Authorization } from "@veloom/context-loom/core/Contracts.js";
import { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import type { CalendarFeedConfig, MailAccountConfig } from "@veloom/shared/OfficeConnectorTypes.js";
import { calendarBinding } from "../apps/desktop/src/CoreCalendar.js";
import { mailBinding } from "../apps/desktop/src/CoreMail.js";
import { hasDuePreMeetingBrief, hasOverdueOutboundFollowUp } from "../apps/desktop/src/LiteAssistantOps.js";
import { extractBriefContent } from "../apps/desktop/src/LoomiBriefContent.js";
import {
  assertDetachedWindowLoomiSurfaceAccess,
  isSurfaceCalendarAuthorized,
  isSurfaceMailAuthorized,
  type SurfacePolicyContext,
  verifySurfaceDeliveryDisclosure,
} from "../apps/desktop/src/SurfaceGovernance.js";
import { chatSurfaceSchema, surfaceRecord } from "../apps/desktop/src/SurfaceStorage.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";

function makeMailAccount(overrides: Partial<MailAccountConfig> = {}): MailAccountConfig {
  return {
    id: "m1",
    name: "Work Mail",
    preset: "custom",
    email: "me@example.com",
    imapHost: "imap.example.com",
    imapPort: 993,
    imapTls: true,
    smtpHost: "smtp.example.com",
    smtpPort: 465,
    smtpTls: true,
    username: "me@example.com",
    authType: "password",
    hasPassword: true,
    enabled: true,
    domainScope: "work",
    ...overrides,
  };
}

function makeCalendarFeed(overrides: Partial<CalendarFeedConfig> = {}): CalendarFeedConfig {
  return {
    id: "c1",
    name: "Work Calendar",
    sourceKind: "macos_calendar",
    location: "",
    calendarIdentifier: "cal-uuid-1",
    allowsWrite: true,
    enabled: true,
    domainScope: "work",
    ...overrides,
  };
}

test("P0-1: Surface mail/calendar governance checks scope, paused, localOnly, outboundBlocked, and disclosure", () => {
  const mail = makeMailAccount();
  const mailSource = mailBinding(mail, "mail").source;
  const cal = makeCalendarFeed();
  const calSource = calendarBinding(cal, "details").source;

  const baseAuth: Authorization = {
    revision: 1,
    engine: "api:test:m",
    selection: {
      name: "Owner",
      role: "PM",
      projectIds: [],
      mailIds: ["m1"],
      calendarIds: ["c1"],
      paused: [],
      captures: false,
      rules: "严禁通过邮件发送报价",
    },
    bindings: [
      { source: mailSource, category: "mail", account: "m1", domain: "work", localOnly: false } as never,
      { source: calSource, category: "calendar", account: "c1", domain: "work", localOnly: false } as never,
    ],
  };

  const policy: SurfacePolicyContext = {
    loomiEnabled: true,
    outboundBlocked: false,
    rules: baseAuth.selection.rules,
    auth: baseAuth,
    selection: baseAuth.selection,
    chatLocalOnly: false,
  };

  assert.equal(isSurfaceMailAuthorized({ kind: "loomi", turnId: "t1", domain: "work" }, mail, policy), true);
  assert.equal(
    isSurfaceCalendarAuthorized({ kind: "loomi", turnId: "t1", domain: "work" }, cal, policy),
    true
  );

  // Domain mismatch blocked
  assert.equal(
    isSurfaceMailAuthorized({ kind: "loomi", turnId: "t1", domain: "personal" }, mail, policy),
    false
  );
  // Excluded mail/calendar ID blocked
  assert.equal(
    isSurfaceMailAuthorized(
      { kind: "loomi", turnId: "t1", domain: "work" },
      makeMailAccount({ id: "m2" }),
      policy
    ),
    false
  );
  assert.equal(
    isSurfaceCalendarAuthorized(
      { kind: "loomi", turnId: "t1", domain: "work" },
      makeCalendarFeed({ id: "c2" }),
      policy
    ),
    false
  );
  // Paused source blocked
  const pausedPolicy: SurfacePolicyContext = {
    ...policy,
    selection: { ...baseAuth.selection, paused: [mailSource, calSource] },
  };
  assert.equal(
    isSurfaceMailAuthorized({ kind: "loomi", turnId: "t1", domain: "work" }, mail, pausedPolicy),
    false
  );
  assert.equal(
    isSurfaceCalendarAuthorized({ kind: "loomi", turnId: "t1", domain: "work" }, cal, pausedPolicy),
    false
  );
  // localOnly calendar blocked
  const localCalPolicy: SurfacePolicyContext = {
    ...policy,
    auth: {
      ...baseAuth,
      bindings: [
        { source: mailSource, category: "mail", account: "m1", domain: "work", localOnly: false } as never,
        { source: calSource, category: "calendar", account: "c1", domain: "work", localOnly: true } as never,
      ],
    },
  };
  assert.equal(
    isSurfaceCalendarAuthorized({ kind: "loomi", turnId: "t1", domain: "work" }, cal, localCalPolicy),
    false
  );
  // Chat global blockOutbound & chatLocalOnly blocked
  assert.equal(
    isSurfaceMailAuthorized({ kind: "chat", sessionId: "s1", messageId: "msg1", blockId: "b1" }, mail, {
      ...policy,
      outboundBlocked: true,
    }),
    false
  );
  assert.equal(
    isSurfaceCalendarAuthorized({ kind: "chat", sessionId: "s1", messageId: "msg1", blockId: "b1" }, cal, {
      ...policy,
      chatLocalOnly: true,
    }),
    false
  );
  // Hidden control chars rejected
  assert.throws(
    () =>
      verifySurfaceDeliveryDisclosure("mail", "", {
        target: "bob@example.com",
        subject: "Hi\u202e",
        body: "Body",
      }),
    /不可见控制符/
  );
  // Principal rule prohibition rejected
  assert.throws(
    () =>
      verifySurfaceDeliveryDisclosure("mail", "禁止给 bob@example.com 发邮件", {
        target: "bob@example.com",
        subject: "Sync",
        body: "Hello",
      }),
    /禁止/
  );
});

test("P0-1: surfaceRecord honors outboundBlocked and canShare override for chat owner", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT);");
    db.exec(chatSurfaceSchema);
    db.prepare("INSERT INTO messages(id, session_id, role) VALUES(?,?,?)").run("msg1", "s1", "assistant");
    const rec = surfaceRecord(
      db,
      {
        owner: { kind: "chat", sessionId: "s1", messageId: "msg1", blockId: "b1" },
        slot: 0,
        digest: "a".repeat(64),
      },
      "chat",
      undefined,
      { outboundBlocked: true, canShare: false }
    );
    assert.equal(rec.outboundBlocked, true);
    assert.equal(rec.canShare, false);
  } finally {
    db.close();
  }
});

test("P0-1: detached workbench window cannot access unbound Loomi turn surface", () => {
  const fakeEvent = { sender: { id: 1 }, senderFrame: { url: "file:///app/dist/ui/index.html" } } as never;
  const fakeRt = {
    appRoot: "/app",
    mainWindow: null,
    workbenchHub: {
      isWindowMainFrame: () => true,
      resolveWindowIdForEvent: () => "det-1",
      getState: () => ({
        group: {
          projectId: "p1",
          projectRoot: "/proj",
          tabs: [
            {
              id: "tab1",
              kind: "artifact",
              lang: "veloom-ui",
              code: "",
              title: "Panel",
              location: { owner: { kind: "loomi", turnId: "allowed-turn", domain: "work" }, slot: 0 },
            },
          ],
        },
      }),
    },
  } as unknown as MainRuntime;

  assert.doesNotThrow(() =>
    assertDetachedWindowLoomiSurfaceAccess(
      fakeRt,
      fakeEvent,
      { kind: "loomi", turnId: "allowed-turn", domain: "work" },
      0
    )
  );
  assert.throws(
    () =>
      assertDetachedWindowLoomiSurfaceAccess(
        fakeRt,
        fakeEvent,
        { kind: "loomi", turnId: "other-turn", domain: "work" },
        0
      ),
    /无权跨边界/
  );
});

test("P0-2 & P0-3: hasDuePreMeetingBrief uses $.calendar.start and hasOverdueOutboundFollowUp finds due awaiting_other", () => {
  const store = new LoomLiteDb(":memory:");
  try {
    const now = Date.now();
    store.source({
      source_id: "cal:work:1",
      domain: "work",
      category: "calendar",
      collection_state: "active",
      access_tier: "full",
      project_scope_id: null,
    });
    // occurred_at is in the past (sync time), actual $.calendar.start is 15 min from now.
    const startIso = new Date(now + 15 * 60_000).toISOString();
    const endIso = new Date(now + 45 * 60_000).toISOString();
    store.ingest({
      source_id: "cal:work:1",
      domain: "work",
      external_object: "ev-1",
      version_stamp: "1",
      title: "Product Sync",
      raw_text: "Discuss roadmap",
      locator: "ev-1",
      origin_class: "direct",
      observed_at: now - 3600_000,
      occurred_at: now - 3600_000,
      ingest_status: "processed",
      fast_wake: 0,
      metadata_json: JSON.stringify({
        calendar: {
          start: startIso,
          end: endIso,
          cancelled: 0,
          allDay: 0,
          attendees: ["alice@example.com"],
        },
      }),
    });
    assert.equal(hasDuePreMeetingBrief(store.db, now), true);
    assert.equal(hasOverdueOutboundFollowUp(store.db, now), false);

    // Insert overdue awaiting_other outbound follow-up with next_check_at set.
    store.db
      .prepare(
        `INSERT INTO work_items(
          work_id, domain, item_kind, origin, title, topic_key, counterparty_id, counterparty_name,
          thread_key, progress_state, progress_note, revision, due_at, next_check_at, muted,
          next_steps_json, citations_json, created_at, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        "fu:1",
        "work",
        "awaiting_other",
        "inferred",
        "Waiting reply",
        "followup",
        "bob@example.com",
        "Bob",
        "th1",
        "open",
        "",
        1,
        now - 1000,
        now - 1000,
        0,
        JSON.stringify({
          checkAt: now - 1000,
          outboundFollowUp: { expectedBy: now - 1000, channel: "email", recipient: "bob@example.com" },
        }),
        "[]",
        now - 2000,
        now - 2000
      );
    assert.equal(hasOverdueOutboundFollowUp(store.db, now), true);
  } finally {
    store.close();
  }
});

test("P1-5: extractBriefContent exports all Tabs panels instead of only active tab", () => {
  const store = new LoomLiteDb(":memory:");
  try {
    const turnId = "turn-brief-1";
    store.db
      .prepare(
        "INSERT INTO agent_turns(turn_id, domain, role, content_md, citations_json, unread, created_at) VALUES(?,?,?,?,?,?,?)"
      )
      .run(turnId, "work", "assistant_proactive", "brief", "[]", 0, Date.now());
    const uiSpec = {
      root: "tabs",
      state: { tab: "summary" },
      elements: {
        tabs: {
          type: "Tabs",
          props: {
            bind: "/tab",
            items: [
              { id: "summary", label: "核心要点" },
              { id: "checklist", label: "会前清单" },
              { id: "redlines", label: "红线与依据" },
            ],
          },
          children: ["t1", "t2", "t3"],
        },
        t1: { type: "Text", props: { content: "要点正文A" } },
        t2: { type: "Text", props: { content: "清单条目B" } },
        t3: { type: "Text", props: { content: "红线内容C" } },
      },
    };
    const md = "```veloom-ui\n" + JSON.stringify(uiSpec) + "\n```";
    const digest = createHash("sha256").update(JSON.stringify(uiSpec)).digest("hex");
    assert.ok(digest.length === 64);
    const out = {
      charts: [],
      events: [],
      replyDrafts: [],
      tables: [],
      artifacts: [],
      versionTokens: [],
    };
    const result = extractBriefContent(store.db, md, "brief:1", out, {
      kind: "loomi",
      turnId,
      domain: "work",
    });
    const text = typeof result === "string" ? result : result.text;
    assert.match(text, /要点正文A/);
    assert.match(text, /清单条目B/);
    assert.match(text, /红线内容C/);
  } finally {
    store.close();
  }
});
