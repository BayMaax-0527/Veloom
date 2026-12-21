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

async function handleToolCall(name, args = {}) {
  if (name === "veloom_chart_catalog") {
    const requested = typeof args.type === "string" ? args.type.trim().toLowerCase() : "";
    const matched = requested ? CATALOG.filter((c) => c.type === requested) : CATALOG;
    const example = {
      title: "季度营收与同比增长趋势",
      subtitle: "单位：百万元 / %",
      sourceNote: "经营分析报表",
      definition: {
        type: requested && CHART_TYPES.includes(requested) ? requested : "combo",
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

function drainBuffer() {
  while (readBuf.length > 0) {
    const headStr = readBuf.subarray(0, Math.min(64, readBuf.length)).toString("utf8");
    if (/^Content-Length:/i.test(headStr)) {
      useHeaderFraming = true;
      const sepIdx = readBuf.indexOf("\r\n\r\n");
      if (sepIdx < 0) return;
      const header = readBuf.subarray(0, sepIdx).toString("utf8");
      const lenMatch = /Content-Length:\s*(\d+)/i.exec(header);
      if (!lenMatch) { readBuf = readBuf.subarray(sepIdx + 4); continue; }
      const bodyLen = Number(lenMatch[1]);
      const frameEnd = sepIdx + 4 + bodyLen;
      if (readBuf.length < frameEnd) return;
      const body = readBuf.subarray(sepIdx + 4, frameEnd).toString("utf8");
      readBuf = readBuf.subarray(frameEnd);
      try { void dispatchRpc(JSON.parse(body)); } catch { sendParseError(); }
    } else {
      const nlIdx = readBuf.indexOf(0x0a);
      if (nlIdx < 0) return;
      const line = readBuf.subarray(0, nlIdx).toString("utf8").trim();
      readBuf = readBuf.subarray(nlIdx + 1);
      if (!line) continue;
      try { void dispatchRpc(JSON.parse(line)); } catch { sendParseError(); }
    }
  }
}

process.stdin.on("data", (chunk) => {
  readBuf = Buffer.concat([readBuf, chunk]);
  drainBuffer();
});
process.stdin.on("end", () => process.exit(0));
