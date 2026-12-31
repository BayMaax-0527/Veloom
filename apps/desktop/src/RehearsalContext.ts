import type { ReversiblePiiShield } from "@veloom/shared/ReversiblePiiShield.js";
import { resolveAuthorizedOfficePath } from "./OfficeDocumentPaths.js";
import type { ReviewContext } from "./PersonalSkillDraft.js";
import type { RehearsalInput, RehearsalTurn } from "./RehearsalTypes.js";
import type { prepareReplicationTurn } from "./ReplicationTurn.js";

type Replica = Awaited<ReturnType<typeof prepareReplicationTurn>>;
type Options = Omit<RehearsalInput, "draft" | "sources" | "references" | "runId"> & {
  replica: Replica;
  shield?: ReversiblePiiShield | null;
};

export function cleanGeneration(task: RehearsalTurn, shield?: ReversiblePiiShield | null): RehearsalTurn {
  if (!shield) return task;
  return {
    ...task,
    prompt: shield.mask(task.prompt).text,
    execute: async (name, args, signal) => {
      const result = await task.execute(name, args, signal);
      return { ...result, outputText: shield.mask(result.outputText).text };
    },
  };
}

// Resolve what this task actually owns before the separate generation sees any material.
// References are scrubbed parts from the task, never the original answer as a template.
export function createRehearsal(options: Options): NonNullable<ReviewContext["rehearse"]> {
  return async (draft, files) => {
    const { rt, sessionId, projectRoot, replica, model, policy, permit, signal, shield } = options;
    const { runId, roles, paths } = replica;
    if (
      !files.sources &&
      roles.size &&
      !Array.from(roles.values()).includes("target") &&
      !files.references?.length
    )
      throw new Error(
        "材料清单尚未区分目标。请根据原件和来源关系，在 rehearse.sources 只列出已认领的来源路径，排除目标。"
      );
    const names = files.sources ?? [...roles].filter(([, role]) => role !== "target").map(([path]) => path);
    const scratch = rt.portableRuntimeService.scratch;
    const lease = await scratch.acquire(sessionId, runId);
    try {
      const selected = new Set<string>();
      for (const name of names) {
        signal.throwIfAborted();
        const rawPath = shield?.unmask(name) ?? name;
        const { path } = await resolveAuthorizedOfficePath({
          projectRoot,
          rawPath,
          mode: "read",
          authorizedLocalPaths: paths,
          protectedFilePatterns: policy?.protectedFilePatterns,
        });
        if (replica.explicitTargets.has(path)) throw new Error("请只选本期来源，目标仅用于生成后核对。");
        selected.add(path);
      }
      const references: string[] = [];
      for (const file of files.references ?? []) {
        const { path } = await resolveAuthorizedOfficePath({
          projectRoot: lease.dir,
          rawPath: file,
          mode: "read",
          protectedFilePatterns: policy?.protectedFilePatterns,
        });
        references.push(path);
      }
      if (!selected.size && !references.length)
        throw new Error(
          "尚无彩排来源。请从用户提供的材料中认领实际来源，项目文件可在 rehearse.sources 中指定。"
        );
      const { runReplicationRehearsal } = await import("./ReplicationRehearsal.js");
      return await runReplicationRehearsal({
        rt,
        sessionId,
        runId,
        projectRoot,
        model,
        policy,
        permit,
        signal,
        draft,
        localOnly: options.localOnly,
        sources: [...selected],
        references,
        generate: (task) => options.generate(cleanGeneration(task, shield)),
      });
    } finally {
      lease.release();
    }
  };
}
