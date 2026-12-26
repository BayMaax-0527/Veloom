import assert from "node:assert/strict";
import { parseSurfaceSpec, resolveWidget } from "../packages/shared/src/surface/SurfaceProtocol.js";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import ExcelJS from "exceljs";
import { classifyAttachmentKind, formatAttachmentKindLabel } from "../packages/shared/src/AttachmentTypes.js";
import {
  CHART_CATALOG_SPECS,
  CHART_TYPES,
  chartRichNumberFormat,
  prepareVeloomChartBlock,
  renderVeloomChartScene,
  serializeVeloomChartFence,
  type FlexibleChartInput,
} from "../packages/shared/src/ChartEngine.js";
import { rasterizeVeloomChartToPng } from "../packages/shared/src/ChartRasterizer.js";
import { readStructuredDocument } from "../packages/shared/src/DocumentReader.js";
import { generateDocxBuffer, generatePptxBuffer } from "../packages/shared/src/OfficeDeliverables.js";
import {
  VELOOM_CHARTS_MARKETPLACE_ITEM_ID,
  VELOOM_CHARTS_PLUGIN_ID,
} from "../packages/shared/src/PluginMarketplaceTypes.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import { ExternalMcpBridge } from "../packages/acp-gateway/src/McpBridge.js";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { ALL_CURATED_MARKETPLACE_CATALOG } = await import("../apps/desktop/src/PluginMarketplace.js");
const { searchWorkspaceRichDocs } = await import("../apps/desktop/src/FullTextIndexer.js");

function buildAllChartFixtures(): Array<{ label: string; input: FlexibleChartInput }> {
  return [
    {
      label: "line",
      input: {
        title: "月度活跃趋势",
        definition: { type: "line", xField: "m", yFields: [{ field: "mau" }, { field: "dau" }] },
        rows: [
          { m: "1月", mau: 120, dau: 45 },
          { m: "2月", mau: 148, dau: 58 },
          { m: "3月", mau: 176, dau: 72 },
        ],
      },
    },
    {
      label: "column",
      input: {
        title: "大区销售额对比",
        definition: { type: "column", xField: "region", yFields: [{ field: "sales" }] },
        rows: [
          { region: "华东", sales: 420 },
          { region: "华南", sales: 310 },
          { region: "华北", sales: 285 },
        ],
      },
    },
    {
      label: "bar-standard",
      input: {
        title: "产品线满意度",
        definition: { type: "bar", xField: "prod", yFields: [{ field: "score" }] },
        rows: [
          { prod: "企业旗舰版", score: 92 },
          { prod: "团队协作版", score: 87 },
          { prod: "个人标准版", score: 84 },
        ],
      },
    },
    {
      label: "bar-deviation",
      input: {
        title: "各部门预算执行偏差",
        definition: {
          type: "bar",
          xField: "dept",
          yFields: [{ field: "actual" }],
          colorMeaning: "deviation",
          center: 100,
        },
        rows: [
          { dept: "研发", actual: 118 },
          { dept: "市场", actual: 86 },
          { dept: "运营", actual: 104 },
        ],
      },
    },
    {
      label: "area-independent",
      input: {
        title: "双渠道流量包络",
        definition: {
          type: "area",
          areaMode: "independent",
          xField: "day",
          yFields: [{ field: "organic" }, { field: "paid" }],
        },
        rows: [
          { day: "周一", organic: 320, paid: 180 },
          { day: "周二", organic: 390, paid: 210 },
          { day: "周三", organic: 450, paid: 240 },
        ],
      },
    },
    {
      label: "area-stacked",
      input: {
        title: "云资源堆叠成本结构",
        definition: {
          type: "area",
          areaMode: "stacked",
          xField: "q",
          seriesField: "tier",
          yFields: [{ field: "cost" }],
        },
        rows: [
          { q: "Q1", tier: "计算", cost: 80 },
          { q: "Q1", tier: "存储", cost: 40 },
          { q: "Q2", tier: "计算", cost: 95 },
          { q: "Q2", tier: "存储", cost: 52 },
        ],
      },
    },
    {
      label: "pie",
      input: {
        title: "客户规模构成",
        definition: { type: "pie", xField: "seg", yFields: [{ field: "cnt" }] },
        rows: [
          { seg: "大型企业", cnt: 45 },
          { seg: "中型成长", cnt: 35 },
          { seg: "初创团队", cnt: 20 },
        ],
      },
    },
    {
      label: "donut",
      input: {
        title: "收入来源占比",
        definition: { type: "donut", xField: "src", yFields: [{ field: "amt" }] },
        rows: [
          { src: "订阅年费", amt: 680 },
          { src: "按量算力", amt: 240 },
          { src: "交付服务", amt: 120 },
        ],
      },
    },
    {
      label: "scatter",
      input: {
        title: "客单价与续费率相关性",
        definition: {
          type: "scatter",
          xField: "arpu",
          yFields: [{ field: "retention" }],
          seriesField: "tier",
        },
        rows: [
          { arpu: 12, retention: 78, tier: "SMB" },
          { arpu: 28, retention: 85, tier: "Mid" },
          { arpu: 65, retention: 94, tier: "Ent" },
          { arpu: 48, retention: 91, tier: "Ent" },
        ],
      },
    },
    {
      label: "combo",
      input: {
        title: "GMV 与毛利率双轴分析",
        definition: {
          type: "combo",
          xField: "q",
          yFields: [
            { field: "gmv", label: "GMV", mark: "column", axis: "left" },
            { field: "margin", label: "毛利率", mark: "line", axis: "right" },
          ],
        },
        rows: [
          { q: "Q1", gmv: 210, margin: "32.5%" },
          { q: "Q2", gmv: 265, margin: "35.0%" },
          { q: "Q3", gmv: 310, margin: "37.8%" },
        ],
      },
    },
    {
      label: "ranking",
      input: {
        title: "门店坪效 Top 榜",
        definition: { type: "ranking", xField: "store", yFields: [{ field: "eff" }] },
        rows: [
          { store: "上海静安店", eff: 9.8 },
          { store: "深圳湾万象店", eff: 9.4 },
          { store: "北京国贸店", eff: 8.9 },
          { store: "杭州湖滨店", eff: 8.2 },
        ],
      },
    },
    {
      label: "funnel",
      input: {
        title: "注册到付费转化漏斗",
        definition: { type: "funnel", xField: "step", yFields: [{ field: "users" }] },
        rows: [
          { step: "访问落地页", users: 10000 },
          { step: "完成注册", users: 4200 },
          { step: "激活工作区", users: 2100 },
          { step: "首次付费", users: 630 },
        ],
      },
    },
    {
      label: "waterfall",
      input: {
        title: "营业利润增减拆解",
        definition: {
          type: "waterfall",
          xField: "item",
          yFields: [{ field: "delta" }],
          totalRows: [0, 4],
        },
        rows: [
          { item: "期初利润", delta: 100 },
          { item: "新品增长", delta: 45 },
          { item: "供应链降本", delta: 18 },
          { item: "研发扩编", delta: -28 },
          { item: "期末利润", delta: 135 },
        ],
      },
    },
    {
      label: "heatmap",
      input: {
        title: "分时段工单密度热力图",
        definition: {
          type: "heatmap",
          xField: "hour",
          seriesField: "weekday",
          yFields: [{ field: "tickets" }],
        },
        rows: [
          { weekday: "周一", hour: "10:00", tickets: 42 },
          { weekday: "周一", hour: "15:00", tickets: 68 },
          { weekday: "周二", hour: "10:00", tickets: 35 },
          { weekday: "周二", hour: "15:00", tickets: 54 },
        ],
      },
    },
    {
      label: "treemap",
      input: {
        title: "预算科目二级矩形树图",
        definition: {
          type: "treemap",
          parentField: "group",
          xField: "sub",
          yFields: [{ field: "budget" }],
        },
        rows: [
          { group: "产研", sub: "AI 算法", budget: 320 },
          { group: "产研", sub: "客户端", budget: 180 },
          { group: "增长", sub: "品牌内容", budget: 140 },
          { group: "增长", sub: "渠道合作", budget: 110 },
        ],
      },
    },
    {
      label: "pareto",
      input: {
        title: "缺陷根因帕累托二八分析",
        definition: {
          type: "pareto",
          xField: "cause",
          yFields: [{ field: "count" }],
          threshold: 80,
        },
        rows: [
          { cause: "配置漂移", count: 52 },
          { cause: "超时重试", count: 31 },
          { cause: "缓存失效", count: 12 },
          { cause: "边界空值", count: 5 },
        ],
      },
    },
    {
      label: "boxplot-raw",
      input: {
        title: "接口延迟分布箱线图",
        definition: { type: "boxplot", xField: "svc", yFields: [{ field: "ms" }] },
        rows: [
          { svc: "网关", ms: 12 },
          { svc: "网关", ms: 15 },
          { svc: "网关", ms: 18 },
          { svc: "网关", ms: 22 },
          { svc: "网关", ms: 49 },
          { svc: "检索", ms: 28 },
          { svc: "检索", ms: 34 },
          { svc: "检索", ms: 39 },
          { svc: "检索", ms: 44 },
        ],
      },
    },
    {
      label: "histogram",
      input: {
        title: "会话时长频数直方图",
        definition: { type: "histogram", xField: "bin", yFields: [{ field: "freq" }] },
        rows: [
          { bin: "0-5m", freq: 18 },
          { bin: "5-15m", freq: 46 },
          { bin: "15-30m", freq: 32 },
          { bin: "30-60m", freq: 14 },
        ],
      },
    },
    {
      label: "radar",
      input: {
        title: "模型综合能力五维雷达",
        definition: {
          type: "radar",
          xField: "dim",
          yFields: [
            { field: "modelA", label: "模型A" },
            { field: "modelB", label: "模型B" },
          ],
        },
        rows: [
          { dim: "代码", modelA: 92, modelB: 85 },
          { dim: "推理", modelA: 95, modelB: 88 },
          { dim: "工具", modelA: 90, modelB: 82 },
          { dim: "视觉", modelA: 86, modelB: 89 },
          { dim: "速度", modelA: 84, modelB: 93 },
        ],
      },
    },
    {
      label: "progress-gauge",
      input: {
        title: "年度 ARR 达成仪表盘",
        definition: {
          type: "progress",
          xField: "goal",
          yFields: [{ field: "current" }],
          targetValue: 1000,
        },
        rows: [{ goal: "年度 ARR", current: 845 }],
      },
    },
    {
      label: "progress-bars",
      input: {
        title: "季度 OKR 关键结果达成进度",
        definition: {
          type: "progress",
          xField: "kr",
          yFields: [{ field: "done" }, { field: "target" }],
        },
        rows: [
          { kr: "KR1 核心留存", done: 88, target: 90 },
          { kr: "KR2 插件生态", done: 18, target: 18 },
          { kr: "KR3 交付耗时下降", done: 42, target: 50 },
        ],
      },
    },
  ];
}

test("All 18 Airy Modern chart types render valid light & dark SVG scenes with hotspots and zero NaN coordinates", () => {
  assert.equal(CHART_TYPES.length, 18);
  assert.equal(CHART_CATALOG_SPECS.length, 18);

  const fixtures = buildAllChartFixtures();
  const coveredTypes = new Set<string>();

  for (const { label, input } of fixtures) {
    const block = prepareVeloomChartBlock(input);
    coveredTypes.add(block.definition.type);
    const plan = parseSurfaceSpec(
      JSON.stringify({ root: "chart", elements: { chart: { type: "VeloomChart", props: { block: input } } } })
    );
    const widget = resolveWidget(plan.source.elements.chart!, plan.source.state);
    assert.ok(widget?.type === "VeloomChart" && "block" in widget.props, label);
    const surface = prepareVeloomChartBlock(widget.props.block);
    assert.deepEqual(surface.data.rows, block.data.rows, label);
    assert.deepEqual(surface.definition, block.definition, label);

    for (const scheme of ["light", "dark"] as const) {
      const scene = renderVeloomChartScene(block, { scheme, width: 640 });
      assert.equal(scene.scheme, scheme, `${label} scheme mismatch`);
      assert.ok(scene.width >= 260 && scene.height >= 100, `${label} invalid dimensions`);
      assert.ok(scene.svgBody.length > 80, `${label} empty svgBody`);
      assert.ok(scene.fullSvg.startsWith("<svg ") && scene.fullSvg.endsWith("</svg>"));
      assert.ok(!scene.fullSvg.includes("NaN"), `${label} (${scheme}) produced NaN in SVG`);
      assert.ok(!scene.fullSvg.includes("undefined"), `${label} (${scheme}) produced undefined in SVG`);
      assert.ok(scene.hotspots.length > 0, `${label} (${scheme}) must expose interactive hotspots`);
    }
  }

  assert.equal(coveredTypes.size, 18, "every one of the 18 chart types must be exercised");
});

test("Oklab perceptual palette is order-independent, overrides model-supplied raw hex, and formats exact BigInt decimals", () => {
  const forward = prepareVeloomChartBlock({
    title: "配色确定性校验",
    definition: { type: "column", xField: "cat", yFields: [{ field: "v" }] },
    rows: [
      { cat: "Alpha", v: 10 },
      { cat: "Beta", v: 20 },
      { cat: "Gamma", v: 30 },
    ],
  });
  const reversed = prepareVeloomChartBlock({
    title: "配色确定性校验",
    definition: { type: "column", xField: "cat", yFields: [{ field: "v" }] },
    rows: [
      { cat: "Gamma", v: 30 },
      { cat: "Alpha", v: 10 },
      { cat: "Beta", v: 20 },
    ],
  });
  assert.deepEqual(forward.categoryColors, reversed.categoryColors);

  // Arbitrary raw hex passed by an AI model must be discarded by prepareVeloomChartBlock
  const tampered = prepareVeloomChartBlock({
    ...forward,
    categoryColors: { Alpha: "#ff00ff", Beta: "#00ff00", Gamma: "#0000ff" },
  } as FlexibleChartInput);
  assert.deepEqual(tampered.categoryColors, forward.categoryColors);
  assert.notEqual(tampered.categoryColors?.Alpha, "#ff00ff");

  // Exact BigInt-scaled formatting
  assert.equal(chartRichNumberFormat(1234567.891, 2, "number"), "1,234,567.89");
  assert.equal(chartRichNumberFormat("18.456%", 1, "percent"), "18.5%");
});

test("Business invariants reject deceptive or malformed chart encodings with actionable Chinese guidance", () => {
  const badCases: Array<{ name: string; input: FlexibleChartInput; match: RegExp }> = [
    {
      name: "negative pie",
      input: {
        title: "负值饼图",
        definition: { type: "pie", xField: "k", yFields: [{ field: "v" }] },
        rows: [
          { k: "A", v: 10 },
          { k: "B", v: -2 },
        ],
      },
      match: /饼图和环图不能表达负值/,
    },
    {
      name: "negative funnel",
      input: {
        title: "负值漏斗",
        definition: { type: "funnel", xField: "k", yFields: [{ field: "v" }] },
        rows: [
          { k: "S1", v: 100 },
          { k: "S2", v: -5 },
        ],
      },
      match: /不能表达负值/,
    },
    {
      name: "deviation without center",
      input: {
        title: "缺基准偏差图",
        definition: {
          type: "bar",
          xField: "k",
          yFields: [{ field: "v" }],
          colorMeaning: "deviation",
        },
        rows: [{ k: "A", v: 12 }],
      },
      match: /必须显式指定比较基准 center/,
    },
    {
      name: "duplicate heatmap cell",
      input: {
        title: "重复热力单元格",
        definition: {
          type: "heatmap",
          xField: "x",
          seriesField: "y",
          yFields: [{ field: "v" }],
        },
        rows: [
          { x: "H1", y: "Mon", v: 1 },
          { x: "H1", y: "Mon", v: 2 },
        ],
      },
      match: /只能对应一个单元格数值/,
    },
    {
      name: "radar < 3 axes",
      input: {
        title: "两轴雷达",
        definition: { type: "radar", xField: "d", yFields: [{ field: "v" }] },
        rows: [
          { d: "A", v: 10 },
          { d: "B", v: 20 },
        ],
      },
      match: /至少需要 3 个不同维度轴/,
    },
    {
      name: "progress without targetValue",
      input: {
        title: "无目标进度",
        definition: { type: "progress", xField: "k", yFields: [{ field: "v" }] },
        rows: [{ k: "营收", v: 85 }],
      },
      match: /targetValue/,
    },
    {
      name: "scatter non-numeric xField",
      input: {
        title: "文本横轴散点",
        definition: { type: "scatter", xField: "name", yFields: [{ field: "v" }] },
        rows: [
          { name: "甲", v: 10 },
          { name: "乙", v: 20 },
        ],
      },
      match: /散点图.*xField 需要数值型字段/,
    },
  ];

  for (const c of badCases) {
    assert.throws(() => prepareVeloomChartBlock(c.input), c.match, `Expected failure for ${c.name}`);
  }
});

test("2x Retina PNG rasterizer, DOCX/PPTX chart embedding, .vchart DocumentReader, and FullTextIndexer work end-to-end", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "vl-charts-office-"));
  t.after(() => moveToSystemTrash(workDir).catch(() => {}));

  const block = prepareVeloomChartBlock({
    title: "核心渠道转化漏斗",
    subtitle: "2026 Q4",
    sourceNote: "增长数据平台",
    definition: { type: "funnel", xField: "stage", yFields: [{ field: "uv" }] },
    rows: [
      { stage: "曝光", uv: 5000 },
      { stage: "点击", uv: 1800 },
      { stage: "成单", uv: 420 },
    ],
  });

  // 1. 2x Retina PNG rasterizer
  const png = await rasterizeVeloomChartToPng(block, { scale: 2, width: 640 });
  assert.equal(png.pngBytes[0], 0x89);
  assert.equal(png.pngBytes[1], 0x50);
  assert.ok(png.pixelWidth >= 1280 && png.pixelHeight >= 400);

  // 2. DOCX embeds chart from veloom-chart markdown fence AND structured section.chart
  const fence = serializeVeloomChartFence(block);
  const docxBuf = await generateDocxBuffer({
    title: "季度经营复盘",
    markdown: `## 渠道漏斗概览\n\n${fence}\n\n漏斗整体转化率稳定提升。`,
  });
  const docxZip = await JSZip.loadAsync(docxBuf);
  const docxMedia = Object.keys(docxZip.files).filter((k) => k.startsWith("word/media/"));
  assert.ok(docxMedia.length >= 1, "DOCX must embed rasterized PNG chart in word/media/");

  // 3. PPTX embeds chart from structured slide.chart AND markdown fence
  const pptxBuf = await generatePptxBuffer({
    title: "Q4 汇报演示",
    slides: [
      {
        title: "核心漏斗与关键结论",
        bullets: ["曝光至点击率达 36%", "点击至成单转化率 23.3%"],
        chart: block,
      },
    ],
  });
  const pptxZip = await JSZip.loadAsync(pptxBuf);
  const pptxMedia = Object.keys(pptxZip.files).filter((k) => k.startsWith("ppt/media/slideImage"));
  assert.equal(pptxMedia.length, 1, "PPTX must embed rasterized PNG chart in ppt/media/");
  const slideXmls = await Promise.all(
    Object.keys(pptxZip.files)
      .filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k))
      .map((k) => pptxZip.file(k)!.async("string"))
  );
  assert.ok(
    slideXmls.some((xml) => xml.includes("<p:pic>")),
    "content slide XML must contain <p:pic> chart picture element"
  );

  // 4. .vchart Workspace attachment classification, DocumentReader, and FullTextIndexer
  const vchartPath = join(workDir, "funnel.vchart");
  await writeFile(vchartPath, JSON.stringify(block, null, 2), "utf8");
  assert.equal(classifyAttachmentKind(vchartPath), "chart");
  assert.equal(formatAttachmentKindLabel(vchartPath), "图表");

  const docRes = await readStructuredDocument({ filePath: vchartPath, maxChars: 8000 });
  assert.equal(docRes.kind, "chart");
  assert.ok(docRes.text.includes("核心渠道转化漏斗"));
  assert.ok(docRes.text.includes("曝光"));

  const hits = await searchWorkspaceRichDocs(workDir, "核心渠道转化漏斗", { maxHits: 5 });
  assert.ok(
    hits.some((h) => h.filePath === vchartPath && h.kindLabel === "图表"),
    "FullTextIndexer must index .vchart content as 图表"
  );
});

test("Marketplace Recommended Rank 2, default-off isolation, remote GitHub pull + fallback, and live stdio MCP server", async (t) => {
  const tmpRoot = await mkdtemp(join(tmpdir(), "vl-charts-plugin-"));
  t.after(() => moveToSystemTrash(tmpRoot).catch(() => {}));

  const configDir = join(tmpRoot, "config");
  const workspaceDir = join(tmpRoot, "workspace");
  await mkdtemp(join(tmpRoot, "unused-")).catch(() => {});
  const { mkdir } = await import("node:fs/promises");
  await mkdir(configDir, { recursive: true });
  await mkdir(workspaceDir, { recursive: true });

  const bundledPluginsDir = join(rootDir, "plugins");
  const store = new ConfigStore(configDir, bundledPluginsDir);

  // 1. Default-off: fresh store MUST NOT enable or list veloom.tool.charts
  const initialPlugins = await store.listPlugins();
  assert.equal(
    initialPlugins.some((p) => p.id === VELOOM_CHARTS_PLUGIN_ID),
    false,
    "veloom.tool.charts must not be pre-installed or enabled by default"
  );

  // 2. Marketplace "精品推荐" lists plugin:veloom-charts at rank 2 with repo_plugin spec
  const item = ALL_CURATED_MARKETPLACE_CATALOG.find((x) => x.id === VELOOM_CHARTS_MARKETPLACE_ITEM_ID);
  assert.ok(item, "Marketplace must contain plugin:veloom-charts");
  assert.equal(item.recommendedRank, 2);
  assert.equal(item.installSpec.kind, "repo_plugin");
  if (item.installSpec.kind !== "repo_plugin") throw new Error("unreachable");

  // 3. Remote pull installer fetches exact raw URLs from repository and installs into user plugins dir
  const requestedUrls: string[] = [];
  const mockRemoteFetch: typeof fetch = async (input) => {
    const urlStr = String(input);
    requestedUrls.push(urlStr);
    const marker = "/raw/main/plugins/templates/charts/";
    const idx = urlStr.indexOf(marker);
    assert.ok(idx > 0, `Unexpected remote pull URL: ${urlStr}`);
    const relFile = urlStr.slice(idx + marker.length);
    const diskContent = await readFile(join(bundledPluginsDir, "templates", "charts", relFile), "utf8");
    return new Response(diskContent, { status: 200 });
  };

  const pullRes = await store.installRepoPlugin(item.installSpec, mockRemoteFetch);
  assert.equal(pullRes.created, true);
  assert.equal(pullRes.source, "remote");
  assert.equal(requestedUrls.length, item.installSpec.files.length);

  // Verify fallback when remote returns 404 on a separate fresh configDir
  const offlineStore = new ConfigStore(join(tmpRoot, "config-offline"), bundledPluginsDir);
  const fallbackRes = await offlineStore.installRepoPlugin(
    item.installSpec,
    async () => new Response("Not Found", { status: 404 })
  );
  assert.equal(fallbackRes.created, true);
  assert.equal(fallbackRes.source, "template_fallback");

  // 4. Skill + stdio MCP server discovery and live execution on CSV & XLSX files
  const skills = await store.listSkills(workspaceDir);
  assert.ok(
    skills.some((s) => s.name === "veloom-charts"),
    "veloom-charts skill must be active after install"
  );

  const installedPlugins = await store.listPlugins(true);
  const chartsPlugin = installedPlugins.find((p) => p.id === VELOOM_CHARTS_PLUGIN_ID);
  assert.ok(chartsPlugin && chartsPlugin.enabled);
  assert.equal(chartsPlugin.mcpServers?.length, 1);

  // Write a real .xlsx workbook into workspaceDir and render a chart from it via live stdio MCP!
  const xlsxPath = join(workspaceDir, "sales.xlsx");
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Sheet1");
  ws.addRow(["季度", "营收"]);
  ws.addRow(["Q1", 320]);
  ws.addRow(["Q2", 410]);
  ws.addRow(["Q3", 505]);
  await wb.xlsx.writeFile(xlsxPath);

  const serverCfg = {
    ...chartsPlugin.mcpServers![0]!,
    sessionScopedLazy: false,
    env: {
      ...chartsPlugin.mcpServers![0]!.env,
      VELOOM_PROJECT_ROOT: workspaceDir,
    },
  };

  const bridge = new ExternalMcpBridge();
  t.after(() => bridge.dispose());
  const connected = await bridge.connectServers([serverCfg], 10_000);
  assert.equal(connected.warnings.length, 0);
  assert.equal(connected.tools.length, 2);

  const catalogTool = connected.tools.find((tool) => tool.name.endsWith("veloom_chart_catalog"))!;
  const renderTool = connected.tools.find((tool) => tool.name.endsWith("veloom_chart_render"))!;

  const catOut = await bridge.callTool(catalogTool.name, { type: "waterfall" });
  assert.equal(catOut.isError, false);
  assert.ok(catOut.outputText.includes("增减瀑布图"));

  for (const type of CHART_TYPES) {
    const catalog = await bridge.callTool(catalogTool.name, { type });
    assert.equal(catalog.isError, false, type);
    const { exampleCall } = JSON.parse(catalog.outputText);
    const result = await bridge.callTool(renderTool.name, exampleCall);
    assert.equal(result.isError, false, result.outputText);
    const json = result.outputText.split("```veloom-chart\n")[1]?.split("\n```")[0];
    assert.ok(json, type);
    const chart = prepareVeloomChartBlock(JSON.parse(json));
    assert.equal(chart.definition.type, type);
    const scene = renderVeloomChartScene(chart, { scheme: "light", width: 640 });
    assert.ok(scene.svgBody.length > 80, type);
    assert.doesNotMatch(scene.fullSvg, /NaN|Infinity|undefined/, type);
  }
  const invalid = await bridge.callTool(renderTool.name, {
    title: "错误示例",
    definition: { type: "pie", xField: "source", yFields: [{ field: "n" }] },
    rows: [{ source: "A", n: -1 }],
  });
  assert.ok(invalid.isError);

  const renderOut = await bridge.callTool(renderTool.name, {
    title: "季度营收增长",
    sourceFile: "sales.xlsx",
    saveAs: "charts/q_sales.vchart",
    definition: {
      type: "column",
      xField: "季度",
      yFields: [{ field: "营收" }],
    },
  });
  assert.equal(renderOut.isError, false, renderOut.outputText);
  assert.ok(renderOut.outputText.includes("```veloom-chart"));
  const savedVchart = JSON.parse(await readFile(join(workspaceDir, "charts", "q_sales.vchart"), "utf8")) as {
    title: string;
    categoryColors: Record<string, string>;
  };
  assert.equal(savedVchart.title, "季度营收增长");
  assert.equal(Object.keys(savedVchart.categoryColors).length, 3);
});
