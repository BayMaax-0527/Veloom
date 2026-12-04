import { createConnection } from "node:net";

const connection = createConnection(process.argv[2]);
process.stdin.pipe(connection);
connection.pipe(process.stdout);
connection.on("error", () => { process.exitCode = 1; });
connection.on("close", () => process.stdin.destroy());
process.stdout.on("error", () => connection.destroy());
