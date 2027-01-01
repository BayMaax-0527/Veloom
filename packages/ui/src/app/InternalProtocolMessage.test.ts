import { describe, expect, it } from "vitest";
import { parseInternalProtocolMessage, stripInternalProtocolTags } from "./InternalProtocolMessage.js";

describe("InternalProtocolMessage (P2-R3-C-P1-1)", () => {
  it("parses standalone <subagent_completed>, standalone <goal_round>, and combined notices", () => {
    const standaloneSub = `<subagent_completed id="s1" name="Researcher" role="code" status="completed">Found 3 bugs.</subagent_completed>`;
    const parsedSub = parseInternalProtocolMessage(standaloneSub);
    expect(parsedSub?.subagents).toHaveLength(1);
    expect(parsedSub?.subagents[0]).toMatchObject({
      id: "s1",
      name: "Researcher",
      role: "code",
      status: "completed",
      summary: "Found 3 bugs.",
    });
    expect(parsedSub?.goalRound).toBeNull();

    const standaloneGoal = `<goal_round round="1" max_rounds="5">\nObjective: Verify release\n</goal_round>`;
    expect(parseInternalProtocolMessage(standaloneGoal)).toEqual({
      subagents: [],
      goalRound: { round: "1", maxRounds: "5", objective: "Verify release" },
    });

    const combined = `${standaloneSub}\n\n<goal_round round="2" max_rounds="10">\nObjective: Fix all P1 bugs\n</goal_round>`;
    const parsedCombined = parseInternalProtocolMessage(combined);
    expect(parsedCombined?.subagents).toHaveLength(1);
    expect(parsedCombined?.goalRound).toEqual({
      round: "2",
      maxRounds: "10",
      objective: "Fix all P1 bugs",
    });
    expect(stripInternalProtocolTags(combined)).toBe("Fix all P1 bugs");
    expect(stripInternalProtocolTags(standaloneSub)).toBe("Researcher: Found 3 bugs.");
    expect(parseInternalProtocolMessage("Hello world")).toBeNull();
    expect(parseInternalProtocolMessage(`${standaloneSub}\nuser typed text`)).toBeNull();
  });
});
