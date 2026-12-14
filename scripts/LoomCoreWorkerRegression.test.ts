import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, rename, utimes, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { coreCompletion } from "../apps/desktop/src/CoreModel.js";
import { CoreWorkerClient } from "../apps/desktop/src/CoreWorkerClient.js";
import type { HostJob, HostQuery, HostResult } from "../apps/desktop/src/CoreWire.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import type { ApiProviderProfile, MailAccountConfig } from "../packages/shared/src/Types.js";
import type { CoreProgress } from "../packages/shared/src/LoomCoreTypes.js";
import { hash, key, type ModelResponse, type Request } from "../packages/context-loom/src/core/Contracts.js";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import { Journal } from "../packages/context-loom/src/core/Journal.js";
import { controlPulse } from "../packages/context-loom/src/core/Pulse.js";
import { parseSnapshot } from "../packages/context-loom/src/core/Snapshot.js";
import { fixtureModel, replay } from "./fixtures/CoreReplay.js";
import { isolatedRoot, original, owner, page, samples, workspace } from "./fixtures/CoreSamples.js";

// No desktop app launch, credentials or external traffic. Load real access and budget code
// with only the Electron exports replaced in this test process.
async function desktopAccess() {
  const api = "data:text/javascript," + encodeURIComponent(
    "export const net={},app={},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={}," +
    "nativeTheme={},session={},safeStorage={},screen={},nativeImage={},protocol={};" +
    "import {EventEmitter} from 'node:events'; export class Notification extends EventEmitter {" +
    "static mode='unsupported'; static isSupported(){return this.mode!=='unsupported'}; show(){" +
    "const mode=Notification.mode; if(mode==='throw') throw new Error('test');" +
    "if(mode==='fail'){this.emit('failed');this.emit('failed');return;} " +
    "this.emit('show'); this.emit('click'); this.emit('failed');this.emit('close')}}" );
  const imports = registerHooks({
    resolve(name, context, next) {
      return name === "electron" ? { shortCircuit: true, url: api } : next(name, context);
    },
  });
  try {
    const { findAccess, ReadSession } = await import("../apps/desktop/src/CoreAccess.js");
    const { net } = await import(api) as { net: { fetch: typeof fetch } };
    const { DesktopLoom } = await import("../apps/desktop/src/DesktopLoom.js");
    const { Notification } = await import(api) as {Notification:{mode:string}};
    const { showDesktopNotification } = await import("../apps/desktop/src/MainRuntime.js");
    return { findAccess, ReadSession, net, DesktopLoom, Notification, showDesktopNotification };
  } finally {
    imports.deregister();
  }
}
const { findAccess, ReadSession, net, DesktopLoom, Notification, showDesktopNotification } = await desktopAccess();

test("desktop notices: unsupported, synchronous and native failures report once; no refund after display or click",()=>{
  const smoke = process.env.VELOOM_SMOKE_TEST;
  try {
    delete process.env.VELOOM_SMOKE_TEST;
    for (const mode of ["unsupported","throw","fail","success"]) {
      Notification.mode=mode;
      let failures=0,clicks=0;
      showDesktopNotification("脉络简报","2 项重要变化",()=>clicks++,()=>failures++);
      assert.equal(failures,mode==="success" ? 0 : 1);
      assert.equal(clicks,mode==="success" ? 1 : 0);
    }
  } finally {
    Notification.mode="unsupported";
    if (smoke!==undefined) process.env.VELOOM_SMOKE_TEST=smoke;
  }
});
const signal = () => new AbortController().signal;
const profile: ApiProviderProfile = {
  protocol: "openai-compatible", baseUrl: "https://mock.example.test/v1", enabled: true,
  id: "offline", name: "Synthetic", models: [fixtureModel], defaultModel: fixtureModel,
  apiKey: "mock-only", headers: { "X-Demo": "one" },
};
const request: Request = { stage: "S1", system: "system", input: "synthetic", hash: hash("S1", "system", "synthetic") };
const completion = (text: string, extra: Record<string, unknown> = {}) => Response.json({
  choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }],
  model: fixtureModel, usage: { prompt_tokens: 31, completion_tokens: 12, total_tokens: 43 }, ...extra,
});
function deferred() {
  let done!: () => void;
  const ready = new Promise<void>(resolve => { done = resolve; });
  return { ready, done };
}
type Host = (job: HostJob, signal: AbortSignal) => Promise<HostResult>;
type Pull = Extract<HostQuery, { kind: "pull" }>;
const auth = { revision: 0, selection: owner, engine: "offline", bindings: [workspace] };
const timestamp = (until: string) => new Date(Date.parse(until) - 60_000).toISOString();
const data = (query: Pull) => page(query.binding, [
  original(samples.role, "project.md", { when: timestamp(query.until) }),
], query.until);
async function makeClient(t: TestContext, bundle: URL, host: Host) {
  const root = isolatedRoot(t);
  const events: CoreProgress[] = [], faults: string[] = [];
  const connect = (service = host) =>
    new CoreWorkerClient(root, service, event => events.push(event.progress), message => faults.push(message), bundle);
  const client = connect();
  try {
    const fresh = await client.call("view");
    assert.equal(fresh.documents.length, 0);
    assert.equal(fresh.progress, undefined);
    const { revision } = await client.call("authorize", auth, 0);
    return { client, connect, revision, events, faults };
  } catch (error) {
    await client.close();
    throw error;
  }
}

test("T7 actual desktop storage worker, isolated bundles and services", { timeout: 30_000 }, async t => {
  const root = isolatedRoot(t);
  const outfile = join(root, "CoreWorker.cjs");
  await build({
    entryPoints: [fileURLToPath(new URL("../apps/desktop/src/CoreWorker.ts", import.meta.url))],
    bundle: true, platform: "node", target: "node24", format: "cjs", outfile,
  });
  const bundle = pathToFileURL(outfile);

  for (const op of ["pause", "cancel", "stop", "source pause", "withdraw", "quit"] as const) {
    await t.test("an in-flight capture across desktop " + op + " leaves only authorized unfinished work", async t => {
      const shouldResume = op==="pause" || op==="quit";
      const { rt } = await runtime(t);
      const selection = { ...owner, captures:true,
        automation:{ events:true, cadence:"manual" as const, independent:false, notifications:false } };
      const initial = await findAccess(rt,selection,0,true);
      const source = initial.auth.bindings.find(b => b.category === "capture" && b.domain === "work")!.source;
      // Open a real, already-due note without waiting for the debounce timer. Only
      // the worker owns this database once the desktop starts.
      const store = isolatedRoot(t);
      const db = new CoreDatabase(store);
      const at = Date.now()-60000;
      const id = "one-capture";
      try {
        const journal = new Journal(db,()=>at);
        const { revision } = journal.configure(initial.auth,0);
        controlPulse(journal,{ op:"note",revision,source,reason:"capture",object:key("capture",id),version:key(source,id) });
      } finally { db.close(); }

      const entered = deferred(), release = deferred(), returned = deferred();
      const reads:string[] = [], stages:string[] = [];
      let aborted = false;
      const host:Host = async ({query},signal) => {
        if (query.kind === "pull") {
          reads.push(query.binding.source);
          const previous = query.known?.find(o=>o.object===id);
          if (previous) return page(query.binding,[],query.until,{ unchanged:[previous.id] });
          return page(query.binding,[original(samples.role,id,{when:new Date(at).toISOString()})],query.until);
        }
        if (query.kind !== "infer") return;
        stages.push(query.request.stage);
        if (stages.length===1) {
          signal.addEventListener("abort",()=>{aborted=true;},{ once:true });
          entered.done();
          await release.ready;
          returned.done();
        }
        return { reported:fixtureModel,text:JSON.stringify(replay(query.request)) };
      };
      const desktop = () => {
        const loom = new DesktopLoom(rt);
        const client = new CoreWorkerClient(store,host,()=>{},message=>assert.fail(message),bundle);
        Object.assign(loom,{connection:client});
        return loom;
      };
      let loom = desktop();
      const tick = () => loom["continuity"]["tick"]();
      try {
        await loom.refresh();
        const first = tick();
        await Promise.race([entered.ready, first.then(()=>assert.fail("capture never reached S1"))]);
        if (op==="quit") await loom.close();
        else if (op==="cancel") await loom.cancel();
        else await loom.controlBackground(op==="stop" ? "stop" : "pause");
        await first;
        assert.ok(aborted);
        release.done();
        await returned.ready;
        assert.deepEqual(stages,["S1"]);
        if (op==="withdraw" || op==="source pause") {
          const cut = op==="withdraw" ? { captures:false } : { paused:[source] };
          await loom.configure({...selection,...cut},(await loom.overview()).options.revision);
          await loom.configure(selection,(await loom.overview()).options.revision);
        }
        if (op!=="quit") await loom.close();
        loom = desktop();
        const paused = await loom.overview();
        assert.equal(paused.progress?.status,"cancelled");
        assert.equal(paused.documents.length,0);
        if (op!=="quit") await tick();
        assert.deepEqual(reads,[source]);
        assert.equal(loom.background.waiting,shouldResume ? 1 : 0);
        if (op==="pause" || op==="source pause") {
          assert.ok(loom.background.pausedUntil);
          await loom.controlBackground("resume");
        }
        await tick();
        if (shouldResume) loom.captureSaved("work",id);
        await tick();
        const after = await loom.overview();
        assert.equal(loom.background.waiting,0);
        assert.deepEqual(reads,shouldResume ? [source,source] : [source]);
        assert.deepEqual(stages,shouldResume ? ["S1","S1","S2","S3"] : ["S1"]);
        assert.equal(after.documents.length,shouldResume ? 1 : 0);
        if (shouldResume) {
          assert.equal(after.progress?.status,"completed");
          assert.equal(after.progress.trigger,"capture");
          assert.equal(after.documents[0].revision,1);
        }
      } finally {
        release.done();
        await loom.close();
      }
    });
  }

  await t.test("a final focus refresh during quit gets no old state, no new notifications and cannot reopen storage", async t => {
    const { rt, selection } = await runtime(t);
    const loom = new DesktopLoom(rt);
    await assert.rejects(loom.overview(), /未启动/); // A startup fault must never look like an empty store.
    await assert.rejects(loom.deliveryList(), /未启动/);
    const preview = () => loom.checkPreview("doc", 1, "proposal");
    await assert.rejects(preview(), /未启动/);
    const { client } = await makeClient(t, bundle, async () => {});
    Object.assign(loom, { connection:client });
    const events:string[] = [];
    try {
      await loom.configure(selection, (await client.call("auth")).revision);
      assert.equal((await loom.overview()).options.enabled, true);
      Object.assign(rt, { mainWindow:{ isDestroyed:() => false, webContents:{
        send:(channel:string) => events.push(channel),
      } } });
      loom.cachedActions = [{ origin:"ai" } as typeof loom.cachedActions[number]];
      const pending = loom.overview();
      const receipts = loom.deliveryList();
      const verifying = preview();
      const stop = loom.close();
      const results = await Promise.all([verifying, stop.then(preview)]);
      for (const result of results) {
        assert.equal(result.valid, false);
        assert.match(result.message, /关闭/);
      }
      assert.deepEqual(await receipts,[]);
      assert.deepEqual(await stop.then(()=>loom.deliveryList()),[]);
      const [during, after] = await Promise.all([pending, stop.then(() => loom.overview())]);
      for (const view of [during,after]) {
        assert.equal(view.options.enabled, false);
        assert.match(view.options.unavailable ?? "", /关闭/);
        assert.deepEqual(view.options.selection.projectIds, []);
        assert.deepEqual(view.options.projects, []);
        assert.deepEqual(view.documents, []);
        assert.deepEqual(view.actions, []);
        assert.deepEqual(view.coverage, []);
      }
      loom.captureSaved();
      assert.deepEqual(loom.cachedActions, []);
      assert.deepEqual(events, []);
      await assert.rejects(loom.configure(selection, 0));
    } finally { await loom.close(); }
  });

  await t.test("externally moved sources revoke the side pane once, with a cleared tray cache",async t => {
    const { rt, selection } = await runtime(t);
    const loom = new DesktopLoom(rt);
    const { client } = await makeClient(t,bundle, async () => {});
    Object.assign(loom, { connection:client });
    const events:string[] = [];
    Object.assign(rt, { mainWindow:{ isDestroyed:() => false, webContents: {
      send(channel:string,payload:{reason:string}) {
        assert.equal(channel,"veloom:loom2:updated");
        events.push(payload.reason);
        if (payload.reason === "source-changed") assert.ok(!loom.cachedActions.some(a=>a.origin === "ai"));
      },
    } } });
    try {
      const initial = await client.call("auth");
      await loom.configure(selection,initial.revision);
      const before = await loom.overview();
      assert.equal(before.coverage.length,1);
      events.length = 0;
      const path = before.options.projects.find(p=>p.id === selection.projectIds[0])!.path;
      loom.cachedActions = [{ origin:"ai" } as typeof loom.cachedActions[number]];
      await rename(path,path + "-moved");
      const after = await loom.overview();
      assert.ok(after.options.revision > before.options.revision);
      assert.equal(after.coverage.length,0);
      await loom.overview();
      assert.deepEqual(events,["source-changed"]);
      assert.deepEqual(loom.cachedActions,[]);
    } finally { await loom.close(); }
  });
  await t.test("removing or replacing one workspace leaves independent authorized sources readable, never regrants by path", async t => {
    const { rt, selection } = await runtime(t);
    const initial = rt.db.listProjects()[0];
    const away = { ...initial, id:"second", name:"Offline", path:join(root,"other") };
    await mkdir(away.path);
    Object.assign(rt.db,{ listProjects:() => [initial,away] });
    const loom = new DesktopLoom(rt);
    const reads: string[] = [];
    const client = new CoreWorkerClient(isolatedRoot(t), async (job, signal) => {
      const q = job.query;
      if (q.kind === "pull") reads.push(q.binding.account);
      if (q.kind === "infer") net.fetch = async () => completion(JSON.stringify(replay(q.request)));
      const session = Reflect.get(loom,"current") as InstanceType<typeof ReadSession>;
      return session.handle(job,signal);
    }, () => {}, () => {}, bundle);
    Object.assign(loom,{ connection:client });
    try {
      const both = { ...selection, projectIds:[initial.id, away.id] };
      await loom.configure(both, 0);
      await rename(away.path,away.path+"-moved");
      const result = await loom.run();
      assert.equal(result.status, "partial");
      assert.match(result.issues.join(),/来源.*核对/);
      const after = await loom.overview();
      assert.deepEqual(after.options.selection.projectIds,[initial.id]);
      assert.ok(!after.options.unavailable);
      assert.equal(after.coverage.length,1);
      assert.equal(after.coverage[0].status,"complete");
      assert.match(after.documents[0].body,/张总/);
      await mkdir(away.path);
      await writeFile(join(away.path,"private.md"),"未经授权的新项目");
      const replaced = await loom.overview();
      assert.deepEqual(replaced.options.selection.projectIds,[initial.id]);
      assert.equal((await loom.run()).status,"partial");
      assert.deepEqual(reads,[initial.id,initial.id]);
      await loom.configure(replaced.options.selection, replaced.options.revision);
      const accepted = await loom.run();
      assert.equal(accepted.status,"completed");
      assert.equal(accepted.calls.length,0);
      assert.deepEqual(reads,[initial.id,initial.id,initial.id]);
    } finally { await loom.close(); }
  });
  await t.test("saving a mailbox outside the selected scope cannot revoke other signed work",async t=>{
    const {rt,selection} = await runtime(t,143);
    const loom = new DesktopLoom(rt);
    const client = new CoreWorkerClient(isolatedRoot(t),async()=>assert.fail("unexpected read"),()=>{},message=>assert.fail(message),bundle);
    Object.assign(loom,{connection:client});
    try {
      await loom.configure(selection,0);
      let invalidations=0;
      Object.assign(loom,{async settingsChanged(){ invalidations++; }});
      await loom.mailAccountChanged("never-enrolled");
      assert.equal(invalidations,0);
      await loom.mailAccountChanged(selection.mailIds[0]);
      assert.equal(invalidations,1);
    } finally {await loom.close();}
  });

  await t.test("exact lookback crosses two independent desktop workers and the host checks the real historical file",async t=>{
    const {rt,selection}=await runtime(t);
    const stamp = Date.now()-65*86400000;
    const previous = join(root,"PriorWorker.cjs");
    await build({
      entryPoints:[fileURLToPath(new URL("../apps/desktop/src/CoreWorker.ts",import.meta.url))],
      bundle:true,platform:"node",target:"node24",format:"cjs",outfile:previous,
      banner:{js:"Date.now=()=>"+stamp+";"},
    });
    const project = rt.db.listProjects()[0];
    const oldFile = join(project.path,"project.md");
    const old = samples.approved.replace("四季度","三季度")+"仅限内部。";
    const oldDate = new Date(stamp-120000);
    await writeFile(oldFile,old);
    await utimes(oldFile,oldDate,oldDate);
    const store = isolatedRoot(t);
    const targets:string[] = [];
    const calls:string[] = [];
    const enter = (url:URL)=>{
      const loom = new DesktopLoom(rt);
      const client = new CoreWorkerClient(store,async(job,signal)=>{
        const q=job.query;
        if (q.kind==="infer") {
          calls.push(q.request.input);
          net.fetch=async()=>completion(JSON.stringify(replay(q.request)));
        }
        if (q.kind==="lookback") targets.push(q.target.object);
        const session = Reflect.get(loom,"current") as InstanceType<typeof ReadSession>;
        return session.handle(job,signal);
      },()=>{},message=>assert.fail(message),url);
      Object.assign(loom,{connection:client});
      return loom;
    };
    const first = enter(pathToFileURL(previous));
    try {
      await first.configure(selection,0);
      const run=await first.run();
      assert.equal(run.status,"completed",run.issues.join());
      assert.equal((await first.overview()).documents[0].evidence[0].type,"decision");
    } finally {await first.close();}
    assert.deepEqual(targets,[]);
    calls.length=0;
    const name = join(project.path,"当期.md");
    await writeFile(name,"运营组 2026年四季度 人才盘点。陈澈，请核对上次批准的口径，本批尚未决定。");
    const today = new Date(Date.now()-30000);
    await utimes(name,today,today);
    const current = enter(bundle);
    try {
      const run=await current.run();
      assert.equal(run.status,"completed",run.issues.join());
      const view=await current.overview();
      const doc=view.documents.find(d=>d.status==="current")!;
      assert.deepEqual(targets,["project.md"]);
      assert.equal(doc.lookback?.quote,old);
      assert.ok(doc.risk && doc.lookback.risk);
      assert.equal(doc.evidence.length,1);
      assert.equal(view.coverage[0].received,1);
      assert.ok(calls.length>0 && calls.every(p=>!p.includes("15人")));
      assert.equal(view.actions.length,0);
      assert.equal((await current.run()).calls.length,0);
      assert.deepEqual(targets,["project.md"]);
    } finally {await current.close();}
  });

  await t.test("a single-matter review completes in the desktop worker without asking the host to retrieve anything",async t=>{
    let initial=true;
    const requests:string[]=[];
    const {client,events,revision}=await makeClient(t,bundle,async ({query})=>{
      if(!initial) requests.push(query.kind);
      if(query.kind==="pull") return data(query);
      if(query.kind==="infer") return {reported:fixtureModel,text:JSON.stringify(replay(query.request))};
    });
    try {
      const run=await client.call("begin","first",fixtureModel,revision);
      assert.equal(run.status,"completed",run.issues.join());
      const {documents:[d],coverage}=await client.call("view");
      await client.call("remember",{id:d.id,requestId:"this-matter",revision:d.revision,kind:"correction",
        text:"此处确认的是项目负责人。"});
      const recheck=(await client.call("view")).documents[0].recheck;
      assert.ok(recheck);
      initial=false;
      events.length=0;
      const done=await client.call("begin","local",fixtureModel,revision,{trigger:"retry",focus:[],recheck});
      assert.equal(done.status,"completed",done.issues.join());
      assert.ok(requests.includes("infer"));
      assert.ok(requests.every(q=>q==="check"||q==="infer"));
      assert.ok(events.every(p=>!["S0","S1"].includes(p.stage)));
      assert.equal(events.at(-1)?.status,"completed");
      const view=await client.call("view");
      assert.equal(view.documents[0].status,"current");
      assert.equal(view.documents[0].recheck,undefined);
      assert.deepEqual(view.progress,run);
      assert.deepEqual(view.coverage,coverage);
    } finally {await client.close();}
  });

  await t.test("one writer, current time reads, first-page hints only, snapshots and reopening without inference", async t => {
    const pulls: Pull[] = [];
    const released: string[] = [];
    const host: Host = async ({ query, token }) => {
      assert.equal(token, "scope");
      if (query.kind === "infer") return { reported: fixtureModel, text: JSON.stringify(replay(query.request)) };
      if (query.kind === "release") released.push(query.source);
      if (query.kind !== "pull") return;
      pulls.push(query);
      if (query.cursor) return page(query.binding, [], query.until, { cursor: "p2" });
      const hint = query.known?.[0];
      const first = hint ? page(query.binding, [], query.until, { unchanged: [hint.id] }) : data(query);
      return { ...first, complete: false, next: "p2" };
    };
    const { client, connect, revision, events, faults } = await makeClient(t, bundle, host);
    let snapshot!: ReturnType<typeof parseSnapshot>;
    try {
      const second = connect();
      try {
        await assert.rejects(second.call("auth"), /locked|占用|锁定|正在使用/);
        assert.equal(faults.length, 1);
      } finally { await second.close(); }
      await assert.rejects(client.call("begin", "scope", fixtureModel, revision - 1), /设置|授权/);
      assert.equal(pulls.length, 0);
      const run = await client.call("begin", "scope", fixtureModel, revision);
      assert.equal(run.status, "completed", run.issues.join());
      assert.deepEqual([...new Set(events.map(e => e.stage))], ["S0","S1","S2","S3","S4"]);
      const view = await client.call("view");
      assert.equal(view.documents.length, 1);
      assert.equal(view.coverage[0].status, "complete");
      const [doc] = view.documents;
      const originalText = await client.call("inspect", doc.id, doc.evidence[0].id);
      assert.equal(originalText.content, samples.role);
      snapshot = parseSnapshot(await client.call("backup"));
      assert.equal(snapshot.data.entries[0].history.length, 1);
      assert.ok(!JSON.stringify(snapshot).includes(run.runId));
      const again = await client.call("begin", "scope", fixtureModel, revision);
      assert.equal(again.status, "completed");
      assert.equal(again.calls.length, 0);
      assert.deepEqual(pulls.map(p => p.known?.length), [0,undefined,1,undefined]);
      assert.equal(JSON.stringify(pulls[2].known).includes(samples.role), false);
      assert.deepEqual(released, [workspace.source, workspace.source]);
      const payload = { id: doc.id, title: "我的标题", body: doc.body, revision: doc.revision, requestId: "once" };
      const [a, b] = await Promise.all([client.call("edit", payload), client.call("edit", payload)]);
      assert.deepEqual(a, b);
      await assert.rejects(client.call("edit", { ...payload, title: "多写" }), /编号/);
      assert.equal((await client.call("history", doc.id)).length, 2);
    } finally { await client.close(); }
    await assert.rejects(client.call("view"), /关闭/);
    const reopened = connect();
    try {
      assert.equal((await reopened.call("view")).documents[0].title, "我的标题");
      assert.equal((await reopened.call("backup")).data.entries[0].history.length, 2);
      const before=pulls.length;
      assert.match(await reopened.call("restore", snapshot), /已恢复备份中的记忆/);
      const merged=await reopened.call("view");
      assert.equal(merged.library?.filter(d=>d.archivedAt).length,1);
      assert.equal(merged.documents.filter(d=>d.status==="history").length,1);
      assert.equal(pulls.length,before);
      assert.equal((await reopened.call("view")).documents[0].title, "我的标题");
      assert.equal(faults.length, 1);
    } finally { await reopened.close(); }
    const cold=new CoreWorkerClient(isolatedRoot(t),async()=>assert.fail("备份恢复不得调用来源或模型"),
      ()=>{},message=>faults.push(message),bundle);
    try {
      assert.match(await cold.call("restore",snapshot),/已恢复/);
      assert.deepEqual((await cold.call("auth")).bindings,[]);
      const view=await cold.call("view");
      assert.equal(view.documents.length,1);
      assert.equal(view.documents[0].status,"history");
      assert.equal(view.library?.[0].status,"history");
      assert.equal(view.library?.[0].archivedAt,snapshot.data.takenAt);
      assert.equal(view.actions.length,0);
      assert.equal(view.documents[0].proposals.length,0);
      assert.equal((await cold.call("history",view.library![0].id))[0].body,view.library![0].body);
      assert.equal(faults.length,1);
    } finally { await cold.close(); }
  });

  for (const stop of ["cancel", "revoke", "shutdown"] as const) {
    await t.test(stop + " aborts pending work and rejects stale writes without waiting for a late host", async t => {
      const pending = deferred(), release = deferred(), returned = deferred();
      let interrupted = false;
      const host: Host = async ({ query }, signal) => {
        if (query.kind === "pull" && stop !== "shutdown") return data(query);
        if (query.kind !== "infer" && !(query.kind === "pull" && stop === "shutdown")) return;
        signal.addEventListener("abort", () => { interrupted = true; }, { once: true });
        pending.done();
        await release.ready;
        returned.done();
        return query.kind === "infer" ? { reported: fixtureModel, text: JSON.stringify(replay(query.request)) } : data(query);
      };
      const { client, connect, revision, faults } = await makeClient(t, bundle, host);
      try {
        const run = client.call("begin", "live", fixtureModel, revision);
        await pending.ready;
        await assert.rejects(client.call("begin", "another", fixtureModel, revision), /正在运行|正在更新/);
        const during = await client.call("backup");
        assert.equal(during.data.entries.length, 0);
        await assert.rejects(client.call("restore", during), /停止/);
        if (stop === "cancel") await client.call("cancel");
        if (stop === "shutdown") await client.close();
        if (stop === "revoke") {
          const update = await client.call("authorize", { ...auth, revision, bindings: [] }, revision);
          assert.equal(update.bindings.length, 0);
          await assert.rejects(client.call("authorize", { ...auth, revision }, revision), /变化/);
        }
        const result = await run;
        assert.equal(result.status, "cancelled");
        assert.equal(interrupted, true);
        release.done();
        await returned.ready;
        if (stop !== "shutdown") {
          const view = await client.call("view");
          assert.equal(view.progress?.status, "cancelled");
          assert.equal(view.documents.length, 0);
          assert.equal(view.actions.length, 0);
          assert.equal(view.coverage[0]?.processed ?? 0, 0);
        }
      } finally {
        release.done();
        await client.close();
      }
      const reopened = connect();
      try {
        const state = await reopened.call("view");
        assert.equal(state.progress?.status, "cancelled");
        assert.equal(state.documents.length, 0);
        assert.deepEqual(faults, []);
      } finally { await reopened.close(); }
    });
  }
await t.test("a timed out IMAP pull releases its socket without cancelling the independent workspace", async t => {
    const timeout = new AbortController();
    const closed = deferred();
    const peers = new Set<Socket>();
    const server = createServer(socket => {
      peers.add(socket);
      socket.on("close", () => { peers.delete(socket); closed.done(); });
      socket.on("error", () => {});
      socket.once("data", () => {
        // Inject a source timeout while a real read is pending. No sleep or clock changes.
        timeout.abort(new DOMException("blocked inbox", "TimeoutError"));
      });
      socket.write("* OK offline test\r\n");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const fixture = await runtime(t, (server.address() as AddressInfo).port);
    const source = await findAccess(fixture.rt, fixture.selection, 0, true);
    const session = new ReadSession(fixture.rt, source);
    const client = new CoreWorkerClient(isolatedRoot(t), async (job, signal) => {
      const q = job.query;
      if (q.kind === "pull" && q.binding.category === "mail") {
        return session.handle(job, AbortSignal.any([signal, timeout.signal]));
      }
      if (q.kind === "pull" && q.binding.category === "sent") return page(q.binding, [], q.until);
      if (q.kind === "infer") net.fetch = async () => completion(JSON.stringify(replay(q.request)));
      return session.handle(job, signal);
    }, () => {}, () => {}, bundle);
    try {
      const grant = await client.call("authorize", source.auth, 0);
      source.auth = grant;
      const run = await client.call("begin", session.token, fixtureModel, grant.revision);
      assert.equal(timeout.signal.aborted, true);
      await closed.ready;
      assert.equal(run.status, "partial", run.issues.join());
      assert.equal(session.controller.signal.aborted, false);
      const { documents, coverage } = await client.call("view");
      assert.equal(coverage.find(c => c.category === "mail")?.status, "failed");
      assert.equal(coverage.find(c => c.category === "workspace")?.status, "complete");
      assert.equal(documents.length, 1);
      assert.match(documents[0].body, /张总/);
      assert.equal(fixture.usage.length, run.calls.length);
      assert.ok(fixture.usage.length >= 3);
    } finally {
      session.close();
      await client.close();
      for (const peer of peers) peer.destroy();
      await new Promise<void>(done => server.close(() => done()));
    }
  });

  await t.test("the storage worker receives no parent environment secrets or preloads", async t => {
    const file = join(root, "WorkerProbe.cjs");
    await writeFile(file, [
      "const { parentPort, workerData } = require('node:worker_threads');",
      "parentPort.on('message', ({ id, operation }) => {",
      "  const result = [Object.keys(process.env).length, process.execArgv.length, Object.keys(workerData)];",
      "  parentPort.postMessage({ type: 'answer', id, result });",
      "  if (operation === 'stop') parentPort.close();",
      "});",
    ].join("\n"));
    const client = new CoreWorkerClient(isolatedRoot(t), async () => {}, () => {}, () => {}, pathToFileURL(file));
    try { assert.deepEqual(await client.call("auth"), [0, 0, ["root"]]); }
    finally { await client.close(); }
  });
});

async function runtime(t: TestContext, port = 0) {
  const root = isolatedRoot(t);
  const project = { id: "demo", name: "Demo", path: join(root, "workspace") };
  await mkdir(project.path);
  const modified = new Date(Date.now() - 60_000);
  await writeFile(join(project.path, "project.md"), samples.role);
  await utimes(join(project.path, "project.md"), modified, modified);
  const mail: MailAccountConfig = {
    id: "test", name: "样本邮箱", preset: "custom", email: "chen@example.test",
    imapHost: "127.0.0.1", imapPort: port, imapTls: false, smtpHost: "", smtpPort: 0, smtpTls: false,
    username: "chen@example.test", password: "mock-mail", enabled: true, hasPassword: true, domainScope: "work",
  };
  const prefs = {
    loomBackgroundProviderId: "api:" + profile.id, loomBackgroundModelId: fixtureModel,
    defaultProviderId: "api:other", defaultModelId: "other", defaultThoughtLevel: "high",
    budget: { dailyLimitUsd: 5, monthlyLimitUsd: null, pauseBackgroundOnLimit: true },
  };
  const settings = { apiKey: profile.apiKey, enabled: true, cost: 0 };
  const usage: Array<Record<string, unknown>> = [];
  const rt = {
    dataDir: join(root, "desktop", "veloom-data"),
    cachedPreferences: prefs,
    db: {
      listProjects: () => [project],
      getUsageStats: () => ({ totals: { costsByCurrency: { USD: settings.cost } } }),
      recordUsageEvent: (e: Record<string, unknown>) => usage.push(e),
    },
    configStore: {
      listApiProfiles: async () => [{ ...profile, apiKey: settings.apiKey }],
      listMailAccounts: async () => [mail], listMailAccountsWithSecrets: async () => [mail],
      loomSwitches: async () => ({ enabled: settings.enabled, mailEnabled: true }),
    },
  } as unknown as MainRuntime;
  const selection = { ...owner, projectIds: [project.id], mailIds: port ? [mail.id] : [] };
  return { rt, prefs, settings, selection, usage };
}

test("T7 principal, binding, model, key rotation, budget and stop are enforced at the host, before networking", async t => {
  const { rt, prefs, selection, settings, usage } = await runtime(t);
  const selected = await findAccess(rt, selection, 0, true);
  assert.equal(selected.thoughtLevel, null);
  assert.equal(selected.options.model, fixtureModel);
  assert.ok(!JSON.stringify(selected.auth).includes(profile.apiKey));
  assert.ok(!JSON.stringify(selected.options).includes(profile.apiKey));
  await assert.rejects(findAccess(rt, { ...selection, projectIds: ["unavailable"] }, 0, true), /不可用/);
  let session = new ReadSession(rt, selected);
  let sent = 0;
  net.fetch = async (_url, init) => {
    sent++;
    const payload = JSON.parse(String(init?.body));
    assert.equal(payload.model, fixtureModel);
    assert.ok(!("reasoning_effort" in payload));
    return completion("{}", { choices: [{ message: {}, finish_reason: "length" }] });
  };
  const perform = (query: HostQuery, token: string = session.token) =>
    session.handle({ type: "request", token, query, id: 1 }, signal());
  const infer: HostQuery = { kind: "infer", request: { ...request, source: selected.auth.bindings[0].source } };
  try {
    await assert.rejects(perform(infer, "other"), /授权/);
    const read: Pull = { kind: "pull", binding: selected.auth.bindings[0], until: new Date().toISOString(), cursor: "" };
    await assert.rejects(perform({ ...read, binding: workspace }), /授权/);
    await assert.rejects(perform({ ...read, until: "2100-01-01T00:00:00Z" }), /时点/);
    settings.enabled = false;
    await assert.rejects(perform(infer), /授权/);
    settings.enabled = true;
    await assert.rejects(perform({ kind: "check" }), /abort|授权/i);
    session = new ReadSession(rt, selected);
    settings.apiKey = "rotated";
    await assert.rejects(perform(infer), /授权/);
    settings.apiKey = profile.apiKey;
    await assert.rejects(perform({ kind: "check" }), /abort|授权/i);
    session = new ReadSession(rt, selected);
    prefs.loomBackgroundModelId = "changed";
    await assert.rejects(perform(infer), /授权/);
    prefs.loomBackgroundModelId = fixtureModel;
    await assert.rejects(perform({ kind: "check" }), /abort|授权/i);
    session = new ReadSession(rt, selected);
    await assert.rejects(perform({ kind: "infer", request: { ...request, input: "changed" } }), /请求/);
    await assert.rejects(perform({ kind: "dispatch", request } as unknown as HostQuery), /请求/);
    await assert.rejects(perform({ kind: "infer", request }), /来源/);
    await assert.rejects(perform({ kind: "infer", request: { ...request, source: "other" } }), /来源/);
    settings.cost = 6;
    await assert.rejects(perform(infer), /预算/);
    assert.equal(sent, 0);
    settings.cost = 0;
    const result = await perform(infer) as ModelResponse;
    assert.match(result.rejected ?? "", /截断/);
    assert.equal(sent, 1);
    assert.equal(usage.length, 1);
    assert.equal(usage[0].tokensReported, true);
    assert.equal(usage[0].totalTokens, 43);
    assert.equal(usage[0].modelId, fixtureModel);
    assert.equal(usage[0].source, "loom_manual");
    assert.ok(!JSON.stringify(usage).includes(profile.apiKey));
  } finally { session.close(); }
  await assert.rejects(perform(infer), /abort/i);
  assert.equal(sent, 1);
});
test("T7 model request is scoped to one configured endpoint, model and effort, with measured usage only", async () => {
  const attempts: string[] = [], measured: ModelResponse[] = [];
  const body = '{"results":[]}';
  const outcome = await coreCompletion(profile, fixtureModel, request, signal(), async (target, init) => {
    attempts.push(String(target));
    assert.equal(init?.method, "POST");
    assert.equal(init?.redirect, "error");
    assert.equal(init?.credentials, "omit");
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer " + profile.apiKey);
    assert.equal(new Headers(init?.headers).get("X-Demo"), "one");
    const input = JSON.parse(String(init?.body));
    assert.deepEqual(input.messages, [{ role: "system", content: request.system }, { role: "user", content: request.input }]);
    assert.equal(input.model, fixtureModel);
    assert.equal(input.reasoning_effort, "medium");
    assert.equal(input.stream, false);
    assert.ok(input.max_tokens > 0);
    assert.ok(!input.tools && !input.functions);
    return completion(body);
  }, result => measured.push(result), "medium");
  assert.deepEqual(attempts, [profile.baseUrl + "/chat/completions"]);
  assert.equal(measured.length, 1);
  assert.equal(outcome.reported, fixtureModel);
  assert.equal(outcome.text, body);
  assert.equal(outcome.inputTokens, 31);
  assert.equal(outcome.outputTokens, 12);
  assert.equal(outcome.tokens, 43);
  const invalid = await coreCompletion(profile, fixtureModel, request, signal(),
    async () => completion(body, { usage: { prompt_tokens: -3, completion_tokens: 9 } }));
  assert.equal(invalid.tokens, undefined);
  const unknown = await coreCompletion(profile, fixtureModel, request, signal(), async () => completion(body, { usage: null }));
  assert.equal(unknown.tokens, undefined);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(coreCompletion(profile, fixtureModel, request, controller.signal,
    async () => assert.fail("aborted calls must not start")), /abort/i);
});

test("T7 no implicit endpoint, insecure remote, credentials in URL, redirected response or fallback", async () => {
  let attempts = 0;
  const send = async () => { ++attempts; return completion("{}"); };
  for (const override of [
    { enabled: false }, { protocol: "unsupported" as unknown as typeof profile.protocol }, { baseUrl: "http://host.example.test/v1" },
    { baseUrl: "https://private:secret@example.test" }, { baseUrl: "" }, { baseUrl: " " },
  ]) {
    await assert.rejects(coreCompletion({ ...profile, ...override }, fixtureModel, request, signal(), send));
  }
  assert.equal(attempts, 0);
  for (const status of [302,401,403,429,500]) {
    await assert.rejects(coreCompletion(profile, fixtureModel, request, signal(), async () => {
      attempts++;
      return new Response("raw-secret", { status, headers: { Location: "https://other.example.test" } });
    }), error => error instanceof Error && error.message.includes(String(status)) && !error.message.includes("raw-secret"));
  }
  assert.equal(attempts, 5);
  await assert.rejects(coreCompletion(profile, fixtureModel, request, signal(), async () =>
    Object.defineProperty(completion("{}"), "redirected", { value: true })));
  await assert.rejects(coreCompletion(profile, fixtureModel, request, signal(), async () => new Response("raw-secret")),
    error => error instanceof Error && !error.message.includes("raw-secret"));
});

test("T7 truncated, missing, tool-bearing or mislabeled responses cannot supply text, but usage remains visible", async () => {
  for (const extra of [
    { choices: [{ finish_reason: "length", message: { content: "{}" } }] },
    { choices: [{ finish_reason: "stop", message: { content: "{}", tool_calls: [{ id: "never" }] } }] },
    { choices: [{ finish_reason: "stop", message: { content: "{}", function_call: { name: "never" } } }] },
    { choices: [{ finish_reason: "stop", message: { content: "{}" } }, { finish_reason: "tool_calls" }] },
    { choices: [{ finish_reason: "stop", message: { role: "tool", content: "{}" } }] },
    { choices: [{ finish_reason: "stop", message: { content: "{}", refusal: "not available" } }] },
    { choices: [] }, { model: "unrequested" }, { model: "" },
  ]) {
    const usage: ModelResponse[] = [];
    const result = await coreCompletion(profile, fixtureModel, request, signal(), async () => completion("{}", extra),
      r => usage.push(r));
    assert.equal(result.text, "");
    assert.ok(result.rejected);
    assert.equal(usage.length, 1);
    assert.equal(usage[0].tokens, 43);
  }
});
test("T7 only the original scope, time and cursor may continue a listing, with no hints on later pages", async t => {
  const { rt, selection } = await runtime(t);
  const selected = await findAccess(rt, selection, 0, true);
  // File timestamps can have sub-millisecond precision. Keep every fixture strictly before the listing.
  const modified = new Date(Date.now() - 60_000);
  for (let n = 0; n < 17; n++) {
    const path = join(selected.options.projects[0].path, n + ".txt");
    await writeFile(path, "item " + n);
    await utimes(path, modified, modified);
  }
  const session = new ReadSession(rt, selected);
  const pull = (query: Pull) => session.handle({ type: "request", token: session.token, id: 1, query }, signal());
  const read: Pull = { kind: "pull", binding: selected.auth.bindings[0], until: new Date().toISOString(), cursor: "" };
  try {
    await assert.rejects(pull({ ...read, cursor: "file:16" }), /起始页/);
    const first = await pull({ ...read, known: [] });
    assert.ok(first && "items" in first && first.next);
    const next = { ...read, cursor: first.next };
    await assert.rejects(pull({ ...next, binding: { ...read.binding, domain: "personal" } }), /授权/);
    await assert.rejects(pull({ ...next, cursor: "other" }), /分页/);
    await assert.rejects(pull({ ...next, until: new Date(Date.parse(next.until) - 1000).toISOString() }), /分页/);
    await assert.rejects(pull({ ...next, known: [] }), /分页/);
    const last = await pull(next);
    assert.ok(last && "items" in last && last.complete);
    assert.equal(first.items.length + last.items.length, 18);
  } finally { session.close(); }
});

test("T7 interrupted or oversized model streams release the reader, reveal no response text and report no invented usage", async () => {
  const controller = new AbortController();
  const waiting = deferred();
  let cancelled = false;
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(reader) { stream = reader; },
    pull() { waiting.done(); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const call = coreCompletion(profile, fixtureModel, request, controller.signal, async () => new Response(body),
    () => assert.fail("no response, no usage"));
  const rejected = assert.rejects(call, /abort/i);
  await waiting.ready;
  controller.abort();
  await new Promise<void>(resolve => setImmediate(resolve));
  if (!cancelled) stream.close();
  await rejected;
  assert.equal(cancelled, true);
  assert.equal(body.locked, false);
  const huge = new ReadableStream<Uint8Array>({
    start(reader) { reader.enqueue(new Uint8Array(4 * 1024 * 1024 + 1)); reader.close(); },
  });
  await assert.rejects(coreCompletion(profile, fixtureModel, request, signal(), async () => new Response(huge)), /大小限制/);
  assert.equal(huge.locked, false);
});
