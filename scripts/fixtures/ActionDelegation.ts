import assert from "node:assert/strict";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { ActionDelivery } from "../../apps/desktop/src/ActionDelivery.js";
import type { DeliveryAccess } from "../../apps/desktop/src/CoreDelivery.js";
import { readLiteFile, verifyLitePlan } from "../../apps/desktop/src/LiteFile.js";
import { mailBinding } from "../../apps/desktop/src/CoreMail.js";
import type { MainRuntime } from "../../apps/desktop/src/MainRuntime.js";
import { hash, iso, liteOriginalId } from "@veloom/context-loom/core/Contracts";
import { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { insertTurn, type LiteIO } from "@veloom/context-loom/lite/LoomWork";
import type { DelegationSetting, MailMandate } from "@veloom/context-loom/lite/ActionDelegation";
import { isolatedRoot, owner } from "./CoreSamples.js";
import { deliveryServices } from "./DeliveryServices.js";

const from = "chen@example.test",
  to = "client@example.test";
const weekly =
  "本月每周五由 chen@example.test 给 client@example.test 自动发项目进展，正文自行撰写，无需再问。";
const verdict = { authorized: true, withinScope: true, conditionMet: true };
const draft = { decision: "send", from, to, subject: "进展", body: "一期按计划进行。", evidence: [] };
const day = 86400000;
export async function harness(t: TestContext) {
  const root = isolatedRoot(t),
    store = new LoomLiteDb(":memory:");
  const { db } = store;
  const { events, account } = await deliveryServices(t, []);
  let now = Date.parse("2026-12-18T04:00:00.000Z");
  const bindings = [mailBinding(account, "mail"), mailBinding(account, "sent")];
  const selection = {
    ...owner,
    mailIds: [account.id],
    automation: { cadence: "daily" as const, events: true, independent: true, notifications: true },
  };
  const access: DeliveryAccess = {
    enabled: true,
    auth: { bindings, selection, revision: 1, engine: "test", automaticEngine: "test" },
    excludedRoot: "",
    options: { selection, projects: [] },
  };
  for (const b of bindings)
    store.source({
      source_id: b.source,
      category: b.category,
      domain: b.domain,
      access_tier: "full",
      collection_state: "active",
      last_synced_at: now,
      cursor_token: JSON.stringify({ fingerprint: b.fingerprint, at: now }),
    });
  const runtime = {
    dataDir: root,
    configStore: { listMailAccountsWithSecrets: async () => [account] },
  } as unknown as MainRuntime;
  let confirmations = 0;
  const open = () =>
    new ActionDelivery(
      runtime,
      db,
      async () => access,
      () => {},
      {
        now: () => now,
        trash: async (path) => renameSync(path, join(root, "retained" + randomUUID())),
        confirm: async () => {
          confirmations++;
          return false;
        },
      }
    );
  let desktop = open();
  t.after(async () => {
    await desktop.close();
    store.close();
  });
  const grant: MailMandate = {
    operation: "compose_and_send_mail",
    from,
    to,
    scope: "项目进展",
    condition: "每周五",
    trigger: "time",
    startsAt: iso(now - day),
    expiresAt: iso(now + 10 * day),
    windows: [0, 7].map((n) => ({ start: iso(now + n * day), end: iso(now + n * day + 3600000) })),
  };
  const configure = async (action: DelegationSetting, text = weekly, popup = false) => {
    const id = "request:" + randomUUID();
    insertTurn(db, id, "work", "user", text, now, []);
    const status = db.prepare("UPDATE agent_turns SET execution_json=? WHERE turn_id=?");
    status.run(JSON.stringify({ status: "running" }), id);
    const response = await desktop.delegations.configure(action, "work", text, popup, undefined, id);
    status.run(JSON.stringify({ status: "completed" }), id);
    return response;
  };
  const register = async () => {
    const response = await configure({ op: "delegation", action: "grant", grant });
    assert.match(response, /已登记/, response);
  };
  const deliveryOptions: Pick<LiteIO, "quiet" | "digestTime" | "signal"> = {};
  let published = 0;
  const run = (...responses: unknown[]) => {
    const io: LiteIO = {
      now,
      owner: owner.name,
      role: owner.role,
      rules: owner.rules,
      ...deliveryOptions,
      verifyPlan: (p) => verifyLitePlan(access, db, p),
      readFile: (id, offset) => readLiteFile(access, db, id, offset),
      infer: async (request) => {
        const response = responses.shift();
        if (typeof response === "function")
          return JSON.stringify(await response(JSON.parse(request.input).context));
        if (!response) throw new Error("model unavailable");
        return JSON.stringify(response);
      },
    };
    return desktop.delegations.run(store, io, () => {
      published++;
    });
  };
  const ingest = (uid = 1) => {
    const b = bindings[0],
      object = "99/" + uid,
      stamp = "mime",
      version = hash(stamp, events.inbox[0]);
    return store.ingest({
      original_id: liteOriginalId(b, object, version),
      source_id: b.source,
      external_object: object,
      version_stamp: version,
      observed_at: now,
      occurred_at: now,
      origin_class: "direct",
      locator: object,
      raw_text: "进展原件",
      ingest_status: "processed",
      metadata_json: JSON.stringify({ stamp }),
    });
  };
  return {
    root,
    account,
    deliveryOptions,
    get published() {
      return published;
    },
    store,
    access,
    db,
    events,
    grant,
    configure,
    register,
    run,
    ingest,
    get desktop() {
      return desktop;
    },
    get now() {
      return now;
    },
    get confirmations() {
      return confirmations;
    },
    advance: (ms: number) => {
      now += ms;
    },
    reopen: async () => {
      await desktop.close();
      desktop = open();
    },
    reports: () =>
      db
        .prepare("SELECT content_md FROM agent_turns WHERE role='assistant_proactive'")
        .all()
        .map((r) => r.content_md)
        .join("\n"),
  };
}

export { from, to, weekly, verdict, draft, day };
