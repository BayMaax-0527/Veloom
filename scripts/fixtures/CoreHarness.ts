import type { TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { CoreDatabase } from "../../packages/context-loom/src/core/Database.js";
import { Journal } from "../../packages/context-loom/src/core/Journal.js";
import { Documents } from "../../packages/context-loom/src/core/Documents.js";
import { Pipeline } from "../../packages/context-loom/src/core/Pipeline.js";
import {
  hash,
  type Binding,
  type Original,
  type Services,
} from "../../packages/context-loom/src/core/Contracts.js";
import { fixtureModel, offline } from "./CoreReplay.js";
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
  const journal = new Journal(db, () => time);
  const docs = new Documents(journal);
  t.after(() => {
    if (db.sql.isOpen) db.close();
  });
  const configure = (requested: Binding[], selection = owner, engine = "test") => {
    const revision = db.auth.revision;
    return journal.configure({ revision, selection, bindings: requested, engine }, revision);
  };
  configure(bindings);
  const sources = new Map<string, Original[]>();
  const service = offline(sources);
  const run = async (services: Services = service, signal = new AbortController().signal) => {
    const grant = journal.start(fixtureModel, db.auth.revision);
    return new Pipeline(journal, grant, services, signal).execute();
  };
  const set = (b: Binding, ...values: Original[]) => sources.set(b.source, values);
  const seed = () => {
    set(mailbox, letter());
    set(workspace, ...names());
  };
  const decision = () => {
    const d = docs.list().find((v) => v.topic === "人才盘点" && v.period === "2026年四季度")!;
    const p = d.proposals.find((v) => v.kind === "decision")!;
    const input = { ...task(d.id, d.revision), proposal: p.id, choice: 0 };
    return { input, result: docs.change("decide", input) };
  };
  const advance = (ms: number) => {
    time += ms;
  };
  return {
    db,
    root,
    journal,
    docs,
    service,
    run,
    set,
    seed,
    decision,
    sources,
    configure,
    advance,
    digest: () => hash(docs.list()),
  };
}
