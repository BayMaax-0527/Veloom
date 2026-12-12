import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { exportSanitizedBackupBuffer, restoreSanitizedBackupBuffer } from "../apps/desktop/src/BackupArchive.js";
import { hash } from "../packages/context-loom/src/core/Contracts.js";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import { sourceImpact, type ClearImpact } from "../packages/context-loom/src/core/Forget.js";
import { Journal } from "../packages/context-loom/src/core/Journal.js";
import { checkLibraryPayload, packLibrary, stageLibraryRestore } from "../packages/context-loom/src/core/LibraryBackup.js";
import { makeSnapshot, parseSnapshot, restoreSnapshot, type SnapshotPort } from "../packages/context-loom/src/core/Snapshot.js";
import { names, setUp, task } from "./fixtures/CoreHarness.js";
import { isolatedRoot, mailbox, noon, original, owner, samples, sent, workspace } from "./fixtures/CoreSamples.js";

const secret = "本轮手写批注仅限组内阅读";
const title = "仅在原范围可见的文档标题";
const account = [mailbox.source,sent.source];
const none = { documents:0, versions:0 };
const both = { documents:1, versions:2 };
const all = [workspace,mailbox,sent];
const impact = (db:CoreDatabase,dest?:string,seal?:string) => sourceImpact(db,account,db.auth.revision,dest,seal);
function apply(journal:Journal,before:ClearImpact) {
  const auth = journal.db.auth;
  journal.configure({ ...auth,bindings:[workspace] },auth.revision,before);
}
function readCopy(path:string) {
  const copy = new DatabaseSync(path,{readOnly:true});
  try {
    const rows = copy.prepare("SELECT * FROM records").all();
    return { records:JSON.stringify(rows), library:rows.filter(r=>r.kind==="memoryDocument").map(r=>JSON.parse(String(r.data))) };
  } finally { copy.close(); }
}
async function mixed(t:TestContext) {
  const h = setUp(t);
  h.seed();
  const result = await h.run();
  assert.equal(result.status,"completed",result.issues.join());
  const [doc] = h.docs.library();
  assert.equal(doc.revision,1);
  assert.deepEqual(new Set(doc.evidence.map(e=>e.source)),new Set([mailbox.source,workspace.source]));
  h.docs.change("edit",{ ...task(doc.id,doc.revision),title,body:doc.body+"\n\n"+secret });
  return h;
}

test("clear counts one mixed page apart from its context, keeps paused edits and rejects a later edit",async t=>{
  const h = await mixed(t);
  h.configure(all,{...owner,paused:account});
  const before = impact(h.db);
  assert.deepEqual([before.matters,before.versions,before.notes,before.withheld],[1,1,0,0]);
  assert.deepEqual(before.library,{...both,withheld:none});
  assert.ok(!JSON.stringify(before).includes(title) && !JSON.stringify(before).includes(secret));
  assert.equal(makeSnapshot(h.db).data.withheld,undefined);
  const [doc] = h.docs.library();
  h.docs.change("edit",{ ...task(doc.id,doc.revision),title,body:doc.body+"\n\n新增批注" });
  const dest = join(h.root,"clear.sqlite");
  assert.throws(()=>impact(h.db,dest,before.seal),/确认期间/);
  assert.equal(existsSync(dest),false);
  assert.throws(()=>apply(h.journal,before),/确认期间/);
  const next = impact(h.db,dest);
  assert.deepEqual(next.library,{documents:1,versions:3,withheld:none});
  const copy = readCopy(dest);
  assert.equal(copy.library.length,1);
  assert.equal(copy.library[0].versions.length,3);
  assert.ok(copy.records.includes(secret) && copy.records.includes("新增批注"));
  apply(h.journal,next);
  assert.deepEqual(h.docs.library(),[]);
  assert.equal(makeSnapshot(h.db).data.withheld,undefined);
});

test("withdrawn mixed pages count once and cannot be copied even after reselection",async t=>{
  const h = await mixed(t);
  h.configure([workspace]);
  h.configure(all);
  const path = join(h.root,"withdrawn.sqlite");
  const before = impact(h.db,path);
  assert.deepEqual(before.library,{...both,withheld:both});
  assert.equal(before.withheld,1);
  const snapshot = makeSnapshot(h.db);
  assert.deepEqual(snapshot.data.withheld?.library,both);
  assert.equal(snapshot.data.withheld?.restricted,1);
  const copy = readCopy(path);
  assert.deepEqual(copy.library,[]);
  for (const text of [JSON.stringify(snapshot),copy.records,JSON.stringify(before)]) {
    assert.ok(!text.includes(title) && !text.includes(secret));
  }
  apply(h.journal,before);
  assert.equal(makeSnapshot(h.db).data.withheld,undefined);
});

test("clearing a mail contributor excludes other articles and recoveries from the same workspace",async t=>{
  const h=await mixed(t);
  h.set(workspace,...names(),original(samples.role,"分工.md"));
  const result=await h.run();
  assert.equal(result.status,"completed",result.issues.join());
  const pages=h.docs.library();
  assert.equal(pages.length,2);
  const other=pages.find(d=>d.topic==="北辰试点")!;
  const staged=packLibrary(h.db,new Set([other.id]));
  h.db.tx(()=>stageLibraryRestore(h.db,staged));
  const path=join(h.root,"scoped.sqlite");
  const before=impact(h.db,path);
  assert.deepEqual(before.library,{...both,withheld:none});
  const copy=readCopy(path);
  assert.equal(copy.library.length,1);
  assert.ok(!copy.records.includes(other.title) && copy.records.includes(secret));
  apply(h.journal,before);
  assert.deepEqual(h.docs.library().map(d=>d.id),[other.id]);
  assert.equal(h.db.sql.prepare("SELECT id FROM library_recovery").get()?.id,other.id);
});

test("a library-only sealed backup reports omissions on export and restore without disclosing the page",async t=>{
  const h = await mixed(t);
  const backup = makeSnapshot(h.db);
  backup.data.entries=[];
  backup.digest=hash(backup.data);
  const root=isolatedRoot(t);
  const local=new CoreDatabase(root);
  t.after(()=>local.close());
  restoreSnapshot(local,backup);
  const journal=new Journal(local,()=>Date.parse(noon));
  journal.configure({...h.db.auth,revision:local.auth.revision},local.auth.revision);
  const before=impact(local);
  assert.deepEqual([before.matters,before.originals,before.versions,before.withheld,before.notes],[0,0,0,0,0]);
  assert.deepEqual(before.library,{...both,withheld:both});
  const saved = makeSnapshot(local);
  assert.deepEqual(saved.data.withheld,{sealed:0,restricted:0,library:both});
  assert.equal(saved.data.library,undefined);
  assert.ok(!JSON.stringify(saved).includes(title) && !JSON.stringify(saved).includes(secret));
  const core:SnapshotPort={async snapshot(){return saved;},async restore(){return "";}};
  const archive = await exportSanitizedBackupBuffer({dataDir:root,core});
  const restored = await restoreSanitizedBackupBuffer({dataDir:isolatedRoot(t),zipBuffer:archive.buffer,core});
  assert.ok(restored.ok);
  for (const notice of [archive.notice,restored.notice]) {
    assert.match(notice!,/1 份记忆文档.*2 个版本.*无法从本次备份恢复.*保留原备份/);
    assert.ok(!notice!.includes(title) && !notice!.includes(secret));
  }
  const legacy = { ...saved.data,withheld:{sealed:1,restricted:0} };
  assert.deepEqual(parseSnapshot({data:legacy,digest:hash(legacy)}).data,legacy);
  const malformed = { ...saved.data,withheld:{sealed:0,restricted:0,library:{documents:2,versions:1}} };
  assert.throws(()=>parseSnapshot({data:malformed,digest:hash(malformed)}));
  apply(journal,before);
  assert.equal(makeSnapshot(local).data.withheld,undefined);
});

test("a readable revision outranks a staged duplicate, partial unlock invalidates the pending clear without a head edit",async t=>{
  const h = await mixed(t);
  const [doc] = h.docs.library();
  // Retire a run of title changes via the production retention limit. Revision
  // 2 remains in recovery, while the local head can already be edited and read.
  const packed = packLibrary(h.db);
  checkLibraryPayload(packed);
  for (let i=0;i<80;i++) {
    h.docs.change("edit",{ ...task(doc.id,doc.revision+i),title:"标题 "+i,body:doc.body });
  }
  const local = h.docs.history(doc.id);
  assert.equal(local.length,81);
  assert.equal(local.at(-1)?.revision,82);
  assert.ok(!local.some(v=>v.revision===2));
  h.db.tx(()=>stageLibraryRestore(h.db,packed));
  const before = impact(h.db);
  assert.deepEqual(before.library,{documents:1,versions:82,withheld:{documents:1,versions:1}});
  assert.deepEqual(makeSnapshot(h.db).data.withheld?.library,{documents:1,versions:1});
  const v = packed[0].versions[1];
  h.db.tx(()=>h.db.run("INSERT INTO library_versions VALUES(?,?,?)",doc.id,v.revision,JSON.stringify(v)));
  assert.equal(h.docs.library()[0].revision,82);
  assert.throws(()=>apply(h.journal,before),/确认期间/);
  const next = impact(h.db);
  assert.deepEqual(next.library,{documents:1,versions:82,withheld:none});
  assert.equal(makeSnapshot(h.db).data.withheld,undefined);
  assert.notEqual(before.seal,next.seal);
  h.configure([workspace]);
  h.configure(all);
  assert.deepEqual(impact(h.db).library,{documents:1,versions:82,withheld:{documents:1,versions:82}});
});

test("the native confirmation names the document versions that cannot go to Trash without revealing their contents",async t=>{
  const h=await mixed(t);
  h.configure([workspace]);
  h.configure(all);
  const current=impact(h.db);
  const api="data:text/javascript,"+encodeURIComponent(
    "export const net={},app={},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={}," +
    "nativeTheme={},Notification={},session={},safeStorage={},screen={},nativeImage={},protocol={};");
  const hook=registerHooks({resolve(name,context,next){
    return name==="electron" ? {shortCircuit:true,url:api} : next(name,context);
  }});
  const {removeSource}=await import("../apps/desktop/src/CoreScope.js").finally(()=>hook.deregister());
  const {dialog}=await import(api);
  let shown = 0;
  dialog.showMessageBox=async (_win:unknown,options:{detail:string;defaultId:number})=>{
    shown++;
    assert.equal(options.defaultId,0);
    assert.match(options.detail,/1 份记忆文档，共 2 个版本/);
    assert.match(options.detail,/1 份记忆文档的 2 个版本.*无法复制.*无法从废纸篓找回/);
    assert.ok(!options.detail.includes(title) && !options.detail.includes(secret));
    return {response:0};
  };
  type Args=Parameters<typeof removeSource>;
  const rt={mainWindow:{isVisible:()=>true,isDestroyed:()=>false}} as unknown as Args[0];
  const client={call:async (op:string)=>{assert.equal(op,"impact");return current;}} as unknown as Args[1];
  const access={enabled:true,auth:h.db.auth,options:{sources:[mailbox,sent].map(b=>({...b,selectionId:"mail"}))}} as unknown as Args[2];
  const answer=await removeSource(rt,client,access,mailbox.source,h.db.auth.revision,async()=>assert.fail("取消不应继续"));
  assert.equal(shown,1);
  assert.equal(answer.cleared,false);
  assert.deepEqual(impact(h.db),current);
});
