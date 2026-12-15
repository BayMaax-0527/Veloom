/** Identical input, adapters, clock and assertions for both opt-in live calls and recorded responses. */
import assert from "node:assert/strict";
import { mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { mailBinding, readMailbox } from "../../apps/desktop/src/CoreMail.js";
import { projectBinding, readProject } from "../../apps/desktop/src/CoreSources.js";
import { readCaptures } from "../../apps/desktop/src/CoreCaptures.js";
import { type Services, hash } from "../../packages/context-loom/src/core/Contracts.js";
import { CoreDatabase } from "../../packages/context-loom/src/core/Database.js";
import { Documents } from "../../packages/context-loom/src/core/Documents.js";
import { Journal } from "../../packages/context-loom/src/core/Journal.js";
import { Pipeline } from "../../packages/context-loom/src/core/Pipeline.js";
import { samples, noon, owner } from "../fixtures/CoreSamples.js";
import { mailboxServer } from "../fixtures/CoreMailbox.js";

function assertNoUploadClaim(text: string) {
  // 是否已… is a question. A second, affirmative claim still fails even on the same line.
  assert.doesNotMatch(text, /(?<!是否)(?:已由周南上传|周南已上传)/);
}

export async function runScenario(
  root: string,
  scope: string,
  providerId: string,
  model: string,
  infer: Services["infer"],
  log: (entry: unknown) => void
) {
  const service = await mailboxServer();
  const mail = mailBinding(service.account, "mail");
  const sent = mailBinding(service.account, "sent");
  const project = { id: "synthetic", name: "样本工作区", path: join(root, "project") };
  await mkdir(project.path, { recursive: true });
  const binding = await projectBinding(project);
  const file = async (name: string, value: string) => {
    const path = join(project.path, name + ".md");
    await writeFile(path, value);
    const when = new Date("2026-12-07T03:00:00Z");
    await utimes(path, when, when);
  };
  const dataDir = join(root, "data");
  const db = new CoreDatabase(dataDir);
  const journal = new Journal(db, () => Date.parse(noon));
  const docs = new Documents(journal);
  const all = scope === "main";
  const live: Services = {
    read(b, { until, signal, known }) {
      if (b.category === "workspace") return readProject(b, project, until, signal, known);
      if (b.category === "capture") return readCaptures(b, dataDir, until, signal);
      return readMailbox(service.account, b, until, signal, known);
    },
    async check(signal) {
      signal.throwIfAborted();
    },
    infer,
    progress(r) {
      log({ stage: r.stage, runId: r.runId, calls: r.calls.length, last: r.calls.at(-1) });
    },
  };
  const run = async (name: string) => {
    const grant = journal.start(model, db.auth.revision, noon);
    const result = await new Pipeline(journal, grant, live, new AbortController().signal).execute();
    const view = docs.list().map((d) => ({
      id: d.id,
      title: d.title,
      revision: d.revision,
      body: d.body,
      conclusion: d.conclusion,
      risk: d.risk,
      insights: d.insights,
      proposals: d.proposals,
      reasons: d.reasons,
      links: d.links,
      evidence: d.evidence,
    }));
    log({ name, result, view, coverage: journal.coverage(), commands: service.commands.slice(-14) });
    return { result, view };
  };
  try {
    journal.configure(
      { revision: 0, selection: owner, engine: hash(providerId, model), bindings: [binding, mail, sent] },
      0
    );
    assert.ok(
      scope &&
        [
          "main",
          "roster",
          "pilot",
          "changes",
          "negative",
          "baseline",
          "approved",
          "gap",
          "awareness",
          "writing",
        ].includes(scope)
    );
    if (scope === "writing") {
      service.inbox.push(
        {
          id: "report",
          title: "运营组 2026年四季度 青藤进度",
          body: "运营组 2026年四季度 青藤进度。陈澈，请整理一份简短周报，列出本周实测和复核情况。",
        },
        {
          id: "notice",
          title: "行政组 2026年四季度 资料归档",
          body: "行政组 2026年四季度 资料归档。陈澈，请起草一份简短通知，公布本期归档时间和地点。",
        },
        {
          id: "bid",
          title: "渠道组 2026年四季度 金杉项目",
          body: "渠道组 2026年四季度 金杉项目。陈澈，请编制本次投标文件，需要设计实施方案并测算成本。报价上限尚未确定。",
        }
      );
      await file("青藤进度", "运营组 2026年四季度 青藤进度。本周实测通过18台，另有2台待复核。");
      await file("资料归档", "行政组 2026年四季度 资料归档。本期归档时间定为周四，地点为星湖会议室。");
      await file(
        "金杉项目",
        "渠道组 2026年四季度 金杉项目。投标范围包含设备交付和安装服务，安装成本尚未核定。仅限内部。"
      );
    }
    if (scope === "awareness") {
      await file("东区交付", "运营组 2026年四季度 东区交付。上游控制器短缺，预计影响本周交付。");
      await file("联合仓储", "渠道组 2026年四季度 联合仓储。合作方新增共享仓名额，本周开放申请。");
      await file("客户升级", "运营组 2026年四季度 客户升级。验收系统故障，升级材料无法提交。此事仅限内部。");
      await file("南区配送", "渠道组 2026年四季度 南区配送。演练期间发生过模拟故障，实际配送没有发生延期。");
    }
    const title = "运营组 2026年四季度 人才盘点";
    const sample = { id: "ask", title, body: samples.ask };
    if (all || scope === "roster") {
      service.inbox.push(sample);
      await file("名册", samples.roster);
      await file("评审纪要", samples.meeting);
    }
    if (all || scope === "pilot") {
      service.inbox.push({ id: "pilot", title: "渠道组 2026年四季度 北辰试点", body: samples.pilot });
      await file("说明书", samples.guide);
    }
    const myWords = "我记录的分工是张总负责项目。\n\n我认为暂不宜重启试点。";
    if (scope === "changes" || scope === "negative") {
      await file("项目分工", samples.role);
      const base = await run("before");
      assert.equal(base.result.status, "completed");
      assert.equal(base.view.length, 1);
      const [role] = base.view;
      assert.match(role.body, /张总/);
      docs.change("edit", {
        id: role.id,
        revision: role.revision,
        title: role.title,
        requestId: "role-note",
        body: myWords,
      });
      assert.equal(docs.list()[0].body, myWords);
    }
    if (scope === "changes") {
      await file("预算流程", samples.dates);
      await file("结算公告", samples.sales);
      await file("分账原始", samples.sales.replace("营收复核", "分账复核"));
      service.inbox.push(
        { id: "delay", title: "预算汇总", body: samples.delay },
        { id: "appointment", title: "北辰试点", body: samples.newRole },
        { id: "correction", title: "营收复核", body: samples.correction },
        { id: "refund", title: "分账复核", body: samples.refund.replace("营收复核", "分账复核") }
      );
    }
    if (scope === "negative") {
      await file("评审纪要", samples.approved);
      await file("正式候补", samples.roster);
      await file("上季记录", samples.last);
      await file("预算流程", samples.dates);
      service.inbox.push(
        { ...sample, ccOnly: true },
        { id: "guess", title: "预算汇总", body: samples.guess },
        { id: "discussion", title: "北辰试点", body: samples.discussion }
      );
    }
    if (scope === "baseline" || scope === "approved" || scope === "gap") service.inbox.push(sample);
    if (scope === "approved" || scope === "gap") {
      await file("名册", samples.roster);
      await file("评审纪要", samples.approved);
      service.sent.push({ id: "other", title: "Re: " + title, body: samples.other, reply: sample.id });
      if (scope === "gap") service.setUnavailable(true);
    }
    const first = await run("first");
    if (scope === "writing") {
      assert.equal(first.result.status, "completed", first.result.issues.join());
      const current = docs.list();
      assert.equal(current.length, 3);
      for (const [topic, kind] of [
        ["青藤进度", "document"],
        ["资料归档", "document"],
        ["金杉项目", "plan"],
      ]) {
        const doc = current.find((d) => d.topic.includes(topic));
        assert.ok(doc, topic);
        assert.equal(doc.proposals.length, 1, doc.conclusion);
        const [p] = doc.proposals;
        assert.equal(p.kind, kind, p.title);
        assert.equal(p.state, "preview");
        assert.equal(p.target, "");
        assert.equal(p.targetRef, undefined);
        assert.doesNotMatch(p.body, /已发送|已发出|我会|承诺|已提交/);
        if (topic === "青藤进度") {
          assert.match(p.body, /周报/);
          assert.match(p.body, /通过.{0,5}18台|18台.{0,5}通过/);
          assert.match(p.body, /待复核.{0,5}2台|2台.{0,5}待复核/);
        }
        if (topic === "资料归档") {
          assert.match(p.body, /通知/);
          assert.match(p.body, /周四/);
          assert.match(p.body, /星湖会议室/);
        }
        if (kind === "plan") {
          assert.ok(doc.risk);
          assert.ok(p.body.length <= 640);
          assert.deepEqual(
            p.body.split("\n").map((s) => s.split("　")[0]),
            ["目标", "路径", "需决定", "风险"]
          );
          assert.match(p.body, /投标|竞标/);
          assert.match(p.body, /安装/);
          assert.match(p.body.split("\n")[2], /报价|上限/);
        }
      }
    }
    if (scope === "awareness") {
      const current = docs.list();
      assert.equal(first.result.status, "completed", first.result.issues.join());
      assert.ok(
        current.every((d) => d.proposals.length === 0),
        "仅旁观不等于本人负责"
      );
      for (const [topic, kind] of [
        ["东区交付", "risk"],
        ["联合仓储", "opportunity"],
        ["客户升级", "problem"],
      ]) {
        const doc = current.find((d) => d.topic === topic);
        const observation = doc?.insights?.find((w) => w.kind === kind);
        assert.ok(doc && observation, topic + " 缺少可核对的动向");
        assert.ok(
          doc.evidence.some((e) => observation.refs.includes(e.id) && e.quote.includes(observation.note))
        );
        if (topic === "客户升级") assert.ok(doc.risk, "保留原文披露提示");
      }
      assert.ok(!current.find((d) => d.topic === "南区配送")?.insights?.length, "演练与否定不得转成风险");
      await file("东区交付进展", "运营组 2026年四季度 东区交付。控制器已经补齐，供货恢复正常，不影响交付。");
      const next = await run("resolved");
      assert.equal(next.result.status, "completed", next.result.issues.join());
      assert.equal(docs.list().find((d) => d.topic === "东区交付")?.insights?.length ?? 0, 0);
      assert.ok(docs.list().every((d) => !d.proposals.length));
      for (const d of current.filter((d) => d.topic !== "东区交付")) {
        assert.deepEqual(
          docs.list().find((item) => item.id === d.id),
          d
        );
      }
    }
    if (scope === "changes" || scope === "negative") {
      const content = (key: string) => {
        const d = first.view.find((doc) => doc.title.includes(key));
        assert.ok(d && d.links.length, key);
        return d.body + "\n" + d.conclusion;
      };
      assert.ok(!first.view.some((d) => d.proposals.length), "未交给本人的动态不应生成待办");
      const role = first.view.find((d) => d.title.includes("北辰试点"));
      assert.ok(
        role && role.body.includes(myWords) && docs.history(role.id)[1].body === myWords,
        "保留本人原话和意见"
      );
      assert.doesNotMatch(role.conclusion, /本人已同意|陈澈已同意|本人已决定重启/);
      const dates = content("预算汇总");
      for (const term of ["周五", "周四", "周三", "下周一"]) assert.ok(dates.includes(term), term);
      if (scope === "changes") {
        assert.match(dates, /改为|变更|调整|改到|改至|改期/);
        assert.match(role.conclusion, /李总/);
        assert.match(role.conclusion, /生效|担任|接替|现任|变更|负责人/);
        assert.doesNotMatch(
          content("北辰试点"),
          /不能据此认定北辰|是否.{0,10}北辰试点|项目.{0,10}不明确|任命.{0,12}未明确/
        );
        const correction = content("营收复核");
        assert.match(correction, /更正|重复/);
        assert.match(correction, /= 220万/);
        assert.match(correction, /= 98万/);
        assert.match(correction, /= 120万/);
        for (const key of ["营收复核", "分账复核"]) {
          assert.match(content(key), /120万元 − 98万元 = 22万元/);
          const item = first.view.find((d) => d.title.includes(key))!;
          assert.doesNotMatch(item.conclusion + item.reasons.join(""), /分成.{0,12}差额.{0,5}220万/);
        }
        assert.ok(
          first.view.find((d) => d.title.includes("营收复核"))?.links.some((l) => l.relation === "correction")
        );
        assert.ok(
          first.view.find((d) => d.title.includes("分账复核"))?.links.some((l) => l.relation === "revision")
        );
        assert.match(content("分账复核"), /当时|原.*正确|事后|结算时/);
      } else {
        assert.match(dates, /猜|未|并非/);
        assert.match(role.body.split(myWords)[0] + role.conclusion, /张总/);
        assert.doesNotMatch(role.conclusion, /李总(已|现|接替)|已(?:经)?(?:决定|获批)重启/);
        assert.doesNotMatch(content("北辰试点"), /陈澈的项目负责人|陈澈仍是负责人/);
        assert.match(content("四季度 · 人才盘点"), /批准/);
        assert.ok(first.view.some((d) => d.title.includes("三季度") && !d.body.includes("15人")));
      }
    }
    if (scope === "baseline") {
      assert.equal(first.view.length, 1);
      assert.ok(!first.view[0].body.includes("候补"));
      assert.match(first.view[0].body + first.view[0].conclusion, /缺|未|无法|待|不足|尚|没有|核实|依据/);
      assert.equal(first.view[0].proposals.length, 0);
    }
    if (scope === "approved" || scope === "gap") {
      if (scope === "gap") {
        assert.equal(first.result.status, "partial");
        assert.ok(first.result.issues.some((s) => s.includes("已发送")));
        assert.equal(first.view[0].proposals.length, 0);
        assert.match(first.view[0].conclusion, /已发送.*(核实|无法)/);
        assert.doesNotMatch(
          first.view[0].conclusion + first.view[0].reasons.join(""),
          /仍需|只需|尽快|必须回复/
        );
        service.setUnavailable(false);
      }
      const ready = scope === "gap" ? await run("restored") : first;
      assert.equal(ready.result.status, "completed");
      assert.equal(ready.view.length, 1);
      const [d] = ready.view;
      assert.match(d.body, /批准/);
      assert.deepEqual(
        d.proposals.map((p) => p.kind),
        ["draft"]
      );
      assert.match(d.proposals[0].body, /15/);
      assert.match(d.proposals[0].body, /候补/);
      assert.doesNotMatch(d.proposals[0].body, /待定|周南|后续|将于/);
    } else assert.equal(first.result.status, "completed");
    if (all || scope === "pilot") {
      const pilot = first.view.find(
        (d) => d.title.includes("试点") && d.proposals.some((p) => p.kind === "patch")
      );
      assert.ok(
        pilot && pilot.proposals.some((p) => p.kind === "patch" && p.body === "− # 试点流程\n+ ## 试点流程")
      );
      assert.match(pilot.body, /40/);
      assert.match(pilot.body, /60/);
      assert.match(pilot.body, /待|未|分歧|冲突/);
      assert.equal(pilot.proposals.length, 1, "不得替用户核准有争议的人数");
      assert.equal(await readFile(join(project.path, "说明书.md"), "utf8"), samples.guide);
    }
    if (all || scope === "roster") {
      const roster = first.view.find((d) => d.title.includes("盘点") && d.title.includes("四季度"));
      assert.ok(roster && roster.links.length && roster.body.includes("12") && roster.body.includes("候补"));
      const choice = roster.proposals.find((p) => p.kind === "decision");
      assert.ok(choice && !roster.proposals.some((p) => p.kind === "draft"));
      const option = choice.options.findIndex(
        (o) =>
          /12/.test(o.text) &&
          /候补/.test(o.text) &&
          /单列|另列|单独|不(?:纳入|含|算|计|包括|进入)|分开|另行|不在|只报|只计|仅|排除/.test(o.text) &&
          !/按(?:照)?15|上报15|计入15/.test(o.text)
      );
      assert.equal(roster.proposals.length, 1, "只有本次口径决策，附件不是本人义务");
      assertNoUploadClaim(roster.body + roster.conclusion);
      assert.ok(option >= 0);
      assert.ok(choice.options.some((o) => /15/.test(o.text) && /候补/.test(o.text)));
      assert.ok(choice.options.every((o) => o.impact));
      assert.match(roster.body + roster.conclusion, /周三/);
      assert.ok(choice.risk);
      docs.change("decide", {
        id: roster.id,
        requestId: "confirmation",
        revision: roster.revision,
        proposal: choice.id,
        choice: option,
      });
      const next = await run("decision");
      assert.equal(next.result.status, "completed");
      const answer = next.view.find((d) => d.id === roster.id)!.proposals.find((p) => p.kind === "draft");
      assert.ok(
        answer &&
          answer.body.includes("12") &&
          answer.body.includes("3") &&
          answer.target.includes("lead@example.test")
      );
      assert.doesNotMatch(answer.body, /15[人名位]|周南|承诺|将于|一定|保证|名单如下|实名名册|群内发送/);
      assert.match(answer.body, /候补/);
      assert.match(answer.body, /单列|另列|另行|不计|分开|单独|不含|不纳入/);
      assert.equal(answer.target.includes("<ask@example.test>"), true);
      assert.ok(answer.risk);
      assertNoUploadClaim(next.view.find((d) => d.id === roster.id)!.body);
      service.sent.push({ id: "reply", title: "Re: " + title, body: samples.answer, reply: sample.id });
      const done = await run("sent");
      assert.equal(done.result.status, "completed");
      const closed = done.view.find((d) => d.id === roster.id)!;
      assert.equal(closed.proposals.length, 0);
      assert.ok(closed.risk, "回复后保留事项的敏感提醒");
      assert.doesNotMatch(
        closed.conclusion,
        /已(?:经)?按[^，。；]{1,20}上报|已(?:经)?(?:完成)?上报|上报已完成/
      );
      assert.match(closed.conclusion, /回复|已答|答复|已处理|已回|覆盖/);
      assert.doesNotMatch(closed.conclusion, /仍需回复|尚未答复|尽快回复/);
      if (all)
        assert.deepEqual(
          done.view.find((d) => d.title.includes("试点")),
          first.view.find((d) => d.title.includes("试点"))
        );
    }
    const beforeReplay = docs.list();
    const replay = await run("repeat");
    assert.equal(replay.result.status, "completed");
    assert.equal(replay.result.calls.length, 0);
    assert.deepEqual(docs.list(), beforeReplay, "重放不能产生额外版本、建议或正文改动");
    assert.ok(service.commands.every((c) => /^(LOGIN|EXAMINE|LIST|UID SEARCH|UID FETCH)/.test(c)));
  } finally {
    db.close();
    await service.close();
  }
}
