import { spawnSync } from "node:child_process";
import { generateKeyPairSync, X509Certificate } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { createSecureContext, TLSSocket, type SecureContext } from "node:tls";
import { moveToSystemTrash } from "../../packages/shared/src/SafeTrash.js";
import { deliveryServices } from "./DeliveryServices.js";

export type Scenario =
  | "implicit"
  | "implicit-ip"
  | "upgrade"
  | "upgrade-ip"
  | "untrusted-ip"
  | "wrong-host-ip"
  | "no-upgrade"
  | "untrusted-imap"
  | "untrusted-smtp"
  | "untrusted-upgrade"
  | "lost-ack"
  | "timed-out"
  | "partial-search"
  | "invalid-status"
  | "partial-result"
  | "bare-lf";
export interface TransportSetup {
  scenario: Scenario;
  imap: number;
  smtp: number;
}

// The isolated client process temporarily trusts only the public fixture certificate in addition
// to its normal roots. The ephemeral private key file is mode 0600, wiped and trashed immediately.
export async function certificate(root: string, name: string, includeIp = true) {
  const configuration = join(root, name + ".cnf"),
    cert = join(root, name + ".pem"),
    keyFile = join(root, name + ".key.tmp");
  writeFileSync(
    configuration,
    [
      "[req]",
      "distinguished_name=dn",
      "prompt=no",
      "x509_extensions=leaf",
      "[dn]",
      "CN=localhost",
      "[leaf]",
      "basicConstraints=critical,CA:FALSE",
      "extendedKeyUsage=serverAuth",
      "keyUsage=critical,digitalSignature",
      "subjectAltName=DNS:localhost" + (includeIp ? ",IP:127.0.0.1" : ""),
    ].join("\n") + "\n",
    { mode: 0o600, flag: "wx" }
  );
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const key = Buffer.from(privateKey.export({ type: "pkcs8", format: "pem" }));
  try {
    writeFileSync(keyFile, key, { mode: 0o600, flag: "wx" });
    const output = spawnSync(
      "openssl",
      ["req", "-new", "-x509", "-days", "1", "-sha256", "-key", keyFile, "-config", configuration],
      { cwd: root, timeout: 10000 }
    );
    if (output.status !== 0) {
      throw new Error(
        `无法生成临时回环证书，请检查 OpenSSL: ${Buffer.from(output.stderr ?? "")
          .toString("utf8")
          .trim()}`
      );
    }
    const leaf = new X509Certificate(output.stdout);
    if (!leaf.checkHost("localhost") || !leaf.checkPrivateKey(privateKey)) throw new Error("回环证书不匹配");
    writeFileSync(cert, leaf.toString(), { mode: 0o600, flag: "wx" });
    return { cert, context: createSecureContext({ cert: leaf.toString(), key }) };
  } finally {
    if (existsSync(keyFile)) {
      try {
        writeFileSync(keyFile, Buffer.alloc(key.length), { mode: 0o600 });
        await moveToSystemTrash(keyFile);
      } catch {
        // best-effort cleanup inside test tempdir
      }
    }
    key.fill(0);
  }
}

async function endpoint(t: TestContext, accept: (client: Socket, track: (s: Socket) => void) => void) {
  const sockets = new Set<Socket>();
  function track(s: Socket) {
    sockets.add(s);
    s.setNoDelay(true);
    s.on("close", () => sockets.delete(s));
    s.on("error", () => s.destroy());
  }
  const server = createServer((client) => {
    track(client);
    accept(client, track);
  });
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", done);
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((done) => server.close(() => done()));
  });
  return (server.address() as AddressInfo).port;
}

export async function transportServer(
  t: TestContext,
  scenario: Scenario,
  trusted: SecureContext,
  untrusted: SecureContext
) {
  const { account, events } = await deliveryServices(t, []);
  const trace = { plain: [] as string[], imap: 0, smtp: 0, interrupted: 0, tls: [] as string[] };
  const upgrade = [
    "upgrade",
    "upgrade-ip",
    "untrusted-ip",
    "wrong-host-ip",
    "no-upgrade",
    "untrusted-upgrade",
  ].includes(scenario);
  if (scenario === "lost-ack") events.response = "250 truncated reply";
  function tlsProxy(client: Socket, track: (s: Socket) => void, type: "imap" | "smtp") {
    const imap = type === "imap";
    const reject = imap
      ? scenario === "untrusted-imap"
      : ["untrusted-smtp", "untrusted-upgrade", "untrusted-ip"].includes(scenario);
    const socket = new TLSSocket(client, { isServer: true, secureContext: reject ? untrusted : trusted });
    track(socket);
    socket.once("secure", () => {
      trace.tls.push(type + ":" + socket.getProtocol());
      const local = connect({ host: "127.0.0.1", port: imap ? account.imapPort : account.smtpPort });
      track(local);
      socket.once("close", () => local.destroy());
      let skipGreeting = !imap && upgrade;
      let greeting = "";
      local.on("data", (data: Buffer) => {
        if (skipGreeting) {
          greeting += data.toString();
          if (!greeting.includes("\r\n")) return;
          data = Buffer.from(greeting.slice(greeting.indexOf("\r\n") + 2));
          skipGreeting = false;
        }
        if (!imap && scenario === "timed-out" && events.payloads.length > 0) return;
        if (data.length && !socket.destroyed) socket.write(data);
      });
      local.once("close", () => {
        if (!socket.destroyed && !(scenario === "timed-out" && !imap)) socket.end();
      });
      if (!imap) {
        socket.pipe(local);
        return;
      }
      // Only the selected tagged completion is damaged. The preceding SEARCH
      // response or returned message and its declared byte count stay intact.
      let pending = "",
        verification = false;
      socket.on("data", (bytes: Buffer) => {
        pending += bytes.toString("utf8");
        while (pending.includes("\r\n")) {
          const [line] = pending.split("\r\n");
          pending = pending.slice(line.length + 2);
          const [tag] = line.split(" ");
          if (line.includes("UID SEARCH HEADER Message-ID ")) verification = true;
          if (
            line.includes("UID SEARCH HEADER In-Reply-To ") &&
            ["partial-search", "invalid-status", "bare-lf"].includes(scenario)
          ) {
            trace.interrupted++;
            const ending =
              scenario === "partial-search"
                ? "OK"
                : scenario === "bare-lf"
                  ? "OK done\n"
                  : "OKAY not a valid status\r\n";
            socket.end("* SEARCH\r\n" + tag + " " + ending);
            return;
          }
          if (verification && line.includes("UID FETCH 1 ") && scenario === "partial-result") {
            trace.interrupted++;
            const raw = events.sent[0];
            socket.end(
              "* 1 FETCH (UID 1 BODY[] {" + Buffer.byteLength(raw) + "}\r\n" + raw + ")\r\n" + tag + " OK"
            );
            return;
          }
          local.write(line + "\r\n");
        }
      });
    });
  }

  const imap = await endpoint(t, (client, track) => {
    trace.imap++;
    tlsProxy(client, track, "imap");
  });
  const smtp = await endpoint(t, (client, track) => {
    trace.smtp++;
    if (!upgrade) return tlsProxy(client, track, "smtp");
    let pending = "";
    const clearText = (bytes: Buffer) => {
      pending += bytes.toString("utf8");
      while (pending.includes("\r\n")) {
        const [line] = pending.split("\r\n");
        pending = pending.slice(line.length + 2);
        const verb = line.split(" ")[0];
        trace.plain.push(["EHLO", "STARTTLS", "AUTH"].includes(verb) ? verb : "unexpected");
        if (line === "EHLO veloom.local") {
          client.write(
            scenario === "no-upgrade" ? "250 AUTH PLAIN\r\n" : "250-STARTTLS\r\n250 AUTH PLAIN\r\n"
          );
        } else if (line === "STARTTLS" && scenario !== "no-upgrade") {
          client.off("data", clearText);
          client.write("220 start TLS\r\n");
          tlsProxy(client, track, "smtp");
          return;
        } else {
          client.end("550 refused\r\n");
          return;
        }
      }
    };
    client.on("data", clearText);
    client.write("220 loopback\r\n");
  });
  return { trace, events, setup: { scenario, imap, smtp } };
}
