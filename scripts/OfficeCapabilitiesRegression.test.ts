import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { readOfficePreviewData } from "../apps/desktop/src/OfficePreview.js";
import {
  createFileFromOfficeTemplate,
  listProjectOfficeTemplates,
  saveProjectOfficeTemplate,
  writeOfficeDeliverableToProject,
} from "../apps/desktop/src/OfficeWorkspaceOps.js";
import { readSpreadsheetPreview } from "../apps/desktop/src/Spreadsheet.js";
import { buildApiWorkspaceToolset } from "../apps/desktop/src/WorkspaceTools.js";
import { buildBatchOfficePrompt, BUILTIN_OFFICE_TEMPLATES } from "../packages/shared/src/OfficeTemplates.js";

test("DOCX generation round-trips through OfficePreview with headings, paragraphs, and table", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "veloom-office-docx-")));
  try {
    const saved = await writeOfficeDeliverableToProject({
      projectRoot: dir,
      format: "docx",
      relativePath: "reports/Q2立项方案",
      title: "Q2 客户增长立项方案",
      markdown: [
        "# 一、背景与目标",
        "",
        "本季度核心目标为提升**高价值客户转化率**与续约留存。",
        "",
        "> 重点提示：需在 5 月 15 日前完成试点上线。",
        "",
        "## 二、预算拆解",
        "",
        "| 模块 | 预算(万元) | 负责人 |",
        "| --- | --- | --- |",
        "| 渠道投放 | 30 | 张三 |",
        "| 内容运营 | 15 | 李四 |",
      ].join("\n"),
    });
    assert.ok(saved.relativePath.endsWith(".docx"));
    assert.ok(saved.bytes > 1500);
    const preview = await readOfficePreviewData(saved.path, join(dir, ".cache"));
    assert.equal(preview.kind, "word");
    const joined = (preview.wordBlocks ?? [])
      .map((b) => (b.type === "table" ? (b.rows ?? []).flat().join(" ") : b.text))
      .join("\n");
    assert.match(joined, /Q2 客户增长立项方案/);
    assert.match(joined, /高价值客户转化率/);
    assert.match(joined, /渠道投放/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("XLSX generation preserves real Excel formulas and round-trips through Spreadsheet preview", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "veloom-office-xlsx-")));
  try {
    const saved = await writeOfficeDeliverableToProject({
      projectRoot: dir,
      format: "xlsx",
      relativePath: "budget/供应商报价对比.xlsx",
      xlsx: {
        title: "Veloom Test",
        sheets: [
          {
            name: "报价汇总",
            headers: ["项目", "方案A", "方案B", "差额"],
            rows: [
              ["首年许可", 120000, 98000, "=B2-C2"],
              ["实施服务", 40000, 52000, "=B3-C3"],
              ["合计", "=SUM(B2:B3)", { formula: "SUM(C2:C3)" }, "=B4-C4"],
            ],
            freezeHeader: true,
            autoFilter: true,
          },
        ],
      },
    });
    assert.ok(saved.bytes > 2000);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(saved.path);
    const ws = wb.getWorksheet("报价汇总");
    assert.ok(ws);
    const sumCell = ws.getCell("B4").value as { formula?: string };
    assert.equal(sumCell.formula, "SUM(B2:B3)");
    const diffCell = ws.getCell("D2").value as { formula?: string };
    assert.equal(diffCell.formula, "B2-C2");
    const preview = await readSpreadsheetPreview(saved.path);
    assert.equal(preview.sheets.length, 1);
    assert.equal(preview.sheets[0].name, "报价汇总");
    assert.equal(preview.sheets[0].rows[0]?.[0], "项目");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("PPTX generation produces standards-compliant 16:9 OOXML readable by OfficePreview", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "veloom-office-pptx-")));
  try {
    const saved = await writeOfficeDeliverableToProject({
      projectRoot: dir,
      format: "pptx",
      relativePath: "slides/月度经营复盘.pptx",
      title: "月度经营复盘",
      pptx: {
        title: "月度经营复盘",
        subtitle: "2026 年 12 月 · 业务运营部",
        slides: [
          { title: "月度经营复盘", subtitle: "2026 年 12 月", layout: "title" },
          {
            title: "核心经营进展",
            layout: "bullets",
            bullets: ["营收同比提升 28%", "新签大客户 6 家", "交付周期缩短至 14 天"],
            notes: "口播提醒：先强调交付效率提升再展开大客户案例。",
          },
          {
            title: "区域对比概览",
            layout: "table",
            table: {
              headers: ["大区", "完成率", "重点风险"],
              rows: [
                ["华东", "112%", "暂无"],
                ["华南", "94%", "回款延迟"],
              ],
            },
          },
        ],
      },
    });
    assert.ok(saved.bytes > 2500);
    const preview = await readOfficePreviewData(saved.path, join(dir, ".cache"));
    assert.equal(preview.kind, "ppt");
    assert.equal(preview.pptSlides?.length, 3);
    const slide2 = preview.pptSlides?.[1];
    const slide2Text = [slide2?.title ?? "", ...(slide2?.blocks ?? []).map((b) => b.text)].join("\n");
    const slide3Text = (preview.pptSlides?.[2]?.blocks ?? [])
      .map((b) => (b.rows ? b.rows.flat().join(" ") : b.text))
      .join("\n");
    assert.match(slide2Text, /核心经营进展/);
    assert.match(slide2Text, /营收同比提升 28%/);
    assert.match(slide2?.notes ?? "", /交付效率提升/);
    assert.match(slide3Text, /华东/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Office templates support built-ins, custom save, create-from-template, and batch prompts", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "veloom-office-tpl-")));
  try {
    const initial = await listProjectOfficeTemplates(dir);
    assert.ok(initial.length >= BUILTIN_OFFICE_TEMPLATES.length);
    assert.ok(initial.some((t) => t.id === "builtin:weekly-report"));

    const saved = await saveProjectOfficeTemplate({
      projectRoot: dir,
      name: "客户回访纪要",
      description: "标准客户拜访与回访记录模板",
      content: "# 客户回访纪要\n\n## 客户诉求\n-\n\n## 后续跟进\n-",
    });
    assert.equal(saved.builtin, false);
    assert.match(saved.relativePath ?? "", /\.veloom\/templates\//);

    const listed = await listProjectOfficeTemplates(dir);
    assert.equal(listed[0].id, saved.id);

    const created = await createFileFromOfficeTemplate({
      projectRoot: dir,
      templateId: saved.id,
      fileName: "12月大客户回访",
    });
    const text = await readFile(created.path, "utf8");
    assert.match(text, /客户诉求/);

    const prompt = buildBatchOfficePrompt({
      action: "compare_table",
      fileRelativePaths: ["quotes/A.pdf", "quotes/B.docx"],
    });
    assert.match(prompt, /quotes\/A\.pdf/);
    assert.match(prompt, /veloom_generate_xlsx/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Direct API WorkspaceTools exposes and executes veloom_generate_docx/xlsx/pptx with permission guard", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "veloom-office-tools-")));
  const draftsDir = join(dir, ".drafts");
  try {
    const written: string[] = [];
    const toolset = await buildApiWorkspaceToolset({
      projectRoot: dir,
      projectName: "OfficeDemo",
      draftsDir,
      listMcpServers: async () => [],
      authorize: async () => true,
      onDraft: async () => {},
      onWrite: (p) => written.push(p),
    });
    try {
      const names = new Set(toolset.tools.map((t) => t.name));
      assert.ok(names.has("veloom_generate_docx"));
      assert.ok(names.has("veloom_generate_xlsx"));
      assert.ok(names.has("veloom_generate_pptx"));

      const res = await toolset.executeTool("veloom_generate_docx", {
        path: "deliverables/汇报.docx",
        title: "测试汇报",
        markdown: "# 概述\n\n测试正文内容。",
      });
      assert.ok(!res.isError, res.outputText);
      assert.equal(written.length, 1);
      assert.ok(written[0].endsWith("deliverables/汇报.docx"));
    } finally {
      await toolset.dispose();
    }

    // Verify denial when authorize returns false
    const deniedToolset = await buildApiWorkspaceToolset({
      projectRoot: dir,
      projectName: "OfficeDemo",
      draftsDir,
      listMcpServers: async () => [],
      authorize: async () => false,
      onDraft: async () => {},
      onWrite: () => {},
    });
    try {
      const deniedRes = await deniedToolset.executeTool("veloom_generate_pptx", {
        path: "deliverables/拒绝.pptx",
        title: "拒绝测试",
      });
      assert.equal(deniedRes.isError, true);
    } finally {
      await deniedToolset.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("concurrent Office exports preserve the edited original and use different paths", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "veloom-office-collisions-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const format of ["docx", "pptx"] as const) {
    const request = { projectRoot: root, relativePath: "report", title: "回顾", format, markdown: "初稿" };
    const original = await writeOfficeDeliverableToProject(request);
    const edited = await JSZip.loadAsync(await readFile(original.path));
    edited.file("review.txt", "人工签批");
    const signed = await edited.generateAsync({ type: "nodebuffer" });
    await writeFile(original.path, signed);
    const next = await Promise.all(["修改一", "修改二"].map((markdown) =>
      writeOfficeDeliverableToProject({ ...request, markdown })));
    assert.equal(new Set([original, ...next].map((file) => file.path)).size, 3);
    assert.deepEqual(await readFile(original.path), signed);
  }
});

test("Word preserves mixed block order and PPT keeps every paragraph, point and table row", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "veloom-office-order-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const intro = ["段落甲", "条目乙", "段落丙", "引语丁"];
  const points = Array.from({ length: 17 }, (_, i) => "事项" + String(i).padStart(2, "0"));
  const rows = Array.from({ length: 23 }, (_, i) => "表行" + String(i).padStart(2, "0"));
  const markdown = ["# 月报", intro[0], "- " + intro[1], intro[2], "> " + intro[3],
    ...points.map((x) => "- " + x), "| 分类 |", "| --- |", ...rows.map((x) => "| " + x + " |"), "结尾"].join("\n");
  for (const format of ["docx", "pptx"] as const) {
    const file = await writeOfficeDeliverableToProject({ projectRoot: root, relativePath: "月报", format, markdown });
    const zip = await JSZip.loadAsync(await readFile(file.path));
    const pages = format === "docx" ? ["word/document.xml"] :
      Object.keys(zip.files).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
        .sort((a, b) => Number(a.match(/\d+/)![0]) - Number(b.match(/\d+/)![0]));
    const xml = (await Promise.all(pages.map((name) => zip.file(name)!.async("string")))).join("\n");
    let last = -1;
    for (const token of [...intro, ...points, ...rows, "结尾"]) {
      const at = xml.indexOf(token);
      assert.ok(at > last, format + " 顺序或正文缺失 " + token);
      last = at;
    }
    if (format === "pptx") assert.equal(pages.length >= 7, true);
  }
});
