import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { ownerOriginal } from "../packages/context-loom/src/lite/LoomConversation.js";
import { LoomLiteDb } from "../packages/context-loom/src/lite/LoomLiteDb.js";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import { join } from "node:path";
import { mkdtempSync, realpathSync, mkdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";

// npm run build && npm run test:surface -- [existing output directory]
// All desktop launches use a synthetic profile, no accounts and no model providers.
assert.equal(process.platform, "darwin", "此桌面验收需要 macOS");
const out = mkdtempSync(join(realpathSync(process.argv[2] ?? "/tmp"), "SurfaceDesktop."));
console.log("证据目录 " + out);
const root = realpathSync(mkdtempSync("/tmp/VeloomSurface."));
const home = join(root, "Home");
const profile = join(root, "Profile");
const data = join(profile, "veloom-data");
const projectPath = join(root, "Surface");
const runner = join(process.cwd(), "scripts/fixtures/SurfaceDesktopSession.mjs");
try {
  for (const folder of [home, profile, data, projectPath, "AppData", "Session", "Logs", "Crash"])
    mkdirSync(folder.startsWith("/") ? folder : join(root, folder), { mode: 0o700 });
  const db = new VeloomDatabase(join(data, "veloom.sqlite"));
  const project = db.upsertProject("交互面板", projectPath);
  const session = db.createSession(project.id, "api:fixture", "复利试算");
  const [spec, , checklist] = Array.from(
    readFileSync("plugins/intelligent-ui/skills/veloom-intelligent-ui/SKILL.md", "utf8").matchAll(
      /```veloom-ui\r?\n([\s\S]+?)\r?\n```/g
    ),
    (m) => m[1]
  );
  assert.ok(spec && checklist);
  const todo = JSON.stringify({
    root: "todo",
    state: { ok: false },
    elements: { todo: { type: "LoomiTodo", props: { bind: "/ok", title: "跟进试算结果" } } },
  });
  const html = `<div style="height: 760px">本机示例</div>
 <form action="https://surface.invalid/form"><input name="amount" value="250"></form><script>
 document.addEventListener("securitypolicyviolation",e=>parent.postMessage({type:"blocked",kind:e.effectiveDirective},"*"));
 const form=document.querySelector("form");
 form.addEventListener("submit",e=>{e.preventDefault();parent.postMessage({type:"localForm",value:new FormData(form).get("amount")},"*")});
 form.requestSubmit();
 window.addEventListener("message",e=>{if(e.data?.type==="tryExternalForm")form.submit()});
 window.addEventListener("message",e=>{if(e.data?.type==="testScroll"){
   window.scrollTo(0,document.documentElement.scrollHeight);
   parent.postMessage({type:"scrollResult",top:window.scrollY,bottom:form.getBoundingClientRect().bottom,viewport:innerHeight},"*");
 }});
 fetch("https://surface.invalid/test").catch(()=>{});
 const img=new Image();img.src="https://surface.invalid/offline.png";
 window.probeId = Math.random().toString();
 window.addEventListener("message",(e)=>{ if(e.data?.type==="theme")parent.postMessage({type:"testTheme",id:window.probeId,scheme:document.documentElement.style.colorScheme,bg:getComputedStyle(document.documentElement).getPropertyValue("--vl-bg")},"*") });
 window.veloomApp.ask("继续测算")
 </script>`;
  db.addMessage({
    sessionId: session.id,
    role: "user",
    providerId: "api:fixture",
    content: "如果每年复利，我的本金能增长多少？",
  });
  db.addMessage({
    sessionId: session.id,
    role: "assistant",
    providerId: "api:fixture",
    content: [
      "调整本金、收益率和持有年限，查看逐年变化。",
      "```veloom-ui",
      spec,
      "```",
      "",
      "```veloom-ui",
      todo,
      "```",
      "",
      "```veloom-app",
      html,
      "```",
    ].join("\n"),
  });
  db.close();
  mkdirSync(join(data, "loom-core"));
  const lite = new LoomLiteDb(join(data, "loom-core", "loom-lite.sqlite"));

  const history = lite.db.prepare(
    "INSERT INTO agent_turns(turn_id,domain,role,content_md,created_at) VALUES(?,'personal','assistant_reply',?,?)"
  );
  const past = new Date();
  past.setDate(past.getDate() - 2);
  const archiveDate = past.toLocaleDateString("sv-SE");
  for (let index = 0; index < 23; index++)
    history.run("past-" + index, "归档记录 " + index, past.setHours(10, index, 0, 0));

  const legacy = JSON.stringify({
    title: "方案对比",
    definition: { type: "bar", xField: "name", yFields: [{ field: "amount" }] },
    rows: [
      { name: "月付", amount: 360 },
      { name: "年付", amount: 288 },
    ],
  });
  lite.db
    .prepare(
      "INSERT INTO agent_turns(turn_id,domain,role,content_md,created_at) VALUES('sample','personal','assistant_reply',?,?)"
    )
    .run(
      [
        "本地试算清单",
        "```veloom-ui",
        checklist,
        "```",
        "",
        "```veloom-chart",
        legacy,
        "```",
        "",
        "```veloom-app",
        "<b>离线示例</b><script>window.veloomApp.ask('核对样品需要几步？')</script>",
        "```",
      ].join("\n"),
      Date.now()
    );
  const originalId = ownerOriginal(lite, "personal", "试算", "请对比月付与年付", Date.now(), "fixtureOwner");
  lite.db
    .prepare("UPDATE agent_turns SET citations_json=? WHERE turn_id='sample'")
    .run(JSON.stringify([{ originalId }]));
  lite.close();
  const store = new ConfigStore(join(data, "config"), join(process.cwd(), "plugins"));
  await store.setAppPreferences({ onboardingCompleted: true, theme: "light", locale: "zh-CN" });
  await store.setLoomEnabled(true);

  const electron = createRequire(import.meta.url)("electron");
  for (const step of ["exercise", "reopen"]) {
    const result = spawnSync(
      electron,
      [
        "--user-data-dir=" + profile,
        "--use-mock-keychain",
        "--disable-background-networking",
        "--host-resolver-rules=MAP * ~NOTFOUND",
        "--no-proxy-server",
        runner,
      ],
      {
        cwd: root,
        env: {
          HOME: home,
          CFFIXED_USER_HOME: home,
          TMPDIR: root,
          PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
          LANG: "zh_CN.UTF-8",
          XDG_CONFIG_HOME: join(home, ".config"),
          XDG_CACHE_HOME: join(home, ".cache"),
          VELOOM_SMOKE_TEST: "1",
          VELOOM_INTERACTIVE_SMOKE: "1",
          STEP: step,
          VELOOM_ARCHIVE_DATE: archiveDate,
          VELOOM_SURFACE_OUTPUT: out,
        },
        timeout: 60000,
        encoding: "utf8",
      }
    );
    console.log(result.stdout);
    if (result.error) throw result.error;
    if (result.status !== 0) console.error(result.stderr.slice(-1900));
    assert.equal(result.status, 0);
    assert.ok(result.stdout.includes("SURFACE_OK"));
  }
  const loom = new DatabaseSync(join(data, "loom-core", "loom-lite.sqlite"), { readOnly: true });
  const receipt = loom
    .prepare("SELECT domain,origin,progress_state,title FROM work_items WHERE title=?")
    .all("跟进试算结果");
  console.log({ receipt });
  assert.equal(receipt.length, 1);
  assert.equal(receipt[0].domain, "personal");
  assert.equal(receipt[0].origin, "manual");
  loom.close();
} finally {
  await moveToSystemTrash(root);
}
