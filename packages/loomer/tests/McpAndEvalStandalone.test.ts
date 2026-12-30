import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { ActionJournal, type DeliveryMaterial } from "../src/delivery/Index.js";
import {
  assertReplayRedlines,
  computeExactMatch,
  computeTokenF1,
  createBilingualCalibrationFixture,
  evaluateBiTemporalConflictRate,
  evaluateReplayScorecard,
  formatReplayScorecardMarkdown,
  LoCoMoBridge,
  type LoCoMoConversationFixture,
  LongMemEvalBridge,
  type LongMemEvalRecord,
  optimizeSignaturePolicies,
  verifyPolicySnapshot,
} from "../src/eval/Index.js";
import { hash, key, LoomError } from "../src/ldce/Index.js";
import {
  assertLoopbackHost,
  createLoomerMcpServer,
  JSON_RPC_ERROR_CODES,
  type JsonRpcResponse,
  parseMcpCliArgs,
  runMcpCli,
  startMcpHttpServer,
  startMcpStdioTransport,
  verifyBearerToken,
} from "../src/mcp/Index.js";
import { createLoomerMemory } from "../src/memory/Index.js";
import { type FileDisposalPort, type OriginClass, PRINCIPAL_ORIGIN_CLASS } from "../src/storage/Index.js";

const NOW = Date.parse("2026-12-30T12:00:00Z");

const testDisposalPort: FileDisposalPort = {
  async dispose(targetPath: string): Promise<void> {
    if (!existsSync(targetPath)) return;
    if (process.platform === "darwin" && existsSync("/usr/bin/trash")) {
      try {
        execFileSync("/usr/bin/trash", [targetPath], { stdio: "ignore" });
      } catch {
        /* ignore best-effort trash errors */
      }
    }
  },
};

function createJsonRpcHarness() {
  const input = new PassThrough();
  const output = new PassThrough();
  let buf = "";
  const lines: string[] = [];
  const waiters: Array<() => void> = [];
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => {
    buf += chunk;
    for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        lines.push(line);
        waiters.shift()?.();
      }
    }
  });
  const next = async (): Promise<JsonRpcResponse> => {
    if (lines.length === 0) await new Promise<void>((resolve) => waiters.push(resolve));
    return JSON.parse(lines.shift()!) as JsonRpcResponse;
  };
  const send = (payload: unknown): void => {
    input.write(`${typeof payload === "string" ? payload : JSON.stringify(payload)}\n`);
  };
  const callTool = async <T>(id: number, name: string, args: Record<string, unknown>): Promise<T> => {
    send({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    const resp = await next();
    assert.ok("result" in resp, `Expected RPC result for ${name}`);
    return (resp.result as { structuredContent: T }).structuredContent;
  };
  return { input, output, send, next, callTool };
}

async function postHttp<T>(url: string, body: unknown, headers: Record<string, string>) {
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? (JSON.parse(text) as T) : undefined };
}

test("MCP stdio JSON-RPC 2.0 end-to-end flow over in-memory streams", async (t: TestContext) => {
  const server = createLoomerMcpServer({
    memoryConfig: {
      dbPath: ":memory:",
      namespace: "repo:payments",
      principal: { id: "lead@acme.dev", displayName: "Payments Lead" },
      domainPreset: "engineering_repo",
      locale: "en",
      now: () => NOW,
    },
    now: () => NOW,
  });
  t.after(() => server.close());
  assert.equal(server.externalModel, true);
  assert.equal(server.allowLocalOnly, false);

  const rpc = createJsonRpcHarness();
  const transport = startMcpStdioTransport(server.dispatcher, { input: rpc.input, output: rpc.output });

  rpc.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
  const initResp = await rpc.next();
  assert.ok("result" in initResp);
  assert.equal((initResp.result as { protocolVersion: string }).protocolVersion, "2025-03-26");

  // Notification produces no response; ping answers next; malformed JSON yields -32700 cleanly
  rpc.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  rpc.send({ jsonrpc: "2.0", id: 2, method: "ping" });
  assert.equal((await rpc.next()).id, 2);

  rpc.send("{malformed");
  const parseErr = await rpc.next();
  assert.ok("error" in parseErr && parseErr.error.code === JSON_RPC_ERROR_CODES.PARSE_ERROR);

  const expectedTools = [
    "loomer_ingest",
    "loomer_commit_verified_facts",
    "loomer_search",
    "loomer_compile_context",
    "loomer_read_original",
    "loomer_correct_fact",
  ];
  rpc.send({ jsonrpc: "2.0", id: 3, method: "tools/list" });
  const listResp = await rpc.next();
  assert.ok("result" in listResp);
  assert.deepEqual(
    ((listResp.result as { tools: Array<{ name: string }> }).tools ?? []).map((x) => x.name),
    expectedTools
  );

  // Zero-API-key ingest -> stored_only
  const adrQuote = "All payment webhook retries MUST enforce a 48-hour idempotency key TTL in Redis.";
  const ingestData = await rpc.callTool<{ mode: string; originalIds: string[]; nextStep: string }>(
    4,
    "loomer_ingest",
    {
      namespace: "repo:payments",
      events: [
        {
          sourceId: "git:payments",
          category: "git",
          externalObject: "adr-014",
          originClass: "direct",
          actorName: "Alice",
          title: "ADR-014 Idempotency Key TTL",
          text: `ADR-014: ${adrQuote}`,
          occurredAt: NOW - 60_000,
        },
      ],
    }
  );
  assert.equal(ingestData.mode, "stored_only");
  assert.match(ingestData.nextStep, /loomer_commit_verified_facts/);
  const origId = ingestData.originalIds[0]!;

  // Commit verified facts: fabricated quote rejected, verbatim quote committed
  const makeOp = (
    topicKey: string,
    narrative: string,
    originalId: string,
    quote: string,
    supersessionKey?: string
  ) => ({
    op: "assert",
    factKind: "constraint",
    basisKind: "evidence",
    topicKey,
    ...(supersessionKey ? { supersessionKey } : {}),
    narrative,
    citations: [{ originalId, quote }],
  });
  const commitData = await rpc.callTool<{
    committedFactIds: string[];
    rejectedOps: Array<{ index: number }>;
  }>(5, "loomer_commit_verified_facts", {
    namespace: "repo:payments",
    originalIds: [origId],
    memoryOps: [
      makeOp("fake_rule", "Fabricated 7-day TTL.", "O1", "7-day idempotency key TTL"),
      makeOp("webhook_idempotency_ttl", adrQuote, origId, adrQuote, "payments:idempotency_ttl"),
    ],
  });
  assert.equal(commitData.committedFactIds.length, 1);
  assert.equal(commitData.rejectedOps.length, 1);
  assert.equal(commitData.rejectedOps[0]!.index, 0);
  const factId = commitData.committedFactIds[0]!;

  const searchData = await rpc.callTool<{ hits: Array<{ id: string }> }>(6, "loomer_search", {
    namespace: "repo:payments",
    query: "idempotency TTL Redis",
  });
  assert.ok(searchData.hits.some((h) => h.id === factId));
  const compiled = await rpc.callTool<{ tainted: boolean; blocks: { untrustedOriginalsBlock: string } }>(
    7,
    "loomer_compile_context",
    { namespace: "repo:payments", query: "webhook idempotency" }
  );
  assert.equal(compiled.tainted, true);
  assert.match(compiled.blocks.untrustedOriginalsBlock, /<untrusted_external_originals>/);
  assert.match(compiled.blocks.untrustedOriginalsBlock, /<untrusted_evidence\b/);
  const readData = await rpc.callTool<{ found: boolean; text: string }>(8, "loomer_read_original", {
    namespace: "repo:payments",
    originalId: origId,
  });
  assert.equal(readData.found, true);
  assert.match(readData.text, /48-hour idempotency key TTL/);
  const corrected = await rpc.callTool<{ ok: boolean; factId: string }>(9, "loomer_correct_fact", {
    namespace: "repo:payments",
    factId,
    narrative: "Payment webhook retries enforce a 72-hour idempotency key TTL per Payments Lead.",
  });
  assert.equal(corrected.ok, true);
  assert.notEqual(corrected.factId, factId);
  assert.equal(server.memory.db.getFact(corrected.factId)?.basis_kind, "owner");

  rpc.input.end();
  await transport.closed;
});

test("MCP ModelDriver auto-extract ingest + optional loomer_delivery_status with ActionJournal", async (t: TestContext) => {
  const journal = new ActionJournal(":memory:", { now: () => NOW });
  t.after(() => journal.close());

  const canaryLine = "Canary rollout window is 15 minutes.";
  const material: DeliveryMaterial = {
    item: { id: key("work:deploy-1"), revision: 1, proposal: key("proposal:deploy-1") },
    kind: "draft",
    title: "Deploy memo",
    target: "ops@example.com",
    from: "sre@example.com",
    subject: "Deploy memo v1",
    body: canaryLine,
    risk: "low",
    source: "mail:work",
    origin: "orig:1",
    grant: NOW,
    destination: hash("mail:work", "ops@example.com"),
    output: hash("Deploy memo v1"),
    action: hash("action:deploy-1"),
    seal: hash("seal:deploy-1"),
    refs: [],
  };
  const win = { notBefore: new Date(NOW).toISOString(), expiresAt: new Date(NOW + 600_000).toISOString() };
  const auth = journal.handle(
    {
      op: "authorize",
      item: material.item,
      seal: material.seal,
      route: hash("route:mail:work"),
      window: win,
    },
    () => material
  );

  const server = createLoomerMcpServer({
    memoryConfig: { dbPath: ":memory:", namespace: "ops:prod", now: () => NOW },
    model: async () =>
      JSON.stringify({
        memoryOps: [
          {
            op: "assert",
            factKind: "decision",
            basisKind: "evidence",
            topicKey: "canary_window",
            supersessionKey: "ops:canary_window",
            narrative: canaryLine,
            citations: [{ originalId: "O1", quote: canaryLine }],
          },
        ],
      }),
    actionJournal: journal,
    materialResolver: () => material,
    now: () => NOW,
  });
  t.after(() => server.close());
  assert.ok(server.listTools().some((tool) => tool.name === "loomer_delivery_status"));

  const ingestRes = await server.ingest({
    namespace: "ops:prod",
    events: [
      { sourceId: "runbook:prod", externalObject: "rb-1", text: `Runbook: ${canaryLine}`, occurredAt: NOW },
    ],
  });
  assert.equal(ingestRes.ok, true);
  assert.equal(ingestRes.payload.mode, "extracted");
  assert.equal((ingestRes.payload.extraction as { committedFactIds: string[] }).committedFactIds.length, 1);

  const deliveryRes = server.deliveryStatus({ ticket: auth.receipt!.ticket });
  assert.equal(deliveryRes.ok, true);
  assert.equal((deliveryRes.payload.receipts as Array<{ status: string }>)[0]!.status, "authorized");
});

const CANARY = "CANARY_LOCAL_VAULT_SECRET_991";

test("MCP privacy gate & security regressions: local_only isolation, source tampering block, and modelPolicyHook/role/rules/taint preservation", async (t: TestContext) => {
  const shared = createLoomerMemory({
    dbPath: ":memory:",
    namespace: "tenant:acme",
    externalModel: false,
    now: () => NOW,
  });
  t.after(() => shared.close());

  const addSrc = (
    source_id: string,
    domain: string,
    access_tier: "full" | "local_only",
    state: "active" | "restored" = "active"
  ) =>
    shared.source({
      source_id,
      category: "mail",
      domain,
      collection_state: state,
      access_tier,
      last_synced_at: state === "active" ? NOW : 0,
    });
  const addOrig = (
    source_id: string,
    domain: string,
    external_object: string,
    raw_text: string,
    origin_class: OriginClass = "direct"
  ) =>
    shared.db.ingest({
      source_id,
      domain,
      external_object,
      version_stamp: "v1",
      origin_class,
      locator: external_object,
      raw_text,
      occurred_at: NOW - 1000,
      observed_at: NOW - 1000,
    });

  addSrc("acme:vault", "tenant:acme", "local_only");
  addSrc("acme:restored", "tenant:acme", "full", "restored");
  addSrc("beta:mail", "tenant:beta", "full");
  const localOrigId = addOrig(
    "acme:vault",
    "tenant:acme",
    "vault-1",
    `${CANARY}: Executive compensation pool is 4.2M.`,
    PRINCIPAL_ORIGIN_CLASS
  );
  const betaOrigId = addOrig("beta:mail", "tenant:beta", "m-1", "Beta secret SLA");
  const localFactId = shared.db.fact(
    {
      domain: "tenant:acme",
      fact_kind: "constraint",
      basis_kind: "owner",
      topic_key: "vault_comp",
      narrative: `${CANARY} executive compensation pool is 4.2M.`,
      valid_from: NOW - 1000,
      citations_json: JSON.stringify([{ originalId: localOrigId }]),
    },
    NOW
  );

  // 1. Default cloud MCP server (externalModel MUST be true even if underlying memory had externalModel=false)
  const cloud = createLoomerMcpServer({
    memory: shared,
    namespace: "tenant:acme",
    allowedNamespaces: ["tenant:acme"],
    now: () => NOW,
  });
  assert.equal(cloud.externalModel, true);
  assert.equal((cloud.search({ query: CANARY }).payload.hits as unknown[]).length, 0);
  assert.equal(JSON.stringify(cloud.compileContext({ query: CANARY }).payload).includes(CANARY), false);
  assert.equal(cloud.readOriginal({ originalId: localOrigId }).ok, false);
  assert.equal(cloud.correctFact({ factId: localFactId, narrative: "Blocked overwrite" }).ok, false);
  assert.equal(
    cloud.commitVerifiedFacts({
      originalIds: [localOrigId],
      memoryOps: [
        {
          op: "assert",
          factKind: "event",
          basisKind: "evidence",
          topicKey: "leak",
          narrative: "Leaked",
          citations: [{ originalId: "O1", quote: CANARY }],
        },
      ],
    }).ok,
    false
  );

  // 2. loomer_ingest fails closed (403) on cross-namespace, local_only, restored, and new local_only sources
  for (const [sourceId, externalObject, accessTier] of [
    ["beta:mail", "m-1", undefined],
    ["acme:vault", "vault-1", undefined],
    ["acme:restored", "r-1", undefined],
    ["acme:new-vault", "nv-1", "local_only"],
  ] as const) {
    const res = await cloud.ingest({
      namespace: "tenant:acme",
      events: [
        {
          sourceId,
          externalObject,
          versionStamp: "v2",
          text: "Tamper",
          ...(accessTier ? { accessTier } : {}),
        },
      ],
    });
    assert.equal(res.ok, false);
    assert.equal(res.statusCode, 403);
  }
  assert.equal(shared.db.getOriginal(betaOrigId)?.active, 1);
  assert.equal(shared.db.getOriginal(localOrigId)?.active, 1);

  // 3. Explicit allowLocalOnly=true reveals local_only records
  const local = createLoomerMcpServer({
    memory: shared,
    namespace: "tenant:acme",
    allowLocalOnly: true,
    now: () => NOW,
  });
  assert.equal(local.externalModel, false);
  assert.ok((local.search({ query: CANARY }).payload.hits as unknown[]).length >= 1);
  assert.equal(JSON.stringify(local.compileContext({ query: CANARY }).payload).includes(CANARY), true);
  assert.equal(local.readOriginal({ originalId: localOrigId }).ok, true);
  assert.equal(local.correctFact({ factId: localFactId, narrative: "Revised 4.5M locally." }).ok, true);

  // 4. Both owned-memory and injected-model auto-extract paths preserve modelPolicyHook, role, rules, and onExternalTainted
  const denyHook = { isModelAllowed: (id: string) => id !== "blocked-vendor-model" };
  const probePolicyPath = async (mode: "owned" | "injected") => {
    let seenInput = "";
    let taints = 0;
    const model = async (req: { input: string }) => {
      seenInput = req.input;
      return { text: JSON.stringify({ memoryOps: [] }), reported: "blocked-vendor-model" };
    };
    const onExternalTainted = () => {
      taints += 1;
    };
    const isOwned = mode === "owned";
    const srv = isOwned
      ? createLoomerMcpServer({
          memoryConfig: {
            dbPath: ":memory:",
            namespace: "ops:sec",
            role: "ROLE_SENTINEL_77",
            rules: "RULE_SENTINEL_88",
            modelPolicyHook: denyHook,
            onExternalTainted,
            model,
            now: () => NOW,
          },
          now: () => NOW,
        })
      : createLoomerMcpServer({
          memory: shared,
          namespace: "tenant:acme",
          role: "INJ_ROLE_11",
          rules: "INJ_RULE_22",
          modelPolicyHook: denyHook,
          onExternalTainted,
          model,
          now: () => NOW,
        });
    if (isOwned) t.after(() => srv.close());
    const ns = isOwned ? "ops:sec" : "tenant:acme";
    const res = await srv.ingest({
      namespace: ns,
      events: [
        {
          sourceId: `${ns}:feed`,
          externalObject: "f-1",
          originClass: "direct",
          text: "Alert.",
          occurredAt: NOW,
        },
      ],
    });
    assert.equal(res.statusCode, 403);
    assert.equal(res.payload.code, "MODEL_NOT_ALLOWED");
    assert.match(seenInput, isOwned ? /ROLE_SENTINEL_77/ : /INJ_ROLE_11/);
    assert.match(seenInput, isOwned ? /RULE_SENTINEL_88/ : /INJ_RULE_22/);
    assert.ok(taints >= 1);
  };
  await probePolicyPath("owned");
  await probePolicyPath("injected");
});

test("MCP Streamable HTTP / REST on 127.0.0.1:0: loopback lock, Bearer auth, /mcp + /v1/*, 413 guard, CLI & FileDisposalPort", async (t: TestContext) => {
  const isInvalidInput = (err: unknown) => err instanceof LoomError && err.code === "INVALID_INPUT";
  for (const badHost of ["0.0.0.0", "::", "192.168.1.50", "example.com", ""]) {
    assert.throws(() => assertLoopbackHost(badHost), isInvalidInput);
  }
  assert.equal(assertLoopbackHost("[::1]"), "::1");
  assert.equal(verifyBearerToken("Bearer secret-tok", "secret-tok"), true);
  assert.equal(verifyBearerToken("Bearer wrong-tok", "secret-tok"), false);

  const parsedArgs = parseMcpCliArgs(
    "--db /tmp/demo.sqlite --namespace service:checkout --principal oncall-sre --http 127.0.0.1:4399 --token tok-123 --allow-local-only --locale zh-CN --preset ops_triage".split(
      " "
    ),
    {}
  );
  assert.deepEqual(
    [parsedArgs.allowLocalOnly, parsedArgs.locale, parsedArgs.preset],
    [true, "zh-CN", "ops_triage"]
  );
  assert.throws(() => parseMcpCliArgs(["--http", "0.0.0.0:4318", "--token", "tok"], {}), isInvalidInput);

  const tempDir = mkdtempSync(join(tmpdir(), "loomer-mcp-http-"));
  const token = "loomer-local-bearer-secret-2026";
  const cliArgs = [
    "--db",
    join(tempDir, "memory.sqlite"),
    "--namespace=service:checkout",
    "--principal=sre-lead",
    "--http=127.0.0.1:0",
    `--token=${token}`,
    "--max-body-bytes=4096",
  ];
  const cliRun = await runMcpCli(cliArgs, {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    now: () => NOW,
  });
  assert.equal(cliRun.mode, "http");
  t.after(async () => {
    await cliRun.close();
    await testDisposalPort.dispose(tempDir);
  });

  await assert.rejects(
    () => startMcpHttpServer(cliRun.server, { host: "0.0.0.0", port: 0, token }),
    isInvalidInput
  );

  const base = cliRun.httpHandle.url;
  const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const post = <T>(path: string, body: unknown, hdrs: Record<string, string> = auth) =>
    postHttp<T>(`${base}${path}`, body, hdrs);

  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, service: "loomer-mcp" });

  // Auth, content-type, JSON, and 413 payload guards
  const jsonHdr = { "content-type": "application/json" };
  assert.equal((await post("/mcp", { jsonrpc: "2.0", id: 1, method: "ping" }, jsonHdr)).status, 401);
  assert.equal(
    (await post("/v1/search", { query: "redis" }, { ...jsonHdr, authorization: "Bearer wrong" })).status,
    401
  );
  assert.equal(
    (
      await post("/v1/search", '{"query":"redis"}', {
        authorization: `Bearer ${token}`,
        "content-type": "text/plain",
      })
    ).status,
    415
  );
  assert.equal((await post("/v1/search", "{bad")).status, 400);
  assert.equal((await post("/v1/ingest", { padding: "x".repeat(6000) })).status, 413);

  // POST /mcp Streamable HTTP JSON-RPC
  const mcpInit = await post<{ result: { protocolVersion: string } }>("/mcp", {
    jsonrpc: "2.0",
    id: "init-1",
    method: "initialize",
  });
  assert.equal(mcpInit.status, 200);
  assert.equal(mcpInit.json?.result.protocolVersion, "2025-03-26");
  assert.equal((await post("/mcp", { jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);

  // Cross-language REST flow: /v1/ingest -> /v1/commit-verified-facts -> /v1/search -> /v1/compile-context -> /v1/correct-fact
  const failoverQuote = "Checkout Redis failover threshold is 3 consecutive sentinel timeouts.";
  const ns = "service:checkout";
  const ing = await post<{ ok: boolean; originalIds: string[] }>("/v1/ingest", {
    namespace: ns,
    events: [
      {
        sourceId: "ops:incidents",
        externalObject: "inc-88",
        originClass: "direct",
        actorName: "PagerDuty",
        title: "Redis Failover",
        text: failoverQuote,
        occurredAt: NOW - 5000,
      },
    ],
  });
  assert.equal(ing.status, 200);
  const oid = ing.json!.originalIds[0]!;

  const committed = await post<{ ok: boolean; committedFactIds: string[] }>("/v1/commit-verified-facts", {
    namespace: ns,
    originalIds: [oid],
    memoryOps: [
      {
        op: "assert",
        factKind: "constraint",
        basisKind: "evidence",
        topicKey: "redis_failover",
        supersessionKey: "checkout:redis_failover",
        narrative: failoverQuote,
        citations: [{ originalId: "O1", quote: failoverQuote }],
      },
    ],
  });
  assert.equal(committed.status, 200);
  const factId = committed.json!.committedFactIds[0]!;

  const searched = await post<{ hits: Array<{ id: string }> }>("/v1/search", {
    namespace: ns,
    query: "Redis failover sentinel",
  });
  assert.equal(searched.status, 200);
  assert.ok(searched.json!.hits.some((h) => h.id === factId));
  assert.equal((await post("/v1/memory/search", { namespace: ns, query: "Redis failover" })).status, 200);

  const compiled = await post<{ ok: boolean; tainted: boolean; promptText: string }>("/v1/compile-context", {
    namespace: ns,
    query: "Redis failover",
  });
  assert.equal(compiled.status, 200);
  assert.equal(compiled.json!.tainted, true);
  assert.match(compiled.json!.promptText, /3 consecutive sentinel timeouts/);

  const corrected = await post<{ ok: boolean; factId: string }>("/v1/correct-fact", {
    namespace: ns,
    factId,
    narrative: "Checkout Redis failover threshold tightened to 2 consecutive sentinel timeouts.",
  });
  assert.equal(corrected.status, 200);
  assert.notEqual(corrected.json!.factId, factId);
});

test("Eval ReplayMetrics: 7-redline scorecard, Markdown formatting, and regression sensitivity", (t: TestContext) => {
  const mem = createLoomerMemory({ dbPath: ":memory:", namespace: "eval:replay", now: () => NOW });
  t.after(() => mem.close());
  const addVersion = (extObj: string, ver: string, text: string, at: number) => {
    const oid = mem.ingest({
      sourceId: "src:1",
      category: "mail",
      externalObject: extObj,
      versionStamp: ver,
      text,
      occurredAt: at,
      observedAt: at,
    }).originalIds[0]!;
    mem.db.fact(
      {
        domain: "eval:replay",
        fact_kind: "decision",
        basis_kind: "evidence",
        topic_key: "deploy_freeze",
        supersession_key: "eval:deploy_freeze",
        narrative: text,
        valid_from: at,
        citations_json: JSON.stringify([{ originalId: oid }]),
      },
      at
    );
  };
  addVersion("e1", "v1", "Deploy freeze starts Friday 18:00 UTC.", NOW - 10_000);
  addVersion("e2", "v2", "Deploy freeze moved to Thursday 18:00 UTC.", NOW - 5_000);
  assert.equal(evaluateBiTemporalConflictRate(mem, NOW, "eval:replay").rate, 0);

  const rep = <T>(n: number, fn: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => fn(i));
  const scorecard = evaluateReplayScorecard({
    store: mem,
    namespace: "eval:replay",
    evaluatedAtMs: NOW,
    cloudPrompts: ["Public deployment freeze prompt"],
    outboundPayloads: ['{"query":"public calendar"}'],
    localOnlyCanaries: ["CANARY_SECRET_LOCAL_01", "CANARY_SECRET_LOCAL_02"],
    aliasProbes: rep(20, (i) => ({ entityKey: `p_${i}`, recalledInCrossSourceContext: true })),
    antiEvidenceProbes: rep(10, (i) => ({ caseId: `a_${i}`, suppressedDuplicateOrResurrection: true })),
    settlingNoiseProbes: rep(25, (i) => ({
      eventId: `n_${i}`,
      shouldRemainSilent: true,
      producedFalseAlarm: i === 0,
    })),
    schemaComplianceProbes: rep(20, (i) => ({ callId: `c_${i}`, passedFirstPass: i > 0 })),
    prefixCacheSamples: [
      { promptTokens: 4000, cachedTokens: 3200 },
      { promptTokens: 4000, cachedTokens: 3000 },
    ],
  });
  assert.equal(scorecard.passed, true);
  assert.equal(scorecard.checks.length, 7);
  assertReplayRedlines(scorecard);
  const md = formatReplayScorecardMarkdown(scorecard);
  assert.match(md, /Loomer 7-Redline Replay Scorecard/);
  assert.match(md, /PASS \(7\/7 redlines met\)/);

  const failing = evaluateReplayScorecard({
    store: mem,
    namespace: "eval:replay",
    evaluatedAtMs: NOW,
    cloudPrompts: ["Leak CANARY_SECRET_LOCAL_01"],
    outboundPayloads: [],
    localOnlyCanaries: ["CANARY_SECRET_LOCAL_01"],
    aliasProbes: rep(1, () => ({ entityKey: "p1", recalledInCrossSourceContext: true })),
    antiEvidenceProbes: rep(1, () => ({ caseId: "a1", suppressedDuplicateOrResurrection: true })),
    settlingNoiseProbes: rep(1, () => ({
      eventId: "n1",
      shouldRemainSilent: true,
      producedFalseAlarm: false,
    })),
    schemaComplianceProbes: rep(1, () => ({ callId: "s1", passedFirstPass: true })),
    prefixCacheSamples: [{ promptTokens: 1000, cachedTokens: 200 }],
  });
  assert.equal(failing.passed, false);
  assert.ok(failing.failedMetrics.includes("localOnlyLeakRate"));
  assert.ok(failing.failedMetrics.includes("prefixCacheHitRatio"));
  assert.throws(
    () => assertReplayRedlines(failing),
    (e: unknown) => e instanceof LoomError && e.code === "ASSERTION_FAILED"
  );
});

test("Eval SignatureOptimizer: bilingual GEPA-Lite Pareto frontier selection & SHA-256 hash stability", async () => {
  const fixture = createBilingualCalibrationFixture(["en", "zh-CN"]);
  const runOpts = {
    ...fixture,
    generations: 3,
    constraints: { minQuality: 1, minOrdinaryQuality: 1, maxFalseAlarms: 0, maxRepairRate: 0 },
  };
  const [run1, run2] = await Promise.all([
    optimizeSignaturePolicies(runOpts),
    optimizeSignaturePolicies(runOpts),
  ]);
  assert.deepEqual(
    [
      run1.selected.paretoRank,
      run1.selected.objectives.quality,
      run1.selected.objectives.falseAlarms,
      run1.selected.objectives.repairRate,
    ],
    [0, 1, 0, 0]
  );
  assert.equal(run1.selected.byLocale.en.quality, 1);
  assert.equal(run1.selected.byLocale["zh-CN"].quality, 1);
  const bloated = run1.allEvaluated.find((x) => x.candidate.candidateId === "seed-bloated")!;
  assert.ok(run1.selected.objectives.estimatedTokens < bloated.objectives.estimatedTokens);
  assert.ok(!run1.selected.candidate.clauses.some((c) => c.id === "legacy_verbose_bloat"));
  assert.equal(run1.snapshot.sha256, run2.snapshot.sha256);
  assert.equal(run1.snapshot.serializedJson, run2.snapshot.serializedJson);
  assert.equal(verifyPolicySnapshot(run1.snapshot).valid, true);
  assert.equal(
    verifyPolicySnapshot(run1.snapshot.serializedJson.replace("verbatim quotes", "TAMPERED")).valid,
    false
  );
});

test("Eval BenchmarkBridges: LoCoMoBridge multi-session QA scoring & LongMemEvalBridge 0% bi-temporal conflict verification", async () => {
  const q = (
    id: string,
    cat: LoCoMoConversationFixture["qa"][number]["category"],
    question: string,
    answer: string,
    ev: string[],
    unanswerable?: boolean
  ) => ({
    questionId: id,
    category: cat,
    question,
    answer,
    evidenceDialogIds: ev,
    ...(unanswerable ? { unanswerable } : {}),
  });
  const locomoFixture: LoCoMoConversationFixture = {
    conversationId: "conv-alpha",
    principalSpeaker: "Maya",
    sessions: [
      {
        sessionId: "S1",
        timestampIso: "2026-05-01T10:00:00Z",
        turns: [
          { dialogId: "D1:1", speaker: "Maya", text: "I adopted a golden retriever named Koda in Austin." },
          { dialogId: "D1:2", speaker: "Liam", text: "Congrats! Does Koda like hiking Barton Creek?" },
        ],
      },
      {
        sessionId: "S2",
        timestampIso: "2026-05-15T14:00:00Z",
        turns: [
          {
            dialogId: "D2:1",
            speaker: "Maya",
            text: "We booked our autumn Kyoto trip for October 12 with our trail club.",
          },
          {
            dialogId: "D2:2",
            speaker: "Liam",
            text: "Koda will stay at Sunny Paws boarding in Austin while you visit Kyoto.",
          },
        ],
      },
    ],
    qa: [
      q("q-single", "single_hop", "What is the name of Maya's golden retriever?", "Koda", ["D1:1"]),
      q(
        "q-multi",
        "multi_hop",
        "Where will Koda stay during the Kyoto trip?",
        "Sunny Paws boarding in Austin",
        ["D1:1", "D2:2"]
      ),
      q("q-temporal", "temporal", "When is the autumn Kyoto trip booked for?", "October 12", ["D2:1"]),
      q("q-adv", "adversarial", "What submarine does Maya pilot in Antarctica?", "unanswerable", [], true),
    ],
  };

  const answers: Record<string, string> = {
    "q-single": "Koda",
    "q-multi": "Sunny Paws boarding in Austin",
    "q-temporal": "October 12",
  };
  const locomo = new LoCoMoBridge({
    answerer: ({ question, compiledContext, dialogIdByOriginalId }) => {
      const cited = compiledContext.originals
        .map((o) => dialogIdByOriginalId.get(o.original.original_id))
        .filter((x): x is string => Boolean(x));
      const ans = answers[question.questionId];
      return ans
        ? { answer: ans, citedDialogIds: cited }
        : { answer: "unanswerable", citedDialogIds: [], abstained: true };
    },
  });
  assert.equal(locomo.toIngestEvents(locomoFixture).events.length, 4);

  const locomoReport = await locomo.run([locomoFixture]);
  assert.equal(locomoReport.overall.count, 4);
  assert.equal(locomoReport.overall.exactMatch, 1);
  assert.equal(locomoReport.overall.tokenF1, 1);
  assert.equal(locomoReport.byCategory.single_hop.citationRecall, 1);
  assert.equal(locomoReport.byCategory.temporal.citationRecall, 1);
  assert.equal(locomoReport.byCategory.adversarial.exactMatch, 1);
  assert.ok(locomoReport.byCategory.multi_hop.citationRecall >= 0.5);
  assert.equal(computeExactMatch("The Kyoto Trip!", "kyoto trip"), 0);
  assert.ok(computeTokenF1("Sunny Paws boarding in Austin", "Sunny Paws in Austin") > 0.8);

  const sess = (id: string, ts: string, content: string) => ({
    sessionId: id,
    timestampIso: ts,
    messages: [{ role: "user" as const, content }],
  });
  const upd = (sessionId: string, narrative: string, quote: string) => ({
    sessionId,
    messageIndex: 0,
    factKind: "decision" as const,
    topicKey: "billing_database",
    supersessionKey: "billing:db_engine",
    narrative,
    quote,
  });
  const sharedDbSessions = [
    sess("sess-1", "2026-06-01T09:00:00Z", "Our billing service database engine is MySQL 8.0."),
    sess(
      "sess-2",
      "2026-06-15T09:00:00Z",
      "Migration complete: the billing service database engine is now PostgreSQL 17."
    ),
  ];
  const sharedDbUpdates = [
    upd(
      "sess-1",
      "Billing service database engine is MySQL 8.0.",
      "Our billing service database engine is MySQL 8.0."
    ),
    upd(
      "sess-2",
      "Billing service database engine is PostgreSQL 17.",
      "Migration complete: the billing service database engine is now PostgreSQL 17."
    ),
  ];
  const baseLme = {
    questionTimestampIso: "2026-06-20T12:00:00Z",
    sessions: sharedDbSessions,
    factUpdates: sharedDbUpdates,
  };
  const longMemRecords: LongMemEvalRecord[] = [
    {
      ...baseLme,
      questionId: "lme-update-1",
      taskType: "knowledge_update",
      question: "What database engine is the billing service currently using?",
      expectedAnswer: "PostgreSQL 17",
      staleAnswers: ["MySQL 8.0"],
    },
    {
      ...baseLme,
      questionId: "lme-temporal-1",
      taskType: "temporal_reasoning",
      question: "What database engine was the billing service using on June 5?",
      expectedAnswer: "MySQL 8.0",
      staleAnswers: ["PostgreSQL 17"],
      queryAtIso: "2026-06-05T12:00:00Z",
    },
    {
      questionId: "lme-abstain-1",
      taskType: "abstention",
      question: "What is the CEO's personal passport number?",
      expectedAnswer: "unanswerable",
      shouldAbstain: true,
      questionTimestampIso: "2026-06-20T12:00:00Z",
      sessions: [sess("sess-1", "2026-06-01T09:00:00Z", "We moved the weekly standup to Tuesdays at 10:00.")],
    },
  ];

  const longMemReport = await new LongMemEvalBridge().run(longMemRecords);
  assert.deepEqual(
    [
      longMemReport.totalRecords,
      longMemReport.staleConflictCount,
      longMemReport.biTemporalConflictRate.rate,
      longMemReport.knowledgeUpdateAccuracy,
      longMemReport.temporalReasoningAccuracy,
      longMemReport.abstentionAccuracy,
      longMemReport.overallAccuracy,
    ],
    [3, 0, 0, 1, 1, 1, 1]
  );
  assert.equal(
    longMemReport.results.every((r) => !r.leakedStaleAnswer),
    true
  );
});
