import type { TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { CoreDatabase } from "../../packages/context-loom/src/core/Database.js";
import { resetPulse, type PulseHost } from "../../packages/context-loom/src/core/Pulse.js";
import {
  hash,
  selectionSchema,
  unique,
  check,
  type Authorization,
  type Binding,
  type Original,
} from "../../packages/context-loom/src/core/Contracts.js";
import { workspace, mailbox, sent, owner, isolatedRoot, original, noon, samples } from "./CoreSamples.js";

const lead = "lead@example.test";
export function letter(text: string = samples.ask, id = "ask", direct = true): Original {
  return original(text, id, {
    actor: lead,
    origin: "incoming:" + id,
    locator: "INBOX/" + id,
    mail: { message: "<" + id + ">", direct, sentBySelf: false, recipient: mailbox.account, replyTo: "" },
  });
}
export function reply(text: string = samples.answer, id = "answer", thread = "ask"): Original {
  return original(text, id, {
    actor: mailbox.account,
    origin: "outgoing:" + id,
    locator: "Sent/" + id,
    when: "2026-12-08T02:00:00.000Z",
    mail: {
      message: "<" + id + ">",
      direct: false,
      sentBySelf: true,
      recipient: lead,
      replyTo: "<" + thread + ">",
    },
  });
}
export const names = () => [original(samples.roster, "名册.md"), original(samples.meeting, "纪要.md")];
export const task = (id: string, revision: number) => ({ id, revision, requestId: randomUUID() });

export function setUp(t: TestContext, bindings: Binding[] = [workspace, mailbox, sent], start = noon) {
  const root = isolatedRoot(t);
  let time = Date.parse(start);
  const db = new CoreDatabase(root);
  t.after(() => {
    if (db.sql.isOpen) db.close();
  });
  const pulseHost: PulseHost = { db, now: () => time };
  const configure = (requested: Binding[], selection = owner, engine = "test"): Authorization => {
    const parsedSelection = selectionSchema.parse(selection);
    const sorted = [...requested].sort((a, b) => a.source.localeCompare(b.source));
    check(unique(sorted.map((b) => b.source)).length === sorted.length, "来源重复");
    return db.tx(() => {
      const old = db.auth;
      const next: Authorization = {
        selection: parsedSelection,
        engine,
        revision: old.revision,
        bindings: sorted,
      };
      if (hash(old) === hash(next)) return old;
      db.set("auth", { ...next, revision: old.revision + 1 });
      resetPulse(db, time, old);
      return db.auth;
    });
  };
  configure(bindings);
  const advance = (ms: number) => {
    time += ms;
  };
  return {
    db,
    root,
    pulseHost,
    now: () => time,
    configure,
    advance,
  };
}
