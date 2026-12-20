import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { build } from "esbuild";
import { desktopOptions, exerciseDesktop } from "./fixtures/ReactDesktop.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";

test(
  "D24 the isolated Electron renderer verifies the real chart and rejects an empty drawing",
  desktopOptions,
  async (t) => {
    const root = isolatedRoot(t);
    const out = join(root, "Report.cjs");
    await build({
      stdin: {
        resolveDir: process.cwd(),
        loader: "ts",
        contents: `
    import { app } from "electron";
    import { report } from "./apps/desktop/src/CorePlanOutput";
    import { renderPlanReport } from "./apps/desktop/src/CorePlanHost";
    app.dock?.hide();
    app.whenReady().then(async()=>{
      const rows=[{label:"华东",quantity:120},{label:"华南",quantity:98}].map((v,i)=>({
        ...v,source:"记录"+i+".md",metric:"营收",unit:"万元",ref:String(i),
      }));
      const bytes=report("区域经营 · 指标分析","2026年四季度",rows);
      const result=await renderPlanReport(bytes,rows);
      const wrong=await renderPlanReport(Buffer.from("<!doctype html><body></body>"),rows);
      console.log("CHECK "+JSON.stringify({result,wrong}));
      app.quit();
    }).catch(e=>{ console.error(e); app.exit(1); });
  `,
      },
      platform: "node",
      bundle: true,
      format: "cjs",
      outfile: out,
      external: ["electron", "@napi-rs/canvas"],
      logLevel: "silent",
    });
    const result = await promisify(execFile)(
      createRequire(import.meta.url)("electron") as string,
      [
        "--use-mock-keychain",
        "--user-data-dir=" + root,
        "--disable-background-networking",
        "--host-resolver-rules=MAP * ~NOTFOUND",
        out,
      ],
      {
        cwd: root,
        timeout: 35000,
        env: { ...process.env, HOME: root, CFFIXED_USER_HOME: root, TMPDIR: root },
      }
    );
    assert.match(result.stdout, /CHECK {"result":true,"wrong":false}/);
  }
);

test(
  "D24 a plan uses the existing capsule and a separate review dialog for approval, location and acceptance",
  desktopOptions,
  async (t) => {
    const result = await exerciseDesktop<{ ops: string[]; accepted: boolean }>(
      t,
      `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { CorePlanReview } from "./packages/ui/src/components/CorePlanReview";
    import "./packages/ui/src/styles/Theme.css";
    import "./packages/ui/src/components/LoomCore.css";
    const ops=[];
    const p={kind:"plan",id:"plan",title:"区域经营分析",body:"路径　按地区比较营收",state:"preview",refs:["one"]};
    const doc={id:"matter",revision:2,status:"current",domain:"work",
      evidence:[{id:"one",source:"workspace:one",type:"result",value:"120万元"}]};
    const sample=op=>({basis:"token",status:op==="review"?"ready":op==="accept"?"accepted":"review",
      directory:"/项目/经营", caution:"项目内部",acceptedAt:"2026-12-01T00:00:00.000Z",
      steps:[{id:"file",file:"指标分析.html",status:op==="review"?"ready":"verified",label:"汇总指标并绘图"}],
      values:[{label:"华东",metric:"营收",amount:"120万元",source:"记录.md"}]});
    window.veloom={loom2:{core:{planWork:async input=>{
      if(input.op!=="review"&&input.basis!=="token")throw Error("missing approval context");
      ops.push(input.op);
      return sample(input.op);
    }}}};
    const tick=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>setTimeout(r,100))));
    const root=createRoot(document.getElementById("app"));
    root.render(<div className="lc"><CorePlanReview doc={doc} p={p} disabled={false}/></div>);
    window.exercise=async()=>{
      await tick();
      const hit=async label=>{
        const b=[...document.querySelectorAll("button")].find(n=>n.innerText===label);
        if(!b||b.disabled)throw Error("missing "+label+" "+document.body.innerText);
        const r=b.getBoundingClientRect();
        if(!b.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)))throw Error("obscured "+label);
        b.click();await tick();
      };
      await hit("制作报告");
      if(!document.querySelector('[role="dialog"]')||!document.body.innerText.includes("可能含敏感信息"))throw Error("missing review");
      await hit("核对并批准");
      await hit("在文件夹中查看");
      await hit("确认验收");
      return {ops,accepted:document.body.innerText.includes("已验收")};
    };
  `
    );
    assert.deepEqual(result, { ops: ["review", "produce", "reveal", "accept"], accepted: true });
  }
);
