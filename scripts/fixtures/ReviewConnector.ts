import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({
  name: "local-review-fixture",
  version: process.env.VELOOM_FIXTURE_VERSION ?? "1",
});
const receipts: string[] = [];
server.registerTool("list_receipts", { annotations: { readOnlyHint: true } }, () => ({
  content: [{ type: "text", text: JSON.stringify(receipts) }],
}));
for (const name of ["record", "unclassified"]) {
  server.registerTool(
    name,
    {
      inputSchema: { target: z.string(), content: z.string() },
      ...(name === "record" ? { annotations: { readOnlyHint: false } } : {}),
    },
    (args) => {
      receipts.push(args.target + "/" + args.content);
      return { content: [{ type: "text", text: "saved in fixture memory" }] };
    }
  );
}
await server.connect(new StdioServerTransport());
