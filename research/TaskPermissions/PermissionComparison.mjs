// Offline research. The only execution backend here is a synthetic permission prompt.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

async function checkSandbox({ moduleDir, fixture, defaults, requestDirectPermission }) {
  const resolver = createRequire(resolve(moduleDir, "package.json"));
  const entry = resolver.resolve("@deepseek-ai/dsh-sandbox");
  const { version } = resolver("@deepseek-ai/dsh-sandbox/package.json");
  assert.equal(version, "0.3.0-rc.4");
  const sha256 = createHash("sha256")
    .update(await readFile(entry))
    .digest("hex");
  assert.equal(sha256, "da8bafba768c483322ce8ad62362592093a8851c4f7e35ddbab0500215024161");
  const { approveEscalation, validateEscalationArgs } = await import(pathToFileURL(entry).href);
  const { rt, prompts } = fixture(defaults, true);
  const normal = "workspace-write";
  const wide = "danger-full-access";
  const ask = {
    effectiveMode: normal,
    requestedMode: wide,
    justification: "Fixture only",
    subject: "operation",
  };
  const base = { agent: {}, toolName: "fixture", callId: "sample" };
  // Keep the actual resource and operation at the host. Never dispatch a write or use the mode as a stored grant.
  const adapter = {
    ...base,
    approver: {
      request: async ({ callId, toolName, signal }) => {
        const accepted = await requestDirectPermission(
          rt,
          "session",
          {
            title: "审批测试",
            kind: "edit",
            summary: "模拟操作，未修改任何文件",
            permKey: JSON.stringify([toolName, callId]),
            onceOnly: true,
          },
          signal
        );
        return signal?.aborted ? "cancelled" : accepted ? "allowed-once" : "rejected";
      },
    },
  };
  const same = await approveEscalation({ ...ask, requestedMode: normal }, adapter);
  const weaker = await approveEscalation({ ...ask, effectiveMode: wide, requestedMode: normal }, adapter);
  assert.deepEqual([same, weaker, prompts.length], [normal, wide, 0]);
  const invalid = "SANDBOX_ESCALATION_INVALID_ARGUMENT";
  assert.throws(() => validateEscalationArgs(wide, " "), { code: invalid });
  assert.throws(() => validateEscalationArgs(undefined, "unused reason"), { code: invalid });
  await assert.rejects(approveEscalation({ ...ask, requestedMode: "unknown" }, adapter), { code: invalid });
  await assert.rejects(approveEscalation(ask, base), { code: "SANDBOX_ESCALATION_UNAVAILABLE" });
  const blocked = ["rejected", "cancelled", "unavailable"];
  for (const answer of blocked) {
    await assert.rejects(approveEscalation(ask, { ...base, approver: { request: async () => answer } }), {
      code: "SANDBOX_ESCALATION_" + answer.toUpperCase(),
    });
  }
  assert.equal(prompts.length, 0);
  for (const callId of ["id1", "id2"]) {
    validateEscalationArgs(ask.requestedMode, ask.justification);
    assert.equal(await approveEscalation(ask, { ...adapter, callId }), wide);
  }
  assert.deepEqual(prompts, ["allow_once", "allow_once"]);
  assert.equal(rt.apiSessionApprovedPermissions.size, 0);
  assert.equal(rt.pendingPermissions.size, 0);
  return {
    version,
    sha256,
    same,
    weaker,
    blocked,
    independentEscalationChoices: prompts,
    sessionCacheSize: rt.apiSessionApprovedPermissions.size,
  };
}

async function checkAcp({
  fixture,
  handleAcpPermissionRequest,
  projectPath,
  defaults,
  preset,
  evaluateInteractiveAcpPermission,
  extractProviderConfigState,
  applyAcpMode,
}) {
  const providerId = "codex";
  const options = [
    { value: "A", name: "Engine A" },
    { value: "B", name: "Engine B" },
  ];
  const config = (currentValue) => [
    { type: "select", id: "permission_mode", category: "mode", currentValue, options },
  ];
  const modes = {
    currentModeId: "A",
    availableModes: options.map(({ value, name }) => ({ id: value, name })),
  };
  const calls = [];
  const client = {
    async setConfigOption(id, mode) {
      calls.push([id, mode]);
      return { configOptions: config(mode) };
    },
    async setMode(mode) {
      calls.push(["setMode", mode]);
    },
  };
  for (const list of [config("A"), []]) {
    const entry = { providerId, client, configState: extractProviderConfigState(providerId, list, modes) };
    await applyAcpMode(entry, "B");
    assert.equal(entry.configState.currentModeId, "B");
    await applyAcpMode(entry, "B");
  }
  assert.deepEqual(calls, [
    ["permission_mode", "B"],
    ["setMode", "B"],
  ]);
  const noMode = extractProviderConfigState(providerId, [], null);
  assert.equal(noMode.modeSource, null);
  assert.equal(noMode.modes.length, 0);
  const wrong = {
    providerId,
    client: { setConfigOption: async () => ({ configOptions: config("A") }) },
    configState: extractProviderConfigState(providerId, config("A")),
  };
  await assert.rejects(applyAcpMode(wrong, "B"), /引擎未确认/);
  assert.equal(wrong.configState.currentModeId, "A");

  const allowOpt = { optionId: "one", kind: "allow_once", name: "Once" };
  const decisions = {};
  for (const [id, policy] of [
    ["default", defaults],
    ["strict", preset("strict")],
    ["fluid", preset("fluid")],
  ]) {
    decisions[id] = ["read", "edit", "execute"].map(
      (kind) =>
        evaluateInteractiveAcpPermission({
          policy,
          params: {
            sessionId: "session",
            options: [allowOpt],
            toolCall: {
              kind,
              toolCallId: "call",
              title: kind === "execute" ? "pwd" : "sample",
              locations: [{ path: "/project/file.txt" }],
            },
          },
          scoped: [true],
          hasProtectedFile: false,
          approvedPermissionKeys: new Set(),
          mcpApproval: null,
          allowOpt,
        }).decision
    );
  }
  assert.deepEqual(decisions, {
    default: ["allow", "ask", "allow"],
    strict: ["ask", "ask", "allow"],
    fluid: ["allow", "allow", "allow"],
  });
  // Synthetic engine only. Observe what the real host would send back, without sending anything.
  const { rt, prompts } = fixture({ ...defaults, rememberSessionApprovals: false }, false);
  const sessionId = "session";
  const ctx = {
    rt,
    providerId,
    sessionId,
    projectPath,
    foreground: false,
    entry: { inTurn: true, approvedPermissionKeys: new Set() },
    getClientSessionId: () => sessionId,
    mcpTracker: { resolveMcpApproval: () => null },
  };
  const always = { kind: "allow_always", optionId: "always", name: "Always" };
  const reject = { kind: "reject_once", optionId: "no", name: "Reject" };
  const replies = [];
  for (const choices of [
    [always, allowOpt, reject],
    [always, reject],
  ]) {
    const result = await handleAcpPermissionRequest(ctx, {
      sessionId,
      options: choices,
      toolCall: {
        kind: "read",
        title: "Read fixture",
        toolCallId: "call" + replies.length,
        locations: [{ path: resolve(projectPath, "defaultOnce", "Report.docx") }],
      },
    });
    replies.push(result.outcome.optionId);
  }
  // Baseline finding only, not the desired behavior for a production regression test.
  assert.deepEqual(replies, ["one", "always"]);
  assert.equal(prompts.length, 0);
  return {
    calls,
    noMode: noMode.modeSource,
    afterMismatchedReply: wrong.configState.currentModeId,
    actions: ["read", "edit", "pwd"],
    decisions,
    readWithRememberOff: { withOnce: replies[0], withoutOnce: replies[1], prompts: prompts.length },
  };
}

export async function compare(input) {
  return { acp: await checkAcp(input), dsh: await checkSandbox(input) };
}
