import assert from "node:assert/strict";
import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { MailAccountConfig } from "@veloom/shared/OfficeConnectorTypes.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import {
  type SurfaceActionResult,
  type SurfaceRecord,
  type SurfaceRequest,
  surfaceCreateCalendarEvent,
  surfaceRequest,
  surfaceSendMail,
} from "@veloom/shared/surface/SurfaceStorage.js";
import { mailBinding, parseOriginal } from "../apps/desktop/src/CoreMail.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { type ActionReceipt, chatSurfaceSchema, surfaceRecord } from "../apps/desktop/src/SurfaceStorage.js";

// The production handlers, local SQLite state, MIME parser and ICS reader run unchanged.
// Substitute only the window boundary and services which would touch live accounts.
const handlers = new Map<string, (ev: object, input: unknown) => Promise<SurfaceActionResult>>();
const fixture = {
  handlers,
  mailBinding,
  pages: [] as ReturnType<typeof parseOriginal>[][],
  mail: 0,
  events: 0,
  checks: 0,
  tracked: [] as unknown[],
  verify: true,
};
Object.assign(globalThis, { surfaceConnectorFixture: fixture });
const stubs: Record<string, string> = {
  electron: `export const dialog={showMessageBox:async()=>({response:1})};
   export const BrowserWindow={fromWebContents:()=>null};`,
  "./SecureIpc.js": `export const isTrustedIpcEvent=(_,ev,kind)=>ev.window===kind;
   export const registerTypedIpc=(_,channel,handler)=>f.handlers.set(channel,handler);
   export const resolveIpcSenderWindowId=()=>null;
   export const assertDetachedWindowSessionScope=()=>{};`,
  "./SurfaceSandbox.js": "export const prepareSurfaceApp=()=>{};",
  "./CoreDeliveryMail.js": `export const mailRoute=()=>"route";
    export async function submitStandaloneMail(a,m,ticket,permit) {
      await permit(); f.mail++; return {status:"accepted",result:"match"};
    }
    export async function verifyMailResult(){f.checks++;return f.verify?"match":"different"}`,
  "./CoreCalendarWriteMac.js": `export async function submitMacCalendarWrite({onPreflight,permit}) {
   onPreflight({conflictTitle:"Overlap"}); await permit(); f.events++;return {status:"verified"};
 }`,
  "./CoreMail.js": `export const mailBinding=f.mailBinding;
   export async function* readMailbox(){for(const items of f.pages) yield {items,gaps:[]}}`,
};
const hooks = registerHooks({
  resolve(id, ctx, next) {
    if (
      (ctx.parentURL?.endsWith("/SurfaceIpc.ts") ||
        ctx.parentURL?.endsWith("/SurfaceGovernance.ts") ||
        ctx.parentURL?.endsWith("/OfficeConnectorTools.ts")) &&
      Object.hasOwn(stubs, id)
    ) {
      return {
        shortCircuit: true,
        url:
          "data:text/javascript," +
          encodeURIComponent("const f=globalThis.surfaceConnectorFixture;" + stubs[id]),
      };
    }
    return next(id, ctx);
  },
});
const { registerSurfaceIpc } = await import("../apps/desktop/src/SurfaceIpc.js");
const { executeOfficeConnectorTool } = await import("../apps/desktop/src/OfficeConnectorTools.js");
hooks.deregister();

const account: MailAccountConfig = {
  id: "work",
  name: "Demo",
  email: "demo@example.org",
  username: "demo",
  hasPassword: true,
  preset: "custom",
  imapHost: "test.invalid",
  imapPort: 993,
  imapTls: true,
  smtpHost: "test.invalid",
  smtpPort: 465,
  smtpTls: true,
  enabled: true,
};
const main = { window: "main-only" };
const owner = { kind: "chat" as const, sessionId: "s", messageId: "m", blockId: "b" };
const source = { owner, slot: 0, digest: "a".repeat(64) };
const mail = surfaceSendMail.parse({
  ...source,
  elementId: "draft",
  to: "customer@example.org",
  subject: "Renew",
  body: "Reviewed",
  accountId: "work",
  followUpExpectation: { expectsReply: true, expectedByMs: 2030405060708 },
});
const schedule = surfaceCreateCalendarEvent.parse({
  ...source,
  elementId: "event",
  calendarId: "work",
  title: "Review",
  startIso: "2026-12-31T09:00:00+08:00",
  endIso: "2026-12-31T10:00:00+08:00",
});
const call = (name: string, input: unknown, ev: object = main) =>
  handlers.get("veloom:surface:" + name)!(ev, input);
const send = (input: unknown) => call("sendMail", input);
const create = () => call("createCalendarEvent", schedule);
const configStore = {
  loomSwitches: async () => ({ mailEnabled: true, calendarEnabled: true }),
  listMailAccounts: async () => [
    account,
    { ...account, id: "disabled", enabled: false, email: "hidden@example.org" },
  ],
  listMailAccountsWithSecrets: async () => [
    account,
    { ...account, id: "second", email: "second@example.org" },
  ],
  listCalendarFeeds: async () => [
    {
      id: "work",
      name: "Work",
      enabled: true,
      sourceKind: "macos_calendar",
      allowsWrite: true,
      calendarIdentifier: "work",
    },
    { id: "disabled", name: "Hidden", enabled: false },
  ],
};

test("Surface confirmations honor live Loomi settings and preserve independent confirmed cards across remount and host restart", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE messages(id TEXT PRIMARY KEY, role TEXT, session_id TEXT);
  INSERT INTO messages VALUES ('m','assistant','s'),('turn','assistant','loomi');
  ${chatSurfaceSchema};
  CREATE TABLE agent_turns (turn_id,domain,role,citations_json);
  INSERT INTO agent_turns VALUES ('turn','work','assistant_reply','[{"sourceId":"src"}]');
  CREATE TABLE sources_cursor(source_id,domain,access_tier,collection_state,category);
  INSERT INTO sources_cursor VALUES ('src','work','full','live','mail');
  CREATE TABLE originals(original_id,domain,source_id,external_object,observed_at);
  CREATE TABLE narrative_facts(fact_id,domain,citations_json,created_at);`);
  let blocked = true;
  const rt = {
    configStore,
    mainWindow: { isDestroyed: () => false, isVisible: () => true },
    db: { surface: (r: SurfaceRequest, a?: ActionReceipt) => surfaceRecord(db, r, "chat", a) },
    loomCore: {
      surface: async (r: SurfaceRequest, a?: ActionReceipt) => ({
        ...surfaceRecord(db, r, "loomi", a),
        outboundBlocked: blocked,
      }),
      surfacePolicy: async () => ({
        loomiEnabled: true,
        outboundBlocked: false,
        rules: "",
        auth: { bindings: [] },
        selection: { mailIds: ["work"], calendarIds: ["work"] },
      }),
      trackSentMail: async (data: unknown) => {
        fixture.tracked.push(data);
        return { tracked: true };
      },
    },
  } as unknown as MainRuntime;
  registerSurfaceIpc(rt);
  const loomi = { ...mail, owner: { kind: "loomi", domain: "work", turnId: "turn" } };
  const state = async (r: SurfaceRequest) => (await call("state", r)) as unknown as SurfaceRecord;
  const current = await state({ ...source, targets: "both" });
  assert.deepEqual(
    current.targets?.accounts.map((a) => a.email),
    ["demo@example.org"]
  );
  assert.deepEqual(
    current.targets?.calendars.map((a) => a.id),
    ["work"]
  );
  assert.match((await send(loomi)).error ?? "", /禁止/);
  assert.equal(fixture.mail, 0);
  assert.equal((await send({ ...mail, owner: { ...owner, messageId: "missing" } })).ok, false);
  assert.equal(fixture.mail, 0);
  await Promise.all([send(mail), send(mail), create(), create()]);
  assert.equal(fixture.mail, 1);
  assert.equal(fixture.events, 1);
  assert.equal(fixture.checks, 1);
  assert.equal(fixture.tracked.length, 1);
  assert.deepEqual(
    (fixture.tracked[0] as { followUpExpectation: unknown }).followUpExpectation,
    mail.followUpExpectation
  );
  await state({ ...source, save: { revision: 0, changes: { checked: true } } });
  assert.equal(
    surfaceRequest.safeParse({ ...source, save: { revision: 1, changes: { $actions: "forged" } } }).success,
    false
  );
  registerSurfaceIpc(rt);
  assert.equal((await send(mail)).status, "verified");
  assert.equal((await create()).conflictTitle, "Overlap");
  assert.equal(fixture.mail, 1);
  assert.equal(fixture.events, 1);
  const saved = await state(source);
  assert.deepEqual(saved.changes, { checked: true });
  assert.equal(saved.receipts?.["mail:draft"]?.mail?.body, "Reviewed");
  assert.equal(saved.receipts?.["cal:event"]?.event?.title, "Review");
  const popup = { window: "loomi-only", sender: {} };
  blocked = false;
  assert.equal((await call("sendMail", loomi, popup)).ok, false);
  const restore = registerSurfaceIpc(rt);
  restore(popup.sender as Electron.WebContents, "turn");
  fixture.verify = false;
  assert.equal((await call("sendMail", loomi, popup)).status, "accepted");
  assert.equal(fixture.mail, 2);
  assert.equal(fixture.checks, 2);
  assert.equal(fixture.tracked.length, 2);
  assert.equal(
    (await call("createCalendarEvent", { ...schedule, owner: loomi.owner }, popup)).status,
    "verified"
  );
  assert.equal(fixture.events, 2);
});

test("connector searches do not stop at page four or read only six pages; original To and Cc stay distinct", async () => {
  const example = parseOriginal(
    "Date: " +
      new Date().toUTCString() +
      "\r\nFrom: sender@example.org\r\nTo: demo@example.org, peer@example.org\r\nCc: cc@example.org\r\nReply-To: customer@example.org\r\nSubject: test\r\n\r\nbody",
    mailBinding(account, "mail"),
    "42",
    1
  );
  fixture.pages = Array.from({ length: 7 }, (_, page) =>
    Array.from({ length: 16 }, (_, i) => ({
      ...example,
      object: "42/" + (112 - page * 16 - i),
      title: page === 4 && i === 0 ? "Needle" : "Other",
    }))
  );
  const ask = async (name: string, args: Record<string, unknown>) =>
    JSON.parse(
      (
        await executeOfficeConnectorTool(
          { configStore } as unknown as MainRuntime,
          "veloom_" + name,
          args,
          AbortSignal.timeout(5000)
        )
      ).outputText
    );
  assert.equal((await ask("mail_list_accounts", {})).accounts.length, 1);
  assert.equal((await ask("calendar_list_sources", {})).calendars.length, 1);
  const second = (await ask("mail_search", { account: "second", folder: "sent", limit: 1 })).messages[0];
  const reread = await ask("mail_read", { objectId: second.objectId });
  assert.equal(reread.account.id, "second");
  assert.equal(reread.folder, "sent");
  const hit = (await ask("mail_search", { query: "Needle", sender: "cc@example.org", days: 30, limit: 1 }))
    .messages[0];
  assert.match(hit.objectId, /:inbox:42\/48$/);
  assert.deepEqual(hit.replyTo, ["customer@example.org"]);
  assert.deepEqual((await ask("mail_read", { objectId: hit.objectId })).message.replyTo, hit.replyTo);
  const message = (await ask("mail_read", { objectId: "42/1" })).message;
  assert.deepEqual(message.cc, ["cc@example.org"]);
  assert.match(message.to, /peer@example.org/);
});

test("ICS queries sort all sources before limiting and expanding the future preserves requested history", async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "VeloomCalendar"));
  t.after(() => moveToSystemTrash(root).catch(() => {}));
  const stamp = (days: number) =>
    new Date(Date.now() + days * 86400000)
      .toISOString()
      .replace(/[-:]/g, "")
      .replace(/\.\d+Z/, "Z");
  async function feed(name: string, day: number) {
    const location = join(root, name + ".ics");
    await writeFile(
      location,
      [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//Veloom//EN",
        "BEGIN:VEVENT",
        "UID:" + name,
        "DTSTAMP:" + stamp(-40),
        "DTSTART:" + stamp(day),
        "DTEND:" + stamp(day + 0.1),
        "SUMMARY:" + name,
        "END:VEVENT",
        "END:VCALENDAR",
        "",
      ].join("\r\n")
    );
    return { id: name, name, location, enabled: true, sourceKind: "ics_file" };
  }
  const feeds = [await feed("Later", 6), await feed("Soon", 0.1), await feed("Earlier", -3)];
  const rt = {
    configStore: { ...configStore, listCalendarFeeds: async () => feeds },
  } as unknown as MainRuntime;
  const events = async (args: Record<string, unknown>) =>
    JSON.parse(
      (await executeOfficeConnectorTool(rt, "veloom_calendar_list_events", args, AbortSignal.timeout(5000)))
        .outputText
    ).events.map((e: { title: string }) => e.title);
  assert.deepEqual(await events({ daysBack: 0, daysAhead: 7, limit: 1 }), ["Soon"]);
  assert.deepEqual(await events({ daysBack: 30, daysAhead: 30 }), ["Earlier", "Soon", "Later"]);
  feeds.push(await feed("Ongoing", -0.05));
  assert.deepEqual(await events({ daysBack: 0, daysAhead: 7 }), ["Ongoing", "Soon", "Later"]);
});
