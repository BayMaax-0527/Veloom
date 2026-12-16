type ThinkingConfig = { thinkingBudget: number } | { thinkingLevel: string };

const budgets = new Map([
  ["low", 1024],
  ["medium", 8192],
  ["high", 16384],
]);
const standard = ["low", "medium", "high"];
const withMinimal = ["minimal", ...standard];
const withExtraHigh = [...standard, "xhigh"];
const nativeLevels = new Map<string, string[]>([
  ["gemini-3-pro", ["low", "high"]],
  ["gemini-3-flash", withMinimal],
  ["gemini-3.1-pro", standard],
  ["gemini-3.1-flash-lite", withMinimal],
  ["gemini-3.5-flash-lite", withMinimal],
  ["gemini-3.6-flash", withMinimal],
  ["gemini-3.8-flash", standard],
  ["gemini-4-carbon", standard],
  ["gemini-4-argon", standard],
  ["gemini-4-neon", withExtraHigh],
  ["gemini-4-hydrogen", withExtraHigh],
]);

export function geminiThinkingConfig(modelId: string, choice: string | null): ThinkingConfig | undefined {
  if (!choice) return undefined;
  const level = choice.trim().toLowerCase();
  const model = modelId
    .toLowerCase()
    .replace(/^models\//, "")
    .replace(/-(?:(?:preview|exp)(?:-\d+)*|latest|\d{3})$/, "");
  if (["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.5-pro"].includes(model)) {
    if (model !== "gemini-2.5-pro" && ["off", "none", "disabled"].includes(level))
      return { thinkingBudget: 0 };
    const budget = budgets.get(level);
    return budget === undefined ? undefined : { thinkingBudget: budget };
  }
  // Compatible gateways can expose custom model aliases and declare their own supported levels.
  // Future Gemini generations (4+) default to thinkingLevel support; legacy 1.x / 2.0 models do not.
  const futureGeminiThinking = /^gemini-(?:[4-9]|[1-9]\d)(?:[-.]|$)/.test(model);
  const levels = model.startsWith("gemini-")
    ? (nativeLevels.get(model) ?? (futureGeminiThinking ? withMinimal : undefined))
    : ["minimal", ...withExtraHigh];
  return levels?.includes(level) ? { thinkingLevel: level.toUpperCase() } : undefined;
}
