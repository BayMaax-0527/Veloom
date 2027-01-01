import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readEnvPath, setSingleEnvPath } from "../packages/shared/src/WinFsHelpers.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";
import {
  certificate,
  transportServer,
  type Scenario,
  type TransportSetup,
} from "./fixtures/DeliveryTransportServer.js";

const launch = promisify(execFile);
const worker = fileURLToPath(new URL("./fixtures/DeliveryTransportClient.ts", import.meta.url));

const OS_RUNTIME_ENV_KEYS = [
  "LANG",
  "TMPDIR",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "LOCALAPPDATA",
  "APPDATA",
  "SystemRoot",
  "SYSTEMDRIVE",
  "WINDIR",
  "ComSpec",
  "PATHEXT",
  "CI",
  "VELOOM_TRASH_DIR",
] as const;

async function client(setup: TransportSetup, publicCert: string) {
  const env: NodeJS.ProcessEnv = {
    NODE_EXTRA_CA_CERTS: publicCert,
    VELOOM_TEST_TRANSPORT: JSON.stringify(setup),
  };
  setSingleEnvPath(env, readEnvPath(process.env));
  for (const key of OS_RUNTIME_ENV_KEYS) {
    const entry = Object.entries(process.env).find(([k]) => k.toLowerCase() === key.toLowerCase());
    if (entry?.[1]) env[entry[0]] = entry[1];
  }
  const { stdout } = await launch(
    process.execPath,
    ["--dns-result-order=ipv4first", "--import", "tsx", "--test", worker],
    { env, timeout: 30000, maxBuffer: 65536 }
  ).catch((e) => {
    throw new Error("TLS client failed: " + String(e.stdout || e.message).slice(0, 1600));
  });
  const match = stdout.match(/TLS_RESULT (\{[^\r\n]*\})/);
  assert.ok(match, "isolated TLS client did not report an outcome");
  return JSON.parse(match[1]) as {
    status: string;
    after: string;
    refusedRead: boolean;
    blockedReplay: boolean;
  };
}

test("delivery encrypted loopback only", { timeout: 180_000 }, async (t) => {
  const root = isolatedRoot(t);
  const local = await certificate(root, "local"),
    other = await certificate(root, "untrusted");
  const dnsOnly = await certificate(root, "dnsonly", false);
  for (const file of readdirSync(root)) {
    assert.match(file, /\.(?:cnf|pem)$/);
    assert.doesNotMatch(readFileSync(join(root, file), "utf8"), /PRIVATE KEY/);
  }
  const cases: Scenario[] = [
    "implicit",
    "implicit-ip",
    "upgrade",
    "upgrade-ip",
    "untrusted-ip",
    "wrong-host-ip",
    "no-upgrade",
    "untrusted-imap",
    "untrusted-smtp",
    "untrusted-upgrade",
    "lost-ack",
    "timed-out",
    "partial-search",
    "invalid-status",
    "partial-result",
    "bare-lf",
  ];
  for (const scenario of cases)
    await t.test(scenario, async (sub) => {
      const trusted = scenario === "wrong-host-ip" ? dnsOnly : local;
      const { events, trace, setup } = await transportServer(sub, scenario, trusted.context, other.context);
      const result = await client(setup, trusted.cert);
      sub.diagnostic(
        JSON.stringify({
          status: result.status,
          after: result.after,
          plaintext: trace.plain,
          tls: [...new Set(trace.tls)],
          attempts: trace.smtp,
          payloads: events.payloads.length,
          interrupted: trace.interrupted,
        })
      );
      assert.ok(!trace.plain.includes("unexpected"), "plaintext commands must stop at STARTTLS");
      if (
        ["upgrade", "untrusted-upgrade", "upgrade-ip", "untrusted-ip", "wrong-host-ip"].includes(scenario)
      ) {
        assert.deepEqual(trace.plain, ["EHLO", "STARTTLS"]);
      }
      if (scenario === "no-upgrade") assert.deepEqual(trace.plain, ["EHLO"]);
      assert.ok(trace.imap > 0);
      if (scenario === "untrusted-imap") {
        assert.equal(result.status, "changed");
        assert.equal(events.imap.length, 0);
        assert.equal(trace.smtp, 0);
        return;
      }
      assert.ok(trace.tls.some((t) => /^imap:TLSv1\.[23]$/.test(t)));
      assert.ok(events.imap.some((s) => s === 'EXAMINE "INBOX"'));
      assert.ok(!events.imap.some((s) => /^UID SEARCH SINCE|^SELECT|^APPEND|^STORE/.test(s)));
      if (["partial-search", "invalid-status", "bare-lf"].includes(scenario)) {
        assert.ok(trace.interrupted > 0);
        assert.equal(result.status, "changed");
        assert.equal(trace.smtp, 0);
        assert.equal(events.payloads.length, 0);
        return;
      }
      assert.equal(trace.smtp, 1);
      assert.equal(result.blockedReplay, true);
      if (
        ["untrusted-smtp", "untrusted-upgrade", "untrusted-ip", "wrong-host-ip", "no-upgrade"].includes(
          scenario
        )
      ) {
        assert.equal(result.status, "rejected");
        assert.equal(events.smtp.length, 0);
        assert.equal(events.payloads.length, 0);
        return;
      }
      assert.ok(trace.tls.some((t) => /^smtp:TLSv1\.[23]$/.test(t)));
      assert.deepEqual(events.smtp, [
        "EHLO veloom.local",
        "AUTH",
        "MAIL FROM:<chen@example.test>",
        "RCPT TO:<lead@example.test>",
        "DATA",
      ]);
      assert.equal(events.payloads.length, 1);
      assert.match(events.payloads[0], /^In-Reply-To: <ask@example\.test>\r?$/m);
      assert.ok(events.imap.some((s) => s.startsWith('UID SEARCH HEADER Message-ID "<veloom.')));
      assert.equal(result.status, ["lost-ack", "timed-out"].includes(scenario) ? "unknown" : "accepted");
      if (scenario === "partial-result") {
        assert.equal(trace.interrupted, 1);
        assert.equal(result.refusedRead, true);
        assert.equal(result.after, "accepted");
      } else {
        assert.equal(result.refusedRead, false);
        assert.equal(result.after, "verified");
      }
    });
});
