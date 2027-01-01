import {
  CATALOG,
  CHART_TYPES,
  loadRowsFromWorkspaceFile,
  saveChartToWorkspaceFile,
  validateAndPrepareChart,
} from "./ChartsMcpValidator.mjs";

const TOOLS = [
  {
    name: "veloom_chart_catalog",
    description:
      "Query Veloom's Airy Modern 18-chart specification catalog (supported chart types, field encoding rules, business guardrails, and canonical JSON examples).",
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {
        type: {
          type: "string",
          description: `Optional chart type (${CHART_TYPES.join(", ")})`,
        },
      },
    },
  },
  {
    name: "veloom_chart_render",
    description:
      "Validate chart data invariants, assign deterministic Airy Modern 16 Oklab colors, return a ready-to-embed ```veloom-chart Markdown block (for inline chat cards and Word/PPT deliverables), and optionally save a .vchart file in the workspace.",
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        subtitle: { type: "string" },
        description: { type: "string" },
        sourceNote: { type: "string" },
        definition: { type: "object" },
        rows: { type: "array", items: { type: "object" } },
        fields: { type: "array", items: { type: "object" } },
        sourceFile: { type: "string" },
        sheet: { type: "string" },
        maxRows: { type: "number" },
        saveAs: { type: "string" },
      },
      required: ["title", "definition"],
    },
  },
];

function chartExample(type) {
  if (type === "combo") {
    return {
      title: "季度营收与同比增长趋势",
      subtitle: "单位：百万元 / %",
      sourceNote: "经营分析报表",
      definition: {
        type: "combo",
        xField: "quarter",
        yFields: [
          { field: "revenue", label: "营收规模", mark: "column", axis: "left" },
          { field: "yoy", label: "同比增长", mark: "line", axis: "right" },
        ],
      },
      rows: [
        { quarter: "Q1", revenue: 128, yoy: "14.2%" },
        { quarter: "Q2", revenue: 156, yoy: "18.5%" },
        { quarter: "Q3", revenue: 184, yoy: "22.1%" },
      ],
    };
  }
  // Each example is passed unchanged to veloom_chart_render.
  const sample = (title, xField, metrics, values, options = {}) => ({
    title,
    definition: { type, xField, yFields: metrics.map((field) => ({ field, label: field })), ...options },
    rows: values.map(([x, ...ys]) => Object.fromEntries([
      [xField, x],
      ...metrics.map((field, i) => [field, ys[i]]),
      ...(options.seriesField ? [[options.seriesField, ys[metrics.length]]] : []),
    ])),
  });
  switch (type) {
    case "line":
    case "area":
    case "column":
      return sample("季度发货量", "季度", ["件数"], [["Q1", 120], ["Q2", 155], ["Q3", 142], ["Q4", 190]]);
    case "bar":
    case "ranking":
    case "pie":
    case "donut":
    case "treemap":
      return sample("各渠道订单量", "渠道", ["订单数"], [["门店", 480], ["商城", 320], ["分销", 200]]);
    case "funnel":
      return sample("客户转化", "阶段", ["人数"], [["访问", 1000], ["试用", 350], ["付费", 120]]);
    case "waterfall":
      return sample("库存变化", "环节", ["件数"], [["期初", 90], ["入库", 35], ["出库", -25], ["期末", 100]], { totalRows: [0, 3] });
    case "heatmap":
      return sample("门店分时客流", "时段", ["人数"], [["上午", 36, "东店"], ["下午", 55, "东店"], ["上午", 58, "西店"], ["下午", 42, "西店"]], { seriesField: "门店" });
    case "pareto":
      return sample("退货原因贡献", "原因", ["订单数"], [["尺码", 62], ["色差", 23], ["破损", 10], ["其他", 5]]);
    case "boxplot":
      return sample("配送耗时（小时）", "区域", ["下须", "第一四分位", "中位数", "第三四分位", "上须"], [["城区", 1, 2, 3, 4, 6], ["郊区", 2, 4, 5, 7, 9]]);
    case "histogram":
      return sample("配送耗时分布", "小时区间", ["订单数"], [["0–2", 15], ["2–4", 53], ["4–6", 29], ["6–8", 8]]);
    case "scatter":
      return sample("广告投入与新增客户", "投入元", ["新增客户数"], [[200, 14], [300, 24], [450, 21], [600, 38]]);
    case "radar":
      return sample("服务评分（满分 100）", "维度", ["评分"], [["速度", 83], ["沟通", 91], ["准确性", 96], ["售后", 86]]);
    case "progress":
      return sample("月度交付进度", "团队", ["已交付", "目标"], [["一组", 72, 90], ["二组", 98, 120]]);
    default:
      throw new Error(`Missing chart example for ${type}`);
  }
}

async function handleToolCall(name, args = {}) {
  if (name === "veloom_chart_catalog") {
    const requested = typeof args.type === "string" ? args.type.trim().toLowerCase() : "";
    const matched = requested ? CATALOG.filter((c) => c.type === requested) : CATALOG;
    const example = chartExample(matched.length === 1 ? matched[0].type : "combo");
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              palettePolicy: "Host-owned Airy Modern 16 Oklab deterministic palette (never pass raw CSS/hex colors)",
              charts: matched,
              exampleCall: example,
            },
            null,
            2
          ),
        },
      ],
    };
  }

  if (name === "veloom_chart_render") {
    const projectRoot = (process.env.VELOOM_PROJECT_ROOT || "").trim();
    let rows = args.rows ?? args.data?.rows;
    if (!Array.isArray(rows) && typeof args.sourceFile === "string" && args.sourceFile.trim()) {
      rows = await loadRowsFromWorkspaceFile(
        projectRoot,
        args.sourceFile.trim(),
        args.sheet,
        args.maxRows
      );
    }
    const chartBlock = validateAndPrepareChart({ ...args, rows });
    let savedPath = null;
    if (typeof args.saveAs === "string" && args.saveAs.trim()) {
      savedPath = await saveChartToWorkspaceFile(projectRoot, args.saveAs.trim(), chartBlock);
    }
    const fence = "```veloom-chart\n" + JSON.stringify(chartBlock) + "\n```";
    const guidance = [
      savedPath ? `已保存工作空间图表文件：${savedPath}` : "已通过 Airy Modern 18 类图表规范校验并锁定 Oklab 确定性配色。",
      "请将下方代码块原样包含在你的回复正文中以渲染交互图表卡片（或直接嵌入 veloom_generate_docx / veloom_generate_pptx 的 markdown 参数中直出 2x 高清图表）：",
      "",
      fence,
    ].join("\n");
    return { content: [{ type: "text", text: guidance }] };
  }

  return {
    isError: true,
    content: [{ type: "text", text: `未知工具：${name}` }],
  };
}

let useHeaderFraming = false;
let readBuf = Buffer.alloc(0);

function sendMessage(msg) {
  const json = JSON.stringify(msg);
  if (useHeaderFraming) {
    const byteLen = Buffer.byteLength(json, "utf8");
    process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
  } else {
    process.stdout.write(json + "\n");
  }
}

async function dispatchRpc(msg) {
  if (!msg || typeof msg !== "object") return;
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;
  try {
    if (method === "initialize") {
      sendMessage({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "veloom-charts", version: "1.0.0" },
        },
      });
    } else if (method === "ping") {
      sendMessage({ jsonrpc: "2.0", id, result: {} });
    } else if (method === "tools/list") {
      sendMessage({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    } else if (method === "tools/call") {
      const res = await handleToolCall(params?.name, params?.arguments || {});
      sendMessage({ jsonrpc: "2.0", id, result: res });
    } else {
      sendMessage({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (method === "tools/call") {
      sendMessage({
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: message }],
        },
      });
    } else {
      sendMessage({
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message },
      });
    }
  }
}

function sendParseError() {
  sendMessage({
    jsonrpc: "2.0",
    id: null,
    error: { code: -32700, message: "Parse error: invalid JSON" },
  });
}

const MAX_HEADER_BYTES = 8192;

function drainBuffer() {
  while (readBuf.length > 0) {
    const nlIdx = readBuf.indexOf(0x0a);
    if (nlIdx < 0) {
      if (readBuf.length > MAX_HEADER_BYTES && useHeaderFraming) {
        readBuf = Buffer.alloc(0);
        sendParseError();
      }
      return;
    }
    const firstLine = readBuf.subarray(0, nlIdx).toString("utf8").replace(/\r$/, "");
    if (!firstLine.trim()) {
      readBuf = readBuf.subarray(nlIdx + 1);
      continue;
    }
    if (useHeaderFraming || /^[A-Za-z0-9-]+:\s*\S/.test(firstLine)) {
      const sepIdx = readBuf.indexOf("\r\n\r\n");
      if (sepIdx < 0) {
        if (readBuf.length > MAX_HEADER_BYTES) {
          readBuf = Buffer.alloc(0);
          sendParseError();
        }
        return;
      }
      useHeaderFraming = true;
      const header = readBuf.subarray(0, sepIdx).toString("utf8");
      const lenMatch = /(?:^|\r\n)Content-Length:\s*(\d+)\s*(?:\r\n|$)/i.exec(header);
      if (!lenMatch) {
        readBuf = readBuf.subarray(sepIdx + 4);
        sendParseError();
        continue;
      }
      const bodyLen = Number(lenMatch[1]);
      const frameEnd = sepIdx + 4 + bodyLen;
      if (readBuf.length < frameEnd) return;
      const body = readBuf.subarray(sepIdx + 4, frameEnd).toString("utf8");
      readBuf = readBuf.subarray(frameEnd);
      try {
        void dispatchRpc(JSON.parse(body));
      } catch {
        sendParseError();
      }
    } else {
      const line = firstLine.trim();
      readBuf = readBuf.subarray(nlIdx + 1);
      try {
        void dispatchRpc(JSON.parse(line));
      } catch {
        sendParseError();
      }
    }
  }
}

process.stdin.on("data", (chunk) => {
  readBuf = Buffer.concat([readBuf, chunk]);
  drainBuffer();
});
process.stdin.on("end", () => process.exit(0));
