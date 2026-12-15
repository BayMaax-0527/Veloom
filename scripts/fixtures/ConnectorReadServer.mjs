// Deterministic stdio fixture. It has no dependencies, network calls or file writes.
import { createInterface } from "node:readline";

const tool = {
  name: "records.list",
  annotations: { readOnlyHint: true, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: {
      from: { type: "string", format: "date-time" },
      until: { type: "string", format: "date-time" },
      cursor: { type: "string" },
      metadataOnly: { type: "boolean" },
    },
    required: ["from", "until"],
    additionalProperties: false,
  },
  _meta: { "io.veloom/read": { account: "fixture-user", metadataOnly: true } },
};

const at = process.env.VELOOM_FIXTURE_AT ?? "2026-12-07T08:00:00.000Z";
function call({ name, arguments: args }) {
  if (name !== tool.name || !args || !args.from || !args.until) return { isError: true, content: [] };
  const row = { id: "roster", updatedAt: at, version: "1" };
  const inRange = Date.parse(args.from) <= Date.parse(at) && Date.parse(at) <= Date.parse(args.until);
  const record = args.metadataOnly
    ? row
    : {
        ...row,
        title: "名单复核",
        actor: "周南",
        text: "运营组 2026年四季度 人才盘点。已核对名册，正式12人，另有候补3人。",
      };
  const items = inRange ? [record] : [];
  return { content: [], structuredContent: { account: "fixture-user", items, hasMore: false } };
}
const messages = createInterface({ input: process.stdin });
for await (const line of messages) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const reply = { jsonrpc: "2.0", id };
  if (method === "initialize") {
    reply.result = {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "connector-fixture", version: "1.0.0" },
    };
  } else if (method === "tools/list") reply.result = { tools: [tool] };
  else if (method === "tools/call") reply.result = call(params);
  else if (method === "ping") reply.result = {};
  else reply.error = { code: -32601, message: "Method not found" };
  process.stdout.write(JSON.stringify(reply) + "\n");
}
