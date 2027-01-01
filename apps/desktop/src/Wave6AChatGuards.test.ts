import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TurnInbox } from "@veloom/acp-gateway";
import { parsePlanSlashCommand } from "./AgentWorkflowSchemas.js";
import { parseGoalSlashCommand } from "./GoalDriverHelpers.js";
import { stripInternalProtocolTags } from "./InternalProtocolText.js";
import {
  attachInboxItemAccess,
  getInboxItemAccess,
  mergeRestrictiveTaskAccess,
} from "./SessionAccessSnapshot.js";

describe("Wave 6A backend chat/queue/access/protocol guards", () => {
  it("TurnInbox rejects promoting /replicate and /replay items to steer (P2-R3-A-P1-3)", () => {
    const inbox = new TurnInbox();
    const repItem = inbox.followup("/replicate report-skill build summary", "user");
    assert.equal(inbox.promoteToSteer(repItem.id), null);
    assert.equal(inbox.hasNextTurn, true);
    assert.equal(inbox.hasNextStep, false);

    const normalItem = inbox.followup("Make it concise", "user");
    const promoted = inbox.promoteToSteer(normalItem.id);
    assert.equal(promoted?.kind, "steer");
    assert.equal(inbox.hasNextStep, true);
  });

  it("TurnInbox.demoteUnconsumedSteers moves user steers to head of nextTurn and drops todo-reminder (P2-R3-A-P1-4)", () => {
    const inbox = new TurnInbox();
    inbox.followup("later followup", "user");
    inbox.inject("todo nudge", "todo-reminder");
    inbox.steer("urgent steer", "user");

    const demoted = inbox.demoteUnconsumedSteers();
    assert.deepEqual(
      demoted.map((i) => i.text),
      ["urgent steer"]
    );
    const snap = inbox.snapshot();
    assert.deepEqual(snap.nextStep, []);
    assert.deepEqual(
      snap.nextTurn.map((i) => i.text),
      ["urgent steer", "later followup"]
    );
    assert.equal(snap.nextTurn[0]?.kind, "followup");
  });

  it("SessionAccessSnapshot merges restrictive TaskAccess flags monotonically (P2-R3-A-P0-1)", () => {
    const item = { id: "x" };
    const restricted = {
      providerId: "api:openai" as const,
      modelId: "gpt-4.1",
      preset: "full" as const,
      readOnly: true,
      noNetwork: true,
      noCommands: true,
      noExtensions: false,
      noDesktop: false,
    };
    attachInboxItemAccess(item, restricted);
    assert.equal(getInboxItemAccess(item)?.readOnly, true);

    const mergedSame = mergeRestrictiveTaskAccess(
      { ...restricted, preset: "assist", readOnly: false, noNetwork: false, noCommands: false },
      restricted
    );
    assert.equal(mergedSame?.preset, "assist");
    assert.equal(mergedSame?.readOnly, true);
    assert.equal(mergedSame?.noNetwork, true);
    assert.equal(mergedSame?.noCommands, true);

    const mergedDiffModel = mergeRestrictiveTaskAccess({ ...restricted, modelId: "other-model" }, restricted);
    assert.equal(mergedDiffModel?.preset, "ask");
  });

  it("parsePlanSlashCommand & parseGoalSlashCommand align case-insensitively with frontend (P2-R3-A-P2-2)", () => {
    assert.deepEqual(parsePlanSlashCommand("/PLAN"), { matched: true, enabled: true, prompt: "" });
    assert.deepEqual(parsePlanSlashCommand("/plan on"), { matched: true, enabled: true, prompt: "" });
    assert.deepEqual(parsePlanSlashCommand("/plan OFF"), { matched: true, enabled: false, prompt: "" });
    assert.deepEqual(parsePlanSlashCommand("/plan refactor auth"), {
      matched: true,
      enabled: true,
      prompt: "refactor auth",
    });

    assert.deepEqual(parseGoalSlashCommand("/GOAL"), { matched: true, action: "status" });
    assert.deepEqual(parseGoalSlashCommand("/goal status"), { matched: true, action: "status" });
    assert.deepEqual(parseGoalSlashCommand("/goal off"), { matched: true, action: "clear" });
    assert.deepEqual(parseGoalSlashCommand("/goal stop"), { matched: true, action: "clear" });
    assert.deepEqual(parseGoalSlashCommand("/goal clear"), { matched: true, action: "clear" });
    assert.deepEqual(parseGoalSlashCommand("/goal finish migration"), {
      matched: true,
      action: "create",
      objective: "finish migration",
    });
  });

  it("stripInternalProtocolTags strips <subagent_completed>, <goal_round>, <system_reminder> (P2-R3-C-P1-1)", () => {
    const raw =
      'before <subagent_completed id="s1" name="Bot" status="completed">secret</subagent_completed> <goal_round round="1" max_rounds="3">Objective: test</goal_round> <system_reminder>hi</system_reminder> after';
    const stripped = stripInternalProtocolTags(raw);
    assert.equal(stripped.includes("subagent_completed"), false);
    assert.equal(stripped.includes("goal_round"), false);
    assert.equal(stripped.includes("system_reminder"), false);
    assert.equal(stripped.includes("before"), true);
    assert.equal(stripped.includes("after"), true);
  });
});
