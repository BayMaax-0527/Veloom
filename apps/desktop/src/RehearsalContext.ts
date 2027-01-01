import type { ReversiblePiiShield } from "@veloom/shared/ReversiblePiiShield.js";
import { createHash } from "node:crypto";
import { documentIdentity } from "@veloom/shared/DocumentIdentity.js";
import { unmaskToolArgsDeep } from "./EgressLedgerService.js";
import { resolveAuthorizedOfficePath } from "./OfficeDocumentPaths.js";
import type { RehearseFiles, ReviewContext } from "./PersonalSkillDraft.js";
import type { RehearsalInput, RehearsalTurn } from "./RehearsalTypes.js";
import type { prepareReplicationTurn } from "./ReplicationTurn.js";

type Replica = Awaited<ReturnType<typeof prepareReplicationTurn>>;
type Options = Omit<RehearsalInput, "draft" | "sources" | "references" | "runId"> & {
  replica: Replica;
  shield?: ReversiblePiiShield | null;
};

export function cleanGeneration(
  task: RehearsalTurn,
  shield?: ReversiblePiiShield | null,
  localOnly?: boolean
): RehearsalTurn {
  if (!shield && !localOnly) return task;
  return {
    ...task,
    shield: shield ?? null,
    localOnly: Boolean(localOnly || shield),
    prompt: shield ? shield.mask(task.prompt).text : task.prompt,
    execute: async (name, args, signal) => {
      const unmaskedArgs = shield ? (unmaskToolArgsDeep(shield, args) as Record<string, unknown>) : args;
      const result = await task.execute(name, unmaskedArgs, signal);
      return {
        ...result,
        outputText: shield ? shield.mask(result.outputText).text : result.outputText,
        ...(result.images ? { images: [] } : {}),
      };
    },
  };
}

// Resolve what this task actually owns before the separate generation sees any material.
// References are scrubbed parts from the task, never the original answer as a template.
export function createRehearsal(options: Options): NonNullable<ReviewContext["rehearse"]> {
  const { rt, sessionId, projectRoot, replica, policy, signal, shield } = options;
  async function resolve(files: RehearseFiles) {
    const { runId, roles, paths } = replica;
    if (!files.sources && roles.size && !Array.from(roles.values()).includes("target"))
      throw new Error(
        "材料清单尚未区分目标。请根据原件和来源关系，在 rehearse.sources 只列出已认领的来源路径，排除目标。"
      );
    const hasSourceRecord = new Set(
      replica.records?.filter((file) => file.role !== "target").map((file) => file.path)
    );
    const mixed = new Set(
      replica.records
        ?.filter((file) => hasSourceRecord.has(file.path) && Boolean(file.docScope))
        .map((file) => file.path)
    );
    const names =
      files.sources ??
      [...roles].filter(([path, role]) => role !== "target" || mixed.has(path)).map(([path]) => path);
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
        if (replica.explicitTargets.has(path) && !mixed.has(path))
          throw new Error("请只选本期来源，目标仅用于生成后核对。");
        selected.add(path);
      }
      const references: string[] = [];
      for (const file of files.references ?? []) {
        const { path } = await resolveAuthorizedOfficePath({
          projectRoot: lease.dir,
          rawPath: shield?.unmask(file) ?? file,
          mode: "read",
          protectedFilePatterns: policy?.protectedFilePatterns,
        });
        references.push(path);
      }
      if (!selected.size && !references.length)
        throw new Error(
          "尚无彩排来源。请从用户提供的材料中认领实际来源，项目文件可在 rehearse.sources 中指定。"
        );
      const scopedSelectedPaths = new Set(
        replica.records
          ?.filter((item) => selected.has(item.path) && Boolean(item.docScope))
          .map((item) => item.path)
      );
      const selections = replica.records?.filter((item) => scopedSelectedPaths.has(item.path)) ?? [];
      return { sources: [...selected], references, selections };
    } finally {
      lease.release();
    }
  }
  const run: NonNullable<ReviewContext["rehearse"]> = async (draft, files) => {
    const { runReplicationRehearsal } = await import("./ReplicationRehearsal.js");
    return runReplicationRehearsal({
      ...options,
      runId: replica.runId,
      draft,
      ...(await resolve(files)),
      generate: (task) => options.generate(cleanGeneration(task, shield, options.localOnly)),
    });
  };
  run.sourceRevision = async (files) => {
    const { sources, references, selections } = await resolve(files);
    const hash = createHash("sha256").update(
      JSON.stringify([
        sources,
        references,
        selections.map(({ path, role, docScope }) => [path, role, docScope]),
      ])
    );
    for (const path of [...sources, ...references])
      hash.update((await documentIdentity(path, signal)).revision);
    return hash.digest("hex");
  };
  return run;
}
