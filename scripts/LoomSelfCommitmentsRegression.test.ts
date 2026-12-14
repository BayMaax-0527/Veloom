import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { captureBinding, readCaptures } from "../apps/desktop/src/CoreCaptures.js";
import { chatBinding, readChat } from "../apps/desktop/src/CoreChatSource.js";
import { mailBinding, parseOriginal } from "../apps/desktop/src/CoreMail.js";
import { saveQuickInboxCapture } from "../apps/desktop/src/QuickInbox.js";
import {
  type Binding,
  hash,
  key,
  type Original,
  type Services,
  type StoredOriginal,
} from "../packages/context-loom/src/core/Contracts.js";
import { stageDuties } from "../packages/context-loom/src/core/Duties.js";
import {
  acceptBlocks,
  type Claim,
  extractRequest,
  groupObservations,
  observations,
  responsible,
} from "../packages/context-loom/src/core/Evidence.js";
import { receiptFor, routineRequest } from "../packages/context-loom/src/core/Obligations.js";
import { prioritize } from "../packages/context-loom/src/core/Preview.js";
import type { Analysis, Candidate, Context } from "../packages/context-loom/src/core/Reasoning.js";
import {
  authoredByOwner,
  inactiveSelfCommitment,
  isCommitmentEvidence,
  isSelfCommitment,
} from "../packages/context-loom/src/core/SelfCommitments.js";
import { listTasks } from "../packages/context-loom/src/core/Tasks.js";
import { GLOBAL_LOOM_ID } from "../packages/shared/src/LoomTypes.js";
import type { MailAccountConfig } from "../packages/shared/src/OfficeConnectorTypes.js";
import { setUp } from "./fixtures/CoreHarness.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { noon, original, owner, page, workspace } from "./fixtures/CoreSamples.js";

const account: MailAccountConfig = {
  id: "business",
  name: "工作",
  preset: "custom",
  email: "owner@example.test",
  username: "owner",
  imapHost: "mail.example.test",
  imapPort: 993,
  imapTls: true,
  smtpHost: "",
  smtpPort: 465,
  smtpTls: true,
  enabled: true,
  hasPassword: true,
};
const sent = mailBinding(account, "sent"),
  inbox = mailBinding(account, "mail"),
  capture = captureBinding("work");
const me = { ...owner, mailIds: [account.id], captures: true };
const scope = { group: "运营组", period: "2026年四季度", topic: "营收复核" };
const header = "运营组 2026年四季度 营收复核。";
const action = "在周五前提交差异分析",
  pledge = "我会" + action + "。";
const at = "2026-12-07T04:00:00.000Z";
const live = () => new AbortController().signal;
type Raw = Omit<Claim, "start" | "end">;
const claim = (quote: string, value = action, partial: Partial<Raw> = {}): Raw => ({
  ...scope,
  quote,
  value,
  kind: "fact",
  subject: "我",
  attribute: "安排",
  effective: "",
  ...partial,
});

function send(text: string, n = 1, title = "营收复核", from = account.email) {
  return parseOriginal(
    [
      "Date: Mon, 7 Dec 2026 12:00:00 +0800",
      "From: " + from,
      "To: lead@example.test",
      "Message-ID: <item" + n + "@example.test>",
      "Subject: " + title,
      "Content-Type: text/plain; charset=utf-8",
      "",
      "" + text,
    ].join("\r\n"),
    sent,
    "922",
    n
  );
}

async function record(dataDir: string, text: string, when = at) {
  await saveQuickInboxCapture({
    dataDir,
    projectId: GLOBAL_LOOM_ID,
    now: new Date(when),
    input: { text, domainScope: "work" },
  });
  for await (const p of readCaptures(capture, dataDir, noon, live())) {
    const item = p.items.find((o) => o.text === text && o.when === when);
    if (item) return item;
  }
  throw new Error("缺少测试速记");
}

async function conversation(t: TestContext, text: string) {
  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(at) });
  const project = db.upsertProject("fixture", "/fixture");
  const { id } = db.createSession(project.id, "api:fixture", "离线对话");
  db.updateSessionConfig(id, { loomReferenceEnabled: true });
  db.addMessage({ sessionId: id, role: "assistant", content: header + "我会负责全部费用。" });
  db.addMessage({ sessionId: id, role: "user", content: text });
  t.mock.timers.reset();
  const chat = chatBinding(db, id, "work");
  const records: Original[] = [];
  for await (const p of readChat(db, chat, noon, live(), [])) records.push(...p.items);
  assert.deepEqual(
    records.map((o) => o.text),
    [text]
  );
  db.updateSessionConfig(id, { loomReferenceEnabled: false });
  assert.throws(() => chatBinding(db, id, "work"), /未开启/);
  return { chat, item: records[0] };
}

interface Input {
  source: Binding;
  item: Original;
  claims: Raw[];
}
/** Use the production listing and S1 validation so the test cannot accidentally
 * grant authorship by constructing an Observation or a proposal itself. */
function extract(h: ReturnType<typeof setUp>, inputs: Input[], selection = me) {
  const bindings = [...new Set(inputs.flatMap((i) => (i.source === sent ? [sent, inbox] : [i.source])))];
  h.configure(bindings, selection);
  const grant = h.journal.start(fixtureModel, h.db.auth.revision);
  for (const b of bindings) {
    h.journal.receive(
      grant,
      page(
        b,
        inputs.filter((i) => i.source === b).map((i) => i.item)
      ),
      new Set(),
      ""
    );
  }
  h.journal.advance(grant, "S1");
  const blocks = inputs.map(({ source, item }) => {
    const id = key(source.source, source.fingerprint, item.object, item.version);
    const evidence = h.db.get<StoredOriginal>("SELECT data FROM originals WHERE id=?", id)!;
    return { id: key(id, 0), evidence, offset: 0, content: evidence.text };
  });
  const results = inputs.map(({ claims }, i) => ({ block: i + 1, status: "facts", claims, reason: "" }));
  const result = acceptBlocks(h.journal, grant, blocks, { results }, hash("offline"));
  assert.equal(result.error, "");
  assert.equal(result.pending.length, 0);
  const facts = observations(h.db, noon);
  assert.equal(facts.length, inputs.length);
  return facts;
}

test("A first-person action needs the host and an unbroken sentence, not a model label", (t) => {
  const h = setUp(t, []);
  const invalid = [
    "如果获批，" + pledge,
    "请在对方批准之后再说。\n如果批了。\n" + pledge,
    "周南说：" + pledge,
    "周南：\n" + pledge,
    "周南的原话是\n" + pledge,
    "“" + pledge + "”",
    "> " + pledge,
    "-----Original Message-----\n" + pledge,
    "On Monday Alice wrote:\n" + pledge,
    "这是一个示例。\n" + pledge,
    "以下是邮件草稿。\n" + pledge,
    "请翻译这句话。\n" + pledge,
    "给我生成一个回信。\n" + pledge,
    "一旦获批。\n" + pledge,
    "请你扮演周南。\n" + pledge,
    "请帮我写一封信。\n" + pledge,
    pledge + "仅供参考。",
    pledge + "我撤回这项承诺。",
    pledge + "改由周南负责。",
    pledge + "已完成。",
    pledge + "但要等主管批准。",
    pledge + "前提是拿到批准。",
    "我不会" + action + "。",
    "我可能" + action + "。",
    "我会尽量" + action + "。",
    "我考虑" + action + "。",
    "我会" + action + "吗？",
    "我会" + action + "？",
    "我会" + action + "，如果客户同意。",
    "我会" + action + "，不过还要等审批。",
    "我已经" + action + "。",
    "我们会" + action + "。",
    "请提醒我" + action + "。",
  ];
  const inputs: Input[] = invalid.map((text, i) => {
    const quote = text.includes(pledge) ? pledge : text.replace(/[。？]$/, "");
    return {
      source: sent,
      item: send(header + text, i + 1),
      claims: [claim(quote, action, { kind: "request", attribute: "本人承诺" })],
    };
  });
  for (const [i, tail] of [
    "收到。",
    "好的。",
    "我会游泳。",
    "我会考虑。",
    "我会整理一下。",
    "请你提交差异分析。",
  ].entries()) {
    inputs.push({
      source: sent,
      item: send(header + tail, 100 + i),
      claims: [
        claim(tail, tail, {
          kind: "request",
          subject: tail.includes("我") ? "我" : "",
          attribute: "本人承诺",
        }),
      ],
    });
  }
  for (const [i, kind] of (["idea", "open", "result", "decision", "change"] as const).entries()) {
    inputs.push({
      source: sent,
      item: send(header + pledge, 200 + i),
      claims: [claim(pledge, action, { kind, attribute: "本人承诺" })],
    });
  }
  for (const [i, title] of ["Fwd: 营收复核", "草稿", "Draft"].entries()) {
    inputs.push({ source: sent, item: send(header + pledge, 300 + i, title), claims: [claim(pledge)] });
  }
  const facts = extract(h, inputs);
  for (const f of facts) {
    assert.equal(isSelfCommitment(f), false, f.original.text);
    assert.equal(isCommitmentEvidence(f.view), false, f.original.text);
    assert.equal(responsible(f, me), false, f.original.text);
  }
});

test("A the extra S1 guidance stays local to a direct promise in a user-authored source", () => {
  function instruction(item: Original, b: Binding) {
    const evidence: StoredOriginal = {
      ...item,
      ...b,
      id: key(b.source, b.fingerprint, item.object, item.version),
      collected: noon,
    };
    return extractRequest([{ id: key(evidence.id, 0), evidence, offset: 0, content: item.text }], noon)
      .system;
  }
  const standard = extractRequest([], noon).system;
  for (const text of [
    "收到。",
    "本批确认按正式12人上报，3名候补单列。",
    "我会考虑。",
    "我已提交差异分析。",
    "我会在周五前提交差异分析？",
    "如果获批，" + pledge,
    "> " + pledge,
    "草稿：" + pledge,
    pledge + "我撤回承诺。",
  ]) {
    assert.equal(instruction(send(header + text), sent), standard, text);
  }
  for (const b of [inbox, workspace]) assert.equal(instruction(send(header + pledge), b), standard);
  assert.equal(instruction(send(header + pledge, 1, "营收复核", "other@example.test"), sent), standard);
  assert.match(instruction(send(header + pledge), sent).slice(standard.length), /第一人称/);
});

test("A another sender, a document or a changed identity cannot become the owner", async (t) => {
  const h = setUp(t, []);
  const text = header + pledge;
  const { chat, item } = await conversation(t, text);
  const note = await record(h.root, text);
  const copied = await record(h.root, header + "陈澈：" + pledge);
  const claims = [claim(pledge, action, { kind: "request", attribute: "本人承诺" })];
  const outgoing = send(text);
  const wrong = send(text, 2);
  const bad = send(text, 3);
  const inputs = [
    { source: sent, item: send(text, 4, "营收复核", "colleague@example.test"), claims },
    { source: sent, item: { ...wrong, mail: { ...wrong.mail!, sentBySelf: false } }, claims },
    { source: sent, item: { ...bad, mail: { ...bad.mail!, message: "" } }, claims },
    { source: sent, item: { ...outgoing, origin: "unverified" }, claims },
    { source: workspace, item: original(text, "doc.md", { actor: "本人记录" }), claims },
    { source: capture, item: { ...note, version: hash("different") }, claims },
    {
      source: capture,
      item: copied,
      claims: [claim("陈澈：" + pledge, action, { subject: owner.name, kind: "request" })],
    },
    { source: chat, item: { ...item, actor: "assistant" }, claims },
  ];
  assert.ok(
    extract(h, inputs, { ...me, chatIds: [chat.account] }).every(
      (f) => !isSelfCommitment(f) && !responsible(f, me)
    )
  );
});

test("A no self-assignment from an unselected or paused source, a broken host pair, or a mismatched stored row", (t) => {
  const h = setUp(t, []);
  const input = { source: sent, item: send(header + pledge), claims: [claim(pledge)] };
  const [f] = extract(h, [input]);
  assert.ok(isSelfCommitment(f));
  assert.ok(responsible(f, me));
  assert.equal(isSelfCommitment({ ...f, ownerAuthored: undefined }), false);
  assert.equal(responsible(f, { ...me, name: "" }), false);
  assert.equal(responsible(f, { ...me, mailIds: [] }), false);
  assert.equal(responsible(f, { ...me, paused: [sent.source] }), false);
  const auth = h.db.auth;
  assert.equal(authoredByOwner({ ...auth, selection: { ...me, mailIds: [] } }, f.original), false);
  assert.equal(authoredByOwner({ ...auth, bindings: [sent] }, f.original), false);
  assert.equal(authoredByOwner({ ...auth, selection: { ...me, paused: [inbox.source] } }, f.original), false);
  h.db.run("UPDATE originals SET identity=? WHERE id=?", hash("wrong"), f.original.id);
  assert.ok(observations(h.db, noon).every((item) => !isSelfCommitment(item) && !responsible(item, me)));
});

test("A multiple accepted forms retain their exact task, avoid conflating a quoted tail and obey routine opt-outs", (t) => {
  const h = setUp(t, []);
  const forms = [
    pledge,
    "本人将在周五前提交差异分析。",
    "我负责汇总年度预算。",
    "收到，我来整理日常台账。",
    "我承诺明天下午提交差异分析。",
    "我会最晚下周一提交差异分析",
  ];
  const tasks = [
    action,
    action,
    "汇总年度预算",
    "整理日常台账",
    "明天下午提交差异分析",
    "最晚下周一提交差异分析",
  ];
  const facts = extract(
    h,
    forms.map((line, i) => ({
      source: sent,
      item: send(header + line + "\n> 这是他人的邮件草稿。", i + 1),
      claims: [
        claim(header + line, i === 5 ? "差异分析" : tasks[i], {
          subject: i === 1 ? "本人" : i === 5 ? "我" : "",
        }),
      ],
    }))
  );
  assert.equal(facts.length, forms.length);
  for (const f of facts) {
    const i = forms.indexOf(f.claim.quote);
    assert.notEqual(i, -1);
    assert.equal(f.claim.value, tasks[i]);
    assert.equal(f.claim.quote, f.original.text.slice(f.view.start, f.view.end));
    assert.ok(responsible(f, me) && isSelfCommitment(f));
    assert.equal(routineRequest(f), i === 3);
  }
});

test("A future intent in sent mail is no answer, even if S1 clipped its future tense and reported a result", (t) => {
  const h = setUp(t, []);
  const request = "陈澈，请回复确认差异分析。";
  const received = parseOriginal(
    [
      "Date: Mon, 7 Dec 2026 11:00:00 +0800",
      "From: lead@example.test",
      "To: " + account.email,
      "Message-ID: <ask@example.test>",
      "Subject: 营收复核",
      "",
      header + request,
    ].join("\r\n"),
    inbox,
    "923",
    1
  );
  const answer = "确认差异分析。";
  const attempts = ["我会", "我将", "我来", "我负责", "本人承诺", ""];
  const facts = extract(h, [
    {
      source: inbox,
      item: received,
      claims: [claim(request, "回复确认差异分析", { kind: "request", subject: owner.name })],
    },
    ...attempts.map((future, i) => {
      const item = parseOriginal(
        [
          "Date: Mon, 7 Dec 2026 12:00:00 +0800",
          "From: " + account.email,
          "To: lead@example.test",
          "In-Reply-To: <ask@example.test>",
          "Message-ID: <reply" + i + "@example.test>",
          "Subject: Re: 营收复核",
          "",
          header + future + answer,
        ].join("\r\n"),
        sent,
        "922",
        i + 1
      );
      return { source: sent, item, claims: [claim(answer, "确认差异分析", { kind: "result", subject: "" })] };
    }),
  ]);
  const ask = facts.find((f) => f.original.category === "mail")!;
  for (const f of facts.filter((f) => f !== ask)) {
    const [matter] = groupObservations([ask, f]);
    assert.equal(
      receiptFor(matter, ask),
      f.original.text === header + answer ? f : undefined,
      f.original.text
    );
  }
});

test("A only a strictly later unquoted owner statement for this exact action and object can retire a commitment", async (t) => {
  const h = setUp(t, []);
  const done = "我已提交差异分析。";
  const past = "2026-12-06T04:00:00.000Z";
  const examples: Array<[string, boolean, string?, string?]> = [
    [done, true],
    ["差异分析已提交。", true],
    ["我不再提交差异分析。", true],
    ["我撤回了提交差异分析的承诺。", true],
    ["我已经提交了差异分析。", true],
    ["我还没有提交差异分析。", false],
    ["我已提交差异分析草稿。", false],
    ["我已提交差异分析附件。", false],
    ["我已整理差异分析。", false],
    ["周南已提交差异分析。", false],
    ["我已提交利润差异分析。", false],
    ["据说我已提交差异分析。", false],
    ["我已提交差异分析？", false],
    ["如果我已提交差异分析。", false, done],
    ["周南说：" + done, false, done],
    ["> " + done, false, done],
    [done, false, done, past],
    [done, false, done, at],
  ];
  const inputs: Input[] = [{ source: sent, item: send(header + pledge), claims: [claim(pledge)] }];
  for (const [i, [text, , quote, when]] of examples.entries()) {
    const item = await record(
      h.root,
      header + text,
      when ?? new Date(Date.parse(noon) - 60000 + i * 1000).toISOString()
    );
    inputs.push({
      source: capture,
      item,
      claims: [claim(quote ?? text, "差异分析", { subject: "", kind: "result" })],
    });
  }
  const facts = extract(h, inputs);
  const ask = facts.find(isSelfCommitment)!;
  assert.ok(ask);
  for (const [i, [text, expected]] of examples.entries()) {
    const f = facts.find((f) => f.original.object === inputs[i + 1].item.object)!;
    const [m] = groupObservations([ask, f]);
    assert.equal(inactiveSelfCommitment(m, ask), expected, text);
    assert.equal(
      inactiveSelfCommitment({ ...m, facts: [ask, { ...f, ownerAuthored: undefined }] }, ask),
      false
    );
    assert.equal(
      inactiveSelfCommitment(
        { ...m, facts: [ask, { ...f, original: { ...f.original, domain: "personal" } }] },
        ask
      ),
      false
    );
  }
});

function localModel(h: ReturnType<typeof setUp>) {
  const calls: string[] = [];
  const requests: number[][] = [];
  const service: Services = {
    ...h.service,
    async infer(q, signal) {
      const input = JSON.parse(q.input);
      calls.push(q.stage);
      if (q.stage === "S1") {
        const results = input.blocks.map(({ block, content }: { block: number; content: string }) => {
          const claims = content.includes(pledge)
            ? [claim(pledge), claim(pledge, "提交差异分析", { kind: "request" })]
            : [claim("我已提交差异分析。", "提交差异分析", { kind: "result" })];
          return { block, status: "facts", reason: "", claims };
        });
        return { reported: fixtureModel, text: JSON.stringify({ results }) };
      }
      if (q.stage !== "S3") return h.service.infer(q, signal);
      const refs = input.facts.map((f: { n: number }) => f.n);
      requests.push(input.myRequests);
      assert.deepEqual(input.selfCommitments ?? [], input.myRequests);
      assert.equal(input.outputs, undefined);
      // Even a model that invents multiple prohibited outputs must leave the single
      // supported, non-addressable duty intact.
      const actions = input.myRequests.flatMap((request: number) => {
        const valid = {
          title: "提交差异分析",
          kind: "todo",
          request,
          refs,
          why: "本人明确承诺在周五前提交差异分析。",
          due: "周五前",
          priority: "high",
          cost: "low",
          risk: "",
          target: 0,
          options: [],
        };
        return [
          { ...valid, kind: "draft", target: request },
          { ...valid, kind: "patch", target: request },
          { ...valid, kind: "decision" },
          { ...valid, kind: "plan", target: request },
          { ...valid, kind: "document", artifact: { purpose: "催交", focus: "运营组", fact: request } },
          valid,
        ];
      });
      return {
        reported: fixtureModel,
        text: JSON.stringify({
          refs,
          actions,
          conclusion: actions.length ? "本人承诺提交差异分析。" : "本次无需新增行动。",
          reasons: actions.length ? [] : ["本次无需新增行动。"],
        }),
      };
    },
  };
  async function run() {
    const result = await h.run(service);
    assert.equal(result.status, "completed", result.issues.join("\n"));
  }
  return { run, calls, requests };
}

for (const channel of ["sent", "capture", "chat"] as const) {
  test(
    "B verified " + channel + " commitment passes the memory and duty pipeline once and grants no delivery",
    async (t) => {
      const h = setUp(t, []);
      const text = header + pledge;
      const chat = channel === "chat" ? await conversation(t, text) : undefined;
      const source = chat?.chat ?? (channel === "sent" ? sent : capture);
      const item = chat?.item ?? (channel === "sent" ? send(text) : await record(h.root, text));
      const selection = {
        ...owner,
        mailIds: source === sent ? [account.id] : [],
        captures: source === capture,
        ...(chat ? { chatIds: [source.account] } : {}),
      };
      h.configure(source === sent ? [sent, inbox] : [source], selection);
      h.set(source, item);
      const model = localModel(h);
      await model.run();
      assert.deepEqual(model.requests, [[1]]);
      const [doc] = h.docs.list();
      assert.equal(doc.status, "current");
      assert.equal(
        doc.evidence.length,
        1,
        "different S1 values for the same promise must not multiply duties"
      );
      const [e] = doc.evidence;
      assert.ok(isCommitmentEvidence(e));
      assert.equal(e.quote, pledge);
      assert.equal(e.value, action);
      const [p] = doc.proposals;
      assert.equal(doc.proposals.length, 1);
      assert.ok(
        p.taskId && p.request && p.kind === "todo" && !p.target && !p.targetRef && !p.artifact && !p.body
      );
      const [ref] = p.documentRefs!;
      assert.deepEqual(ref.refs, [e.id]);
      const saved = h.db.sql
        .prepare(
          "SELECT n.data FROM library_nodes n JOIN library_uses u ON " +
            "n.document=u.document AND n.anchor=u.anchor AND n.revision=u.revision AND n.digest=u.digest " +
            "JOIN library_index i ON i.document=u.document AND i.anchor=u.anchor " +
            "WHERE u.context=? AND u.document=? AND u.anchor=? AND i.ref=?"
        )
        .get(doc.id, ref.id, ref.anchor, e.id);
      assert.ok(saved, "a live saved paragraph must back the judgment");
      assert.match(JSON.parse(String(saved.data)).text, /本人承诺/);
      const [f] = observations(h.db, noon);
      assert.ok(isSelfCommitment(f) && responsible(f, selection));
      if (chat) {
        assert.equal(responsible(f, me), false);
        assert.equal(authoredByOwner({ ...h.db.auth, selection: me }, f.original), false);
        assert.equal(
          authoredByOwner(
            { ...h.db.auth, selection: { ...selection, personalChatIds: [source.account] } },
            f.original
          ),
          false
        );
      }
      if (source === capture) {
        assert.equal(responsible(f, owner), false);
        assert.equal(authoredByOwner({ ...h.db.auth, selection: owner }, f.original), false);
      }
      await model.run();
      assert.deepEqual(
        listTasks(h.journal, h.docs.list()).map((t) => t.actionId),
        [p.id]
      );
      assert.equal(h.db.sql.prepare("SELECT count(*) n FROM duties WHERE phase='current'").get()?.n, 1);
      assert.equal(h.db.sql.prepare("SELECT count(*) n FROM duty_outputs").get()?.n, 0);
      assert.equal(h.db.sql.prepare("SELECT count(*) n FROM meta WHERE id GLOB 'delivery:*'").get()?.n, 0);
      assert.equal(model.calls.includes("S4"), false);
    }
  );
}

test("B later owner completion remains in memory and cancels the live duty on the next run", async (t) => {
  const h = setUp(t, []);
  h.configure([sent, inbox, capture], me);
  h.set(sent, send(header + pledge));
  const model = localModel(h);
  await model.run();
  assert.equal(listTasks(h.journal, h.docs.list()).length, 1);
  h.set(capture, await record(h.root, header + "我已提交差异分析。", noon));
  await model.run();
  assert.deepEqual(model.requests, [[1], []]);
  const [doc] = h.docs.list();
  assert.equal(doc.evidence.length, 2);
  assert.deepEqual(doc.proposals, []);
  assert.deepEqual(listTasks(h.journal, h.docs.list()), []);
  assert.equal(h.db.sql.prepare("SELECT count(*) n FROM duties WHERE phase='current'").get()?.n, 0);
});

test("B preview and staging independently bar a target or decision without hiding the supported task", (t) => {
  const h = setUp(t, []);
  const facts = extract(h, [{ source: sent, item: send(header + pledge), claims: [claim(pledge)] }]);
  const [matter] = groupObservations(facts);
  const ctx: Context = { matter, me, at: noon, decisions: [], notes: [], rulings: [], coverage: [] };
  const support = [facts[0].view.id];
  const analysis: Analysis = {
    summary: "本人承诺提交差异分析。",
    support,
    links: [],
    unknowns: [],
    calculations: [],
  };
  const todo: Candidate = {
    kind: "todo",
    title: "提交差异分析",
    why: analysis.summary,
    request: 1,
    refs: [1],
    target: 0,
    options: [],
    due: "周五前",
    cost: "low",
    risk: "",
    priority: "high",
  };
  const intents = prioritize(ctx, analysis, {
    conclusion: analysis.summary,
    support,
    reasons: [],
    candidates: [
      { ...todo, kind: "decision" },
      { ...todo, kind: "draft", target: 1 },
      { ...todo, kind: "plan", target: 1 },
      todo,
    ],
  });
  assert.deepEqual(
    intents.map((i) => i.proposal.kind),
    ["todo"]
  );
  const p = intents[0].proposal;
  for (const invalid of [
    { ...p, targetRef: support[0] },
    { ...p, kind: "decision" as const },
    { ...p, target: "lead@example.test" },
    { ...p, artifact: { purpose: "催交" as const, focus: "运营组", proof: support[0] } },
  ]) {
    assert.throws(
      () => h.db.tx(() => stageDuties(h.db, ctx, "test", [invalid], analysis)),
      /待办与本次责任或依据不一致/
    );
  }
  assert.equal(h.db.sql.prepare("SELECT count(*) n FROM duties").get()?.n, 0);
});
