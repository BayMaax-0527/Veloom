import assert from "node:assert/strict";
import { lookup } from "node:dns/promises";
import { join } from "node:path";
import { test } from "node:test";
import { ActionDelivery } from "../../apps/desktop/src/ActionDelivery.js";
import type { DeliveryAccess } from "../../apps/desktop/src/CoreDelivery.js";
import { mailBinding, parseOriginal } from "../../apps/desktop/src/CoreMail.js";
import type { MainRuntime } from "../../apps/desktop/src/MainRuntime.js";
import { iso, liteOriginalId } from "../../packages/context-loom/src/core/Contracts.js";
import { LoomLiteDb } from "../../packages/context-loom/src/lite/LoomLiteDb.js";
import type { LiteFacets } from "../../packages/shared/src/LoomLite.js";
import type { MailAccountConfig } from "../../packages/shared/src/OfficeConnectorTypes.js";
import { isolatedRoot, owner, samples } from "./CoreSamples.js";
import type { TransportSetup } from "./DeliveryTransportServer.js";

// Started as a separate process because Node loads extra public CA certificates at startup.
// Never accept a hostname, account, password, authorization or payload from the caller.
test("isolated TLS client", async (t) => {
  const { scenario, imap, smtp } = JSON.parse(process.env.VELOOM_TEST_TRANSPORT!) as TransportSetup;
  for (const port of [imap, smtp]) assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
  const addresses = await lookup("localhost", { all: true });
  assert.ok(addresses.some((v) => v.address === "127.0.0.1"));
  assert.ok(addresses.every((v) => v.address === "::1" || v.address === "127.0.0.1"));

  const root = isolatedRoot(t);
  const store = new LoomLiteDb(join(root, "history.sqlite"));
  const { db } = store;

  const account: MailAccountConfig = {
    id: "local",
    name: "回环测试邮箱",
    preset: "custom",
    email: "chen@example.test",
    username: "chen@example.test",
    password: "loopback-secret",
    hasPassword: true,
    enabled: true,
    smtpHost: scenario.endsWith("-ip") ? "127.0.0.1" : "localhost",
    smtpPort: smtp,
    smtpTls: ![
      "upgrade",
      "upgrade-ip",
      "untrusted-ip",
      "wrong-host-ip",
      "untrusted-upgrade",
      "no-upgrade",
    ].includes(scenario),
    imapHost: "localhost",
    imapPort: imap,
    imapTls: true,
    domainScope: "work",
  };
  const inbox = mailBinding(account, "mail");
  const sent = mailBinding(account, "sent");
  const bindings = [inbox, sent];
  const selection = { ...owner, mailIds: [account.id] };
  const access: DeliveryAccess = {
    auth: { bindings, selection, revision: 1, engine: "test" },
    enabled: true,
    excludedRoot: "",
    options: { selection, projects: [] },
  };

  // Seed only the synthetic original under the TLS endpoint's binding.
  // Both external reads made by delivery must still obtain it over actual TLS.
  const at = Date.now() - 1000;
  for (const b of bindings) {
    store.source({
      source_id: b.source,
      category: b.category,
      domain: b.domain,
      access_tier: "full",
      collection_state: "active",
      last_synced_at: at,
      cursor_token: JSON.stringify({ fingerprint: b.fingerprint, at }),
    });
  }
  const syntheticRaw = [
    "Message-ID: <ask@example.test>",
    "Subject: 统计",
    "From: lead@example.test",
    "To: chen@example.test",
    "Date: Mon, 07 Dec 2026 05:00:00 GMT",
    "Content-Type: text/plain; charset=utf-8",
    "",
    samples.ask,
  ].join("\r\n");
  const message = parseOriginal(syntheticRaw, inbox, "99", 1);
  const sourceRef = store.ingest({
    original_id: liteOriginalId(inbox, message.object, message.version),
    source_id: inbox.source,
    external_object: message.object,
    version_stamp: message.version,
    origin_class: "direct",
    actor_id: message.actor,
    title: message.title,
    locator: message.locator,
    raw_text: message.text,
    observed_at: at,
    occurred_at: Date.parse(message.when),
    metadata_json: JSON.stringify({ mail: message.mail, stamp: message.stamp, origin: message.origin }),
  });

  const selectionItem = { id: "card", proposal: "reply", revision: 1 };
  const facets: LiteFacets = {
    replyDrafts: [
      {
        id: selectionItem.proposal,
        revision: selectionItem.revision,
        sourceRef,
        channel: "email",
        recipient: message.actor,
        subject: "Re: 统计",
        bodyText: "已按15人核对，请查阅。",
        dependencies: [{ originalId: sourceRef }],
      },
    ],
  };
  db.prepare(
    "INSERT INTO work_items(work_id,item_kind,progress_state,title,created_at,updated_at) VALUES('work1','owner_todo','open','核对人数',?,?)"
  ).run(at, at);
  store.card(
    {
      card_id: selectionItem.id,
      work_id: "work1",
      work_revision: 1,
      domain: "work",
      dedupe_key: "tls-test",
      title: "人才盘点回复",
      prepared_summary: "已备好回复草稿",
      card_state: "open",
      citations_json: JSON.stringify([{ originalId: sourceRef }]),
      facets_json: JSON.stringify(facets),
      initial_snap_json: "{}",
    },
    at
  );

  const runtime = {
    dataDir: root,
    configStore: { listMailAccountsWithSecrets: async () => [account] },
  } as unknown as MainRuntime;
  const desktop = new ActionDelivery(
    runtime,
    db,
    async () => access,
    () => {},
    { confirm: async () => true }
  );
  t.after(async () => {
    await desktop.close();
    store.close();
  });

  const view = await desktop.deliveryReview(selectionItem);
  const row = await desktop.deliveryIssue({
    reviewId: view.reviewId,
    ...(scenario === "timed-out" ? { expiresAt: iso(Date.now() + 2000) } : {}),
  });
  const result = { status: row.status, after: row.status, refusedRead: false, blockedReplay: false };
  if (row.status === "accepted" || row.status === "unknown") {
    try {
      await desktop.deliveryVerify(row.ticket);
    } catch {
      result.refusedRead = true;
    }
    result.after = (await desktop.deliveryList())[0].status;
  }
  if (row.status === "accepted" || row.status === "unknown") {
    try {
      await desktop.deliveryReview(selectionItem);
    } catch {
      result.blockedReplay = true;
    }
  } else if (row.status === "rejected") {
    try {
      await desktop.deliveryIssue({ reviewId: view.reviewId });
    } catch {
      result.blockedReplay = true;
    }
  }
  console.log("TLS_RESULT " + JSON.stringify(result));
});
