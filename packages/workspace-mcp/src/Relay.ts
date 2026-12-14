import { createConnection } from "node:net";

const endpoint = process.argv[2];
if (!endpoint) {
  process.exitCode = 1;
} else {
  const connection = createConnection(endpoint);
  process.stdin.pipe(connection);
  connection.pipe(process.stdout);
  connection.on("error", () => {
    process.exitCode = 1;
  });
  connection.on("close", () => process.stdin.destroy());
  process.stdin.on("error", () => connection.destroy());
  process.stdout.on("error", () => connection.destroy());
}
