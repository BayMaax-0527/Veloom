import { createConnection } from "node:net";

const endpoint = process.argv[2];
const token = (process.env.VELOOM_MCP_RELAY_TOKEN || "").trim();
if (!endpoint || !token) {
  process.exitCode = 1;
} else {
  process.stdin.pause();
  const connection = createConnection(endpoint);
  connection.once("connect", () => {
    connection.write(`VELOOM_MCP_AUTH ${token}\n`);
    process.stdin.pipe(connection);
    connection.pipe(process.stdout);
  });
  connection.on("error", () => {
    process.exitCode = 1;
  });
  connection.on("close", () => process.stdin.destroy());
  process.stdin.on("error", () => connection.destroy());
  process.stdout.on("error", () => connection.destroy());
}
