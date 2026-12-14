/**
 * Opt-in Electron acceptance. Supply one of meaning, roster, budget or comparison after the
 * bundle, plus --user-data-dir=/tmp/veloom-live-XXXXXX from a fresh mktemp -d.
 * No real connector, project, conversation or action executor is registered.
 */
import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { app } from "electron";
import { coreCompletion } from "../../apps/desktop/src/CoreModel.js";
import { electronFetch } from "../../apps/desktop/src/MainRuntime.js";
import { briefProjection } from "../../packages/context-loom/src/core/Brief.js";
import { hash, type Original, type Services } from "../../packages/context-loom/src/core/Contracts.js";
import { CoreDatabase } from "../../packages/context-loom/src/core/Database.js";
import { Documents } from "../../packages/context-loom/src/core/Documents.js";
import { Journal } from "../../packages/context-loom/src/core/Journal.js";
import { Pipeline } from "../../packages/context-loom/src/core/Pipeline.js";
import { listTasks } from "../../packages/context-loom/src/core/Tasks.js";
import type { CoreStage, MatterRecheck } from "../../packages/shared/src/LoomCoreTypes.js";
import { noon, owner, page } from "../fixtures/CoreSamples.js";
import { memoryInputs, type MemoryCase } from "../fixtures/MemoryCases.js";
import { liveComparison } from "./LiveComparison.js";
import { selectedProfile } from "./LiveProfile.js";

async function invocation() {
  const flag = "--user-data-dir=";
  const dirs = process.argv.filter((a) => a.startsWith(flag));
  const args = process.argv.slice(1).filter((a) => !a.startsWith(flag));
  const scenario = args[1];
  if (
    dirs.length !== 1 ||
    args.length !== 2 ||
    (scenario !== "comparison" && scenario !== "meaning" && scenario !== "roster" && scenario !== "budget")
  )
    throw Error();
  const root = await realpath(app.getPath("userData"));
  const stat = await lstat(root);
  if (
    dirname(root) !== (await realpath("/tmp")) ||
    root !== (await realpath(dirs[0].slice(flag.length))) ||
    !/^veloom-live-[a-zA-Z0-9]+$/.test(basename(root)) ||
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077
  )
    throw Error();
  return { scenario, root } as const;
}

function snapshot(docs: Documents, journal: Journal) {
  const contexts = docs.list();
  const { library, matters } = docs.catalog(contexts);
  return {
    contexts,
    library,
    matters,
    tasks: listTasks(journal, contexts),
    proposals: contexts.flatMap((d) => d.proposals),
  };
}
type View = ReturnType<typeof snapshot>;
type Check = (condition: unknown, failure: string) => void;
type Log = (entry: Record<string, unknown>) => void;

function report(view: View) {
  return {
    library: view.library.map((d) => ({
      title: d.title,
      revision: d.revision,
      body: d.body,
      sources: d.paragraphs.map((p) => ({ human: p.human, citations: p.refs.length })),
    })),
    judgments: view.contexts.map((d) => ({
      title: d.title,
      revision: d.revision,
      status: d.status,
      conclusion: d.conclusion,
      unknowns: d.unknowns,
      reasons: d.reasons,
      risk: d.risk,
    })),
    tasks: view.tasks.map((t) => t.title),
    previews: view.proposals.map((p) => ({
      kind: p.kind,
      state: p.state,
      title: p.title,
      due: p.due,
      focus: p.artifact?.focus,
      purpose: p.artifact?.purpose,
      options: p.options,
      why: p.why,
      body: p.body,
      risk: p.risk,
    })),
  };
}

// Never serialize an exception. The classification is enough to distinguish a transport
// issue, an incomplete reply and a rejected business claim without exposing a service URL.
function failureKind(message?: string) {
  if (!message) return;
  if (/模型连接|模型请求失败|重定向|超时|timeout|timed out/i.test(message)) return "服务连接";
  if (/响应模型/.test(message)) return "模型不符";
  if (/截断/.test(message)) return "响应截断";
  if (/工具调用|模型输出不完整/.test(message)) return "响应不完整";
  if (/JSON|字段|结构|完整对象/.test(message)) return "格式校验";
  const business = message.match(
    /不能推测工作已经完成|归纳遗漏了主体|归纳遗漏了期限|不能把未提交写成已提交|段落改变了计量口径|照搬原句|变更前后必须对应同一指标|原值与现值必须是同单位的指标|存在所引材料没有的数字或时间|未定或未生效的依据不能覆盖事实|有多份材料，必须核对跨原件的关系|复算单位与口径不匹配|变更左端与原文指明的原值不符|原文只有分工或要求|不能把同时满足的条件改成任选|段落(?:增加了原文没有的数字|漏掉关键数值|把不确定信息写成了事实|缺少否定约束|遗漏了适用条件|与依据的主体或含义不符|缺失或重复)|不能直接照搬原句|生效时间缺失|请求不能写成已办结|只允许.{0,12}候选/
  );
  if (business) return business[0];
  const draft = message.match(
    /草稿混入其他收件对象|草稿不能添加披露规则|草稿用途与对应部门|草稿须针对所引部门|缺少可审阅正文|方案须保留材料中的数量和单位|预览不能声称已经执行|方案只需目标|方案请依次写目标/
  );
  if (draft) return draft[0];
  if (/归纳|段落/.test(message)) return "文档归纳";
  if (/依据|证据|引文|事实|原文/.test(message)) return "事实校验";
  return "处理失败";
}

function checkProof(view: View, inputs: Original[], check: Check) {
  const cited = new Set<string>();
  for (const doc of view.library) {
    for (const part of doc.paragraphs) {
      check(part.human || part.refs.length, "归纳段落缺少依据");
      for (const ref of part.refs) {
        const e = doc.evidence.find((v) => v.id === ref);
        const o = inputs.find(
          (s) => s.locator === e?.locator && s.version === e.version && s.when === e.when
        );
        if (o && e && e.quote && o.text.slice(e.start, e.end) === e.quote) cited.add(o.locator);
        else check(false, "段落引用未指向同一原件的原文");
      }
    }
  }
  check(
    inputs.every((o) => cited.has(o.locator)),
    "有原件未进入文档依据"
  );
}

const tidy = (s: string) => s.normalize("NFKC").replace(/[\s\p{P}\p{S}]/gu, "");
function checkMeaning(view: View, inputs: Original[], check: Check, before?: View) {
  const [doc] = view.library;
  check(view.library.length === 1 && doc.status === "current", "同一政策应沉淀为一份当前文档");
  check(!view.tasks.length && !view.proposals.length, "制度通知不应生成本人任务");
  if (!doc) return;
  const body = tidy(doc.body);
  const lines = inputs
    .flatMap((o) => o.text.split(/[。！？]/).slice(1))
    .map(tidy)
    .filter((s) => s.length >= 12);
  check(lines.length && !lines.some((line) => body.includes(line)), "正文照抄了原件中的业务句子");
  check(
    /差旅报销/.test(doc.title) && !/\.md|凭证说明|住宿标准|标准调整/.test(doc.title),
    "未按差旅报销主题命名"
  );
  check(
    /境内/.test(body) && /直营/.test(body) && /员工/.test(body) && /住宿/.test(body),
    "缺少适用地域或人员"
  );
  check(/发票原件|原始发票/.test(body) && /电子凭证/.test(body), "缺少常规或例外凭证");
  check(
    doc.paragraphs.some(
      (p) =>
        /税务/.test(p.text) &&
        /停机|停运|故障/.test(p.text) &&
        /财务主管/.test(p.text) &&
        /书面/.test(p.text) &&
        /批准|同意|审批|许可/.test(p.text) &&
        /电子凭证/.test(p.text) &&
        /才|仅|需|须|前提|条件/.test(p.text) &&
        !/或|其一|二选一/.test(p.text)
    ),
    "例外未保留停机与书面批准两个前提"
  );
  check(/450元/.test(body) && /每晚|每夜|晚间|一晚|每人每晚|元晚/.test(body), "住宿原标准或单位丢失");
  if (!before) {
    check(!body.includes("520"), "首轮提前出现尚未读取的调整");
    return;
  }
  const prior = before.library[0];
  check(prior && doc.id === prior.id && doc.revision > prior.revision, "调整没有续写原主题");
  const old = prior?.paragraphs.find((p) => /450元/.test(p.text));
  const revised = doc.paragraphs.find((p) => p.id === old?.id);
  check(
    old &&
      revised &&
      /450元/.test(revised.text) &&
      /520元/.test(revised.text) &&
      /调整前|此前|原为|原来|原先|由|从/.test(revised.text) &&
      old.refs.every((r) => revised.refs.includes(r)) &&
      revised.refs.length > old.refs.length &&
      !doc.paragraphs.some((p) => p.id !== revised.id && /450元/.test(p.text)),
    "旧标准未在原段落被新标准替换或缺少前后依据"
  );
  check(
    doc.paragraphs.some(
      (p) =>
        /520元/.test(p.text) &&
        /12月0?8日|12[-/]0?8/.test(p.text) &&
        /起|生效|改|调整|变|提高|上调|执行/.test(p.text)
    ),
    "新标准与生效日未明确关联"
  );
}

function checkBudget(view: View, journal: Journal, check: Check) {
  const { proposals, contexts, tasks } = view;
  const plans = proposals.filter((p) => p.kind === "plan");
  const drafts = proposals.filter((p) => p.kind === "document");
  const [plan] = plans;
  const brief = briefProjection(journal, contexts, noon).brief.items;
  check(plan && plan.title !== "本人要完成的工作", "方案标题沿用了提示词占位文字");
  check(tasks.length === 1 && plan && tasks[0].actionId === plan.id, "未聚合为单条待办");
  check(brief.length === 1 && brief[0].proposal === plan?.id, "简报未聚合为一项");
  check(
    proposals.length === 4 &&
      plans.length === 1 &&
      drafts.length === 3 &&
      new Set(proposals.map((p) => p.id)).size === 4,
    "应生成一份方案与三份独立草稿"
  );
  check(
    plan?.taskId &&
      proposals.every(
        (p) =>
          p.taskId === plan.taskId &&
          p.state === "preview" &&
          p.body &&
          !p.target &&
          !p.targetRef &&
          /年度预算/.test(p.body)
      ),
    "成果缺失、脱离待办或绑定了执行对象"
  );
  const text = view.library.map((d) => d.body).join("\n");
  check(
    /12\s*个?部门|部门.{0,8}12\s*个/.test(text) &&
      /9\s*份.{0,16}(?:通过|可用|核验)|(?:通过|可用|核验).{0,16}9\s*份/.test(text),
    "缺少纳入范围或可用数据量"
  );
  check(
    view.library.some((d) =>
      d.paragraphs.some((p) => p.text.includes("市场部") && p.text.includes("销售部") && p.refs.length >= 2)
    ) &&
      text.includes("陈澈") &&
      !/(?:剩余|还有|其余|尚有)3个?部门/.test(text),
    "未合并相同进度、漏掉负责人或推测剩余部门数"
  );
  check(
    plan && /差异/.test(plan.body) && /^目标　.+\n路径　.+\n需决定　.+\n风险　.+$/u.test(plan.body),
    "方案缺少目标、路径、需决定事项、风险或差异分析"
  );
  const audiences = ["市场部", "销售部", "财务部"];
  for (const focus of audiences) {
    const purpose = focus === "财务部" ? "澄清" : "催交";
    const draft = drafts.find((p) => p.artifact?.focus === focus && p.artifact.purpose === purpose);
    const proof = contexts.flatMap((d) => d.evidence).find((e) => e.id === draft?.artifact?.proof);
    check(
      draft &&
        proof &&
        proof.subject === focus &&
        draft.refs.includes(proof.id) &&
        draft.documentRefs?.some((r) => r.refs.includes(proof.id)) &&
        draft.body.startsWith(focus) &&
        !audiences.some((a) => a !== focus && draft.body.includes(a)) &&
        (purpose === "催交" ? /提交|报送|上报|补交|填报|提供/.test(draft.body) : /口径/.test(draft.body)),
      focus + "的" + purpose + "草稿或专属依据不符"
    );
  }
}

async function exercise(
  scenario: MemoryCase,
  db: CoreDatabase,
  provider: string,
  model: string,
  infer: Services["infer"],
  log: Log
) {
  const inputs = memoryInputs(scenario);
  const journal = new Journal(db, () => Date.parse(noon));
  const docs = new Documents(journal);
  journal.configure(
    { revision: 0, selection: owner, engine: hash(provider, model), bindings: inputs.bindings },
    0
  );
  const failures: string[] = [];
  const check: Check = (condition, label) => {
    if (!condition) failures.push(label);
  };
  const initial = [...inputs.files, ...(inputs.incoming ? [inputs.incoming] : [])];
  const describe = (sources: Original[]) => sources.map(({ title, text, when }) => ({ title, text, when }));
  log({ scenario, provider, model, originals: describe(initial) });
  let calls = 0,
    failedCalls = 0;
  const run = async (round: string, recheck?: MatterRecheck) => {
    const start = performance.now();
    const grant = journal.start(model, db.auth.revision, noon, {
      provider,
      ...(recheck ? { trigger: "retry", recheck } : {}),
    });
    let active: CoreStage = recheck ? "S2" : "S0";
    let since = start;
    let reads = 0;
    const services: Services = {
      async *read(b, { until, signal, known }) {
        signal.throwIfAborted();
        reads++;
        if (recheck) throw Error("重新推演不允许读取来源");
        const list =
          b.category === "workspace"
            ? inputs.files
            : b.category === "mail" && inputs.incoming
              ? [inputs.incoming]
              : [];
        const unchanged: string[] = [];
        const fresh = list.filter((o) => {
          const old = known.find((v) => o.object === v.object && o.version === v.version);
          if (old) unchanged.push(old.id);
          return !old;
        });
        yield page(b, fresh, until, { unchanged });
      },
      async check(signal) {
        signal.throwIfAborted();
      },
      async infer(request, signal) {
        if (round === "repeat" || (recheck && request.stage === "S1")) throw Error("本轮不应调用该模型阶段");
        const data = JSON.parse(request.input);
        if ((request.stage === "S2" || request.stage === "S3") && !data.units && data.facts) {
          const pages = docs.library();
          const saved = pages.flatMap((page) => page.paragraphs.map((p) => p.text));
          const readings = data.readings ?? [];
          check(
            readings.length && readings.every((p: { text: string }) => saved.includes(p.text)),
            "推演缺少已保存的正文或使用了与当前正文不符的内容"
          );
          log({ round, stage: request.stage, savedReadings: readings.length });
        }
        const result = await infer(request, signal);
        if (
          request.stage === "S1" ||
          request.stage === "S3" ||
          (request.stage === "S2" && JSON.parse(request.input).units) ||
          (request.stage === "S4" && scenario === "budget")
        ) {
          // Only the literal fields of this synthetic case. No provider response envelope,
          // URL, configuration, headers, tool use or private data are part of this report.
          try {
            const record = JSON.parse(
              result.text.trim().replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/gi, "")
            );
            if (request.stage === "S1") {
              const extraction = record.results
                .flatMap((r: { claims: Record<string, string>[] }) => r.claims)
                .map(
                  ({
                    kind,
                    group,
                    topic,
                    period,
                    subject,
                    attribute,
                    value,
                    effective,
                    quote,
                  }: Record<string, string>) => ({
                    kind,
                    group,
                    topic,
                    period,
                    subject,
                    attribute,
                    value,
                    effective,
                    quote,
                  })
                );
              log({ round, extraction });
            } else if (request.stage === "S4") {
              if (typeof record.body === "string" && record.body.length <= 640)
                log({ round, form: JSON.parse(request.input).kind, message: record.body });
            } else if (request.stage === "S3") {
              const choices = record.actions.map(
                ({ kind, request, refs, target, artifact }: Record<string, unknown>) => ({
                  kind,
                  request,
                  refs,
                  target,
                  artifact,
                })
              );
              log({
                round,
                offered: data.outputs ?? [],
                choices,
                messageFacts: record.messageFacts,
                ...(scenario === "budget"
                  ? {
                      judgment: record.conclusion,
                      reason: record.reasons,
                      plan: record.actions.map(({ title, why }: Record<string, string>) => ({ title, why })),
                    }
                  : {}),
              });
            } else {
              const authored = record.paragraphs.map(
                ({ unit, units, text }: { unit?: number; units?: number[]; text: string }) => ({
                  unit,
                  units,
                  text,
                })
              );
              log({ round, authored });
            }
          } catch {
            /* malformed responses are counted by the host */
          }
        }
        return result;
      },
      progress(p) {
        if (active === p.stage) return;
        const now = performance.now();
        log({ round, stage: active, elapsedMs: Math.round(now - since) });
        active = p.stage;
        since = now;
      },
    };
    const result = await new Pipeline(journal, grant, services, new AbortController().signal).execute();
    log({ round, stage: active, elapsedMs: Math.round(performance.now() - since) });
    const errors = result.calls.filter((c) => c.error);
    calls += result.calls.length;
    failedCalls += errors.length;
    check(result.status === "completed" && !result.issues.length, round + " 整理未完整结束");
    check(
      result.calls.every(
        (c) => c.provider === provider && c.model === model && (c.error || c.reported === model)
      ),
      round + " 调用模型不符"
    );
    if (round === "first")
      check(
        result.calls.some((c) => c.stage === "S1" && !c.error),
        "首轮无有效提取"
      );
    if (recheck)
      check(
        !reads && result.calls.length && result.calls.every((c) => c.stage !== "S1"),
        "编辑后未按原证据重新推演"
      );
    if (round === "repeat") check(!result.calls.length, "静止重放仍触发模型调用");
    const view = snapshot(docs, journal);
    log({
      round,
      status: result.status,
      elapsedMs: Math.round(performance.now() - start),
      issues: result.issues.length,
      calls: result.calls.length,
      failedCalls: errors.length,
      attempts: result.calls.map((c) => ({
        stage: c.stage,
        elapsedMs: c.elapsedMs,
        failed: !!c.error,
        failure: failureKind(c.error),
        attempt: c.attempt,
      })),
      ...(round === "repeat" ? {} : report(view)),
    });
    checkProof(view, [...inputs.files, ...(inputs.incoming ? [inputs.incoming] : [])], check);
    return view;
  };
  const first = await run("first");
  if (scenario === "meaning" && inputs.supplement) {
    checkMeaning(first, initial, check);
    if (first.library.length) {
      inputs.files.push(inputs.supplement);
      log({ originals: describe([inputs.supplement]) });
      const changed = await run("change");
      checkMeaning(changed, inputs.files, check, first);
    }
  } else if (scenario === "budget") {
    checkBudget(first, journal, check);
  } else if (scenario === "roster" && inputs.incoming) {
    const [choice] = first.proposals;
    const [doc] = first.library;
    check(
      first.library.length === 1 &&
        first.tasks.length === 1 &&
        first.proposals.length === 1 &&
        choice.kind === "decision" &&
        choice.risk &&
        choice.options.some((o) => /12/.test(o.text) && /候补/.test(o.text)) &&
        choice.options.some((o) => /15/.test(o.text) && /候补/.test(o.text)) &&
        choice.options.every((o) => o.impact),
      "候补口径未形成有依据、有影响说明的唯一决策"
    );
    check(
      doc &&
        /周三/.test(doc.body) &&
        /周南/.test(doc.body) &&
        /附件/.test(doc.body) &&
        !/周南已上传|已由周南上传/.test(doc.body),
      "未分清本人回复和附件分工"
    );
    if (doc && choice?.kind === "decision") {
      const wording = "本批候补单列。";
      log({ edit: wording });
      docs.change("edit", {
        id: doc.id,
        revision: doc.revision,
        title: doc.title,
        requestId: randomUUID(),
        body: doc.body + "\n\n" + wording,
      });
      const pending = snapshot(docs, journal);
      const ticket = pending.contexts.find((d) => d.recheck)?.recheck;
      check(!pending.tasks.length && ticket, "本人编辑没有撤下过时建议或没有重新推演入口");
      if (ticket) {
        const next = await run("recheck", ticket);
        const note = next.library
          .find((v) => v.id === doc.id)
          ?.paragraphs.find((p) => p.human && p.text === wording);
        const [draft] = next.proposals;
        const origin = next.contexts.flatMap((c) => c.evidence).find((e) => e.id === draft?.targetRef);
        check(
          next.tasks.length === 1 &&
            next.proposals.length === 1 &&
            draft.kind === "draft" &&
            draft.taskId &&
            draft.taskId === choice.taskId &&
            draft.state === "preview" &&
            draft.risk &&
            note &&
            draft.documentRefs?.some(
              (r) => r.id === doc.id && r.anchor === note.id && r.digest === note.digest
            ),
          "回复成稿未接续本人决定或缺少披露提醒"
        );
        check(
          origin?.locator === inputs.incoming.locator &&
            origin.version === inputs.incoming.version &&
            draft?.target.includes(inputs.incoming.actor),
          "回复没有指向原来信"
        );
        check(
          draft &&
            /12\s*[人名位]/.test(draft.body) &&
            /候补.{0,3}3\s*[人名位]|3\s*[人名位].{0,3}候补/.test(draft.body) &&
            /单列|另列|另行|不计|分开|单独|不含|不纳入/.test(draft.body) &&
            !/15|周南|实名|已发送|已上报|承诺|保证|将于/.test(draft.body),
          "回复人数、范围或承诺不符合本人决定"
        );
        const repeat = await run("repeat");
        check(hash(repeat) === hash(next), "静止重放产生了额外版本、待办或正文变更");
      }
    }
  } else check(false, "缺少所选场景的原始材料");
  log({
    scenario,
    accepted: failures.length === 0,
    calls,
    failedCalls,
    failedChecks: failures.length,
    failures,
  });
  return failures.length === 0;
}

app.setName("veloom");
let phase = "校验场景和隔离目录";
void app
  .whenReady()
  .then(async () => {
    const { scenario, root } = await invocation();
    phase = "核对已指定模型";
    const { profile, model, thoughtLevel } = await selectedProfile();
    if (profile.id !== "opencode" || !/^[\w.:-]+(?:\/[\w.:-]+)?$/.test(model) || !profile.apiKey)
      throw Error();
    // Never print raw exceptions, provider replies, prompts, API profiles or source paths.
    const log: Log = (entry) =>
      console.log(
        JSON.stringify(entry, (_k, v) =>
          typeof v === "string"
            ? v
                .replaceAll(profile.apiKey, "[已隐藏]")
                .replace(/(?:https?:\/\/|file:|\/(?:Users|tmp|private|home)\/|[A-Za-z]:\\)\S+/gi, "[已隐藏]")
            : v
        )
      );
    phase = "建立隔离数据库";
    const db = new CoreDatabase(await mkdtemp(join(root, "memory-")));
    try {
      phase = "运行合成场景";
      if (scenario === "comparison")
        return await liveComparison(
          db,
          "api:" + profile.id,
          model,
          (request, signal) =>
            coreCompletion(profile, model, request, signal, electronFetch, undefined, thoughtLevel),
          log
        );
      return await exercise(
        scenario,
        db,
        "api:" + profile.id,
        model,
        (request, signal) =>
          coreCompletion(profile, model, request, signal, electronFetch, undefined, thoughtLevel),
        log
      );
    } finally {
      db.close();
    }
  })
  .then((ok) => app.exit(ok ? 0 : 1))
  .catch(() => {
    console.log(JSON.stringify({ accepted: false, failedChecks: 1, failedAt: phase }));
    app.exit(1);
  });
