import assert from "node:assert/strict";
import test from "node:test";
import * as loomer from "../src/Index.js";

test("Top-level @loomer/core barrel exposes all 8 subpaths cleanly with zero symbol collisions", async () => {
  assert.equal(typeof loomer.ldce.runSignature, "function");
  assert.equal(typeof loomer.storage.createNodeSqliteDriver, "function");
  assert.equal(typeof loomer.privacy.redactGlobalPii, "function");
  assert.equal(typeof loomer.memory.createLoomerMemory, "function");
  assert.equal(typeof loomer.proactive.createProactiveAgent, "function");
  assert.equal(typeof loomer.delivery.ActionJournal, "function");
  assert.equal(typeof loomer.mcp.createLoomerMcpServer, "function");
  assert.equal(typeof loomer.evalKit.evaluateReplayScorecard, "function");

  // Flat exports match namespaced references
  assert.equal(loomer.prepareShortFts, loomer.storage.prepareShortFts);
  assert.equal(loomer.createLoomerMemory, loomer.memory.createLoomerMemory);
  assert.equal(loomer.createProactiveAgent, loomer.proactive.createProactiveAgent);
  assert.equal(loomer.createLoomerMcpServer, loomer.mcp.createLoomerMcpServer);

  // End-to-end smoke using top-level flat exports
  const agent = loomer.createProactiveAgent({
    dbPath: ":memory:",
    namespace: "repo:loomer",
    principal: { id: "lead", displayName: "Tech Lead" },
    domainPreset: "engineering_repo",
    locale: "en",
  });
  try {
    const ingest = agent.ingest([
      {
        sourceId: "git:loomer",
        externalObject: "adr-001",
        originClass: "owner",
        channelKind: "human",
        title: "ADR-001 Zero Native Deps",
        text: "Loomer core runtime depends only on zod with zero native C++ addons.",
      },
    ]);
    assert.equal(ingest.addedCount, 1);

    const fg = agent.compileForeground({
      query: "zod zero native",
      currentUserMessage: "What runtime dependencies does Loomer allow?",
    });
    assert.equal(typeof fg.prompt.staticPrefixHash, "string");
    assert.ok(fg.prompt.staticPrefixHash.length >= 16);
    assert.ok(fg.prompt.messages.length >= 2);
    assert.equal(typeof fg.memoryContext.taintedByExternal, "boolean");
  } finally {
    agent.close();
  }
});
