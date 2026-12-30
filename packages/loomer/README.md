# Loomer (`@loomer/core`)

> **Local-First Evidence Memory, Declarative Structured Cognition (LDCE), Proactive Triage & Safe Action Engine for Any Agent**
>
> Apache-2.0 · Zero native C++ build deps · Only `zod` at runtime · Node `>=22.13.0` (plus Bun & Node 20 via pluggable SQLite driver)

`Loomer` provides composable, zero-lock-in primitives for building agents that remember bi-temporal facts grounded in verbatim evidence, compile strict multi-provider structured outputs without rubber-stamp schema holes, settle noisy multi-actor events or alert storms before interrupting humans, and execute high-stakes outbound actions through one-shot permit ledgers.

## Subpath Exports

| Subpath                  | Purpose                                                                                                                                                                                                                                                                                                                                                                       |
| :----------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@loomer/core`           | Unified top-level barrel exporting all 8 modules (both flat exports and `ldce` / `storage` / `privacy` / `memory` / `proactive` / `delivery` / `mcp` / `evalKit` namespaces)                                                                                                                                                                                                  |
| `@loomer/core/ldce`      | Zod 4 tri-target schema compiler (OpenAI Strict / Gemini `responseJsonSchema` + `propertyOrdering` / Compact Type-DSL), anti-rubber-stamp guard, `LoomSignature` with 1-shot diagnostic self-healing, bilingual `en`/`zh-CN` `LocalePolicyPack`, 5 `DomainPreset`s, 6-round orthogonal `StructuredModelNegotiator`, pure-Fetch `FetchSseModelDriver` & `createCliModelDriver` |
| `@loomer/core/storage`   | Cross-runtime `SyncSqliteDriver` (`node:sqlite`, `better-sqlite3`, `bun:sqlite` with adaptive short-token FTS fallback), `StorageExtensionPort`, `FileDisposalPort`, and pure 3-table core schema (`sources_cursor`, `originals`, `narrative_facts`)                                                                                                                          |
| `@loomer/core/privacy`   | Global PII & secret redaction (`GlobalPiiRuleset` + pluggable `zh-CN` regional pack) and English/universal/Chinese conversational stopwords (`filterHighSignalTerms`)                                                                                                                                                                                                         |
| `@loomer/core/memory`    | Standalone 3+2 table bi-temporal evidence memory middleware (`createLoomerMemory`: `compileContext`, `tools`, `ingest`, `extractFacts`, `search`, `correctFact`, `consolidate`), entity alias disambiguation, 1-hop graph search, `Principal` + multi-tenant `Namespace` isolation                                                                                            |
| `@loomer/core/proactive` | Headless `TriageAndAttentionEngine`, optional `WorkCardProjectionPlugin`, 20–30m settling debounce, counter-evidence verification, 3-strike dismiss dampening, KV-Cache + CaMeL `ContextCompiler`, `AirGapResearchRunner`, `DeliverableFacetRegistry`, and 10-line `createProactiveAgent()`                                                                                   |
| `@loomer/core/delivery`  | Safe Action Ledger (`ActionJournal` with one-shot `permit()`, CAS version sealing, crash-safe `unknown` suspension, scheduled recall), dual-model `MandateSignatures` (`retryable: false`), outbound `Disclosure` guards, and generic `TransportAdapterPort`                                                                                                                  |
| `@loomer/core/mcp`       | Zero-extra-dependency `stdio` & Bearer-authenticated loopback `127.0.0.1` Streamable HTTP / REST MCP gateway (`createLoomerMcpServer`, `startMcpHttpServer`, `runMcpCli`), defaulting strictly to `externalModel: true`                                                                                                                                                       |
| `@loomer/core/eval`      | 7-redline `ReplayMetrics` scorecard, bilingual GEPA-Lite `SignatureOptimizer`, and `LoCoMoBridge` / `LongMemEvalBridge` benchmark adapters                                                                                                                                                                                                                                    |

---

## Quickstarts

### 1. Personal Assistant (`createProactiveAgent` — 10-Line Quickstart)

```ts
import { createProactiveAgent } from "@loomer/core/proactive";

const agent = createProactiveAgent({
  dbPath: "./personal-agent.sqlite",
  namespace: "work",
  principal: { id: "owner", displayName: "Alex" },
  domainPreset: "personal_assistant",
  locale: "en",
  cardProjection: true,
});

agent.ingest([
  {
    sourceId: "mail:inbox",
    externalObject: "msg-101",
    originClass: "direct",
    channelKind: "human",
    actorName: "Dana",
    title: "Q3 Budget Sign-off",
    text: "Please review the Q3 budget sheet before Friday 17:00.",
  },
]);

const fg = agent.compileForeground({
  query: "Q3 budget deadline",
  currentUserMessage: "What needs my sign-off this week?",
});
console.log(fg.prompt.staticPrefixHash, fg.prompt.taintedByExternal, fg.prompt.messages.length);
agent.close();
```

### 2. Coding Agent — Bring-Your-Own-Loop (`@loomer/core/memory`)

Embed Loomer inside Vercel AI SDK, LangGraph.js, Mastra, or custom coding loops without handing over loop control:

```ts
import { createLoomerMemory } from "@loomer/core/memory";

const memory = createLoomerMemory({
  dbPath: "./repo-memory.sqlite",
  namespace: "repo:payments",
  principal: { id: "tech-lead", displayName: "Architecture ADR" },
  domainPreset: "engineering_repo",
  locale: "en",
  externalModel: true, // physically blocks `local_only` records
});

// 1. Ingest PRs, commits, ADRs, or review notes
memory.ingest([
  {
    sourceId: "git:payments",
    externalObject: "adr-019",
    originClass: "owner",
    channelKind: "human",
    title: "ADR-019 Idempotency Keys",
    text: "All payment capture endpoints require a 24h client idempotency key.",
  },
]);

// 2. Compile budgeted context + `<untrusted_evidence>` data plane before a turn
const ctx = memory.compileContext("payment capture idempotency policy");

// 3. Export standard JSON Schema tools for any agent runtime
const tools = memory.tools();
console.log(
  ctx.taintedByExternal,
  tools.map((t) => t.name)
);
memory.close();
```

### 3. Declarative Structured Cognition (`@loomer/core/ldce`)

```ts
import { createFetchSseModelDriver, runSignature, type LoomSignature } from "@loomer/core/ldce";
import { z } from "zod";

const driver = createFetchSseModelDriver({
  protocol: "openai-compatible",
  baseUrl: process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1",
  apiKey: process.env.OPENAI_API_KEY,
  model: "gpt-4o",
});

const TriageSchema = z.strictObject({
  decision: z.enum(["observe", "defer", "escalate"]),
  evidenceId: z.string().min(1),
  summary: z.string().min(1),
});

const TriageSignature: LoomSignature<{ allowedIds: Set<string> }, z.infer<typeof TriageSchema>> = {
  id: "TriageDecision",
  stage: "S2",
  kernel: "private_analyst",
  complexReasoning: true,
  retryable: true,
  wireSchema: TriageSchema,
  parseAndVerify: (wire, ctx) =>
    ctx.allowedIds.has(wire.evidenceId)
      ? { ok: true, value: wire }
      : { ok: false, diagnostics: [{ code: "unknown_ref", path: "evidenceId", message: "Ref not shown" }] },
};

const result = await runSignature(
  {
    now: Date.now(),
    principal: "owner",
    domainPreset: "ops_triage",
    locale: "en",
    infer: (req) => driver.infer(req),
  },
  TriageSignature,
  { allowedIds: new Set(["E1"]) },
  { items: [{ id: "E1", text: "Redis primary failover completed in 4.2s." }] }
);
console.log(result.value);
```

### 4. CLI & Coding Agents via `stdio` MCP (`@loomer/core/mcp`)

Start a local `stdio` MCP server programmatically (for OpenCode, Codex CLI, Gemini CLI, Cursor, etc.):

```ts
import { runMcpCli } from "@loomer/core/mcp";

await runMcpCli(["--db", "./memory.sqlite", "--namespace", "repo:payments", "--preset", "engineering_repo"]);
```

Example MCP client command snippet (using `tsx` directly against `@loomer/core/mcp`):

```json
{
  "mcpServers": {
    "loomer": {
      "command": "node",
      "args": [
        "--import",
        "tsx",
        "-e",
        "import { runMcpCli } from '@loomer/core/mcp'; await runMcpCli(process.argv.slice(1));",
        "--",
        "--db",
        "./memory.sqlite",
        "--namespace",
        "work"
      ]
    }
  }
}
```

### 5. Python / Go / Rust Agents via Loopback HTTP (`--http`)

Launch the loopback-only (`127.0.0.1` / `::1` / `localhost`), Bearer-authenticated Streamable HTTP (`POST /mcp`) + REST (`/v1/*`) bridge:

```ts
import { runMcpCli } from "@loomer/core/mcp";

const handle = await runMcpCli([
  "--db",
  "./memory.sqlite",
  "--namespace",
  "service:checkout",
  "--preset",
  "ops_triage",
  "--http",
  "127.0.0.1:4318",
  "--token",
  process.env.LOOMER_HTTP_TOKEN!,
]);
```

```python
import os
import httpx

headers = {"Authorization": f"Bearer {os.environ['LOOMER_HTTP_TOKEN']}"}

# 1. Ingest incident notes (zero extra LLM API key needed)
httpx.post(
    "http://127.0.0.1:4318/v1/ingest",
    headers=headers,
    json={
        "namespace": "service:checkout",
        "events": [
            {
                "sourceId": "pagerduty:checkout",
                "externalObject": "inc-77",
                "originClass": "system",
                "text": "Redis primary failed over to standby-b at 02:14 UTC.",
            }
        ],
    },
).raise_for_status()

# 2. Search hybrid BM25 + 1-hop evidence graph
resp = httpx.post(
    "http://127.0.0.1:4318/v1/search",
    headers=headers,
    json={"namespace": "service:checkout", "query": "Redis primary failover"},
)
resp.raise_for_status()
print(resp.json())
```

> **Privacy Default**: `loomer-mcp` enforces `externalModel: true` by default, physically blocking `access_tier = "local_only"` records from leaving the machine unless `--allow-local-only` is explicitly passed for pure local models. Non-loopback bind addresses (such as `0.0.0.0`) are rejected at startup.

---

## 中文快速开始

`@loomer/core` 是零 C++ 原生编译依赖、运行时仅依赖 `zod` 的本地优先双时态证据记忆、声明式结构化认知（LDCE）、主动抗打扰决策与安全行动账本引擎（Apache-2.0 协议）。

- **双语策略包**：内置 `locale: "en"`（开源默认）与 `locale: "zh-CN"`（完整保留 SHA-256 锁定策略快照）。
- **五大领域预设（`DomainPreset`）**：`neutral`（领域中立默认）、`personal_assistant`（个人助理）、`engineering_repo`（研发仓库与 ADR 记忆）、`ops_triage`（SRE 告警与工单分诊）、`customer_memory`（B2B 客户生命周期记忆）。
- **无侵入嵌入**：支持 TypeScript 原生 BYO-Loop 三钩子（`compileContext` / `tools` / `ingest`）接入，也支持通过 `@loomer/core/mcp`（`stdio` 与本机 `127.0.0.1` Bearer 鉴权 `--http`）零门槛接入 CLI Agent 与 Python / Go / Rust 多智能体框架。

## License

[Apache-2.0](./LICENSE)
