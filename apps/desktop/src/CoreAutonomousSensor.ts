import { basename } from "node:path";
import { type Binding, hash, type Original } from "@veloom/context-loom/core/Contracts.js";
import type { PluginManifest } from "@veloom/shared";
import type { ConnectorReadEffect } from "@veloom/shared/ConnectorReadTypes.js";
import type { MailAccountConfig } from "@veloom/shared/OfficeConnectorTypes.js";
import {
  buildCollectionPlanPrompt,
  extractPlannedCommands,
  MAX_AUTONOMOUS_COMMANDS,
  normalizeCommandOutputToOriginals,
  parseJsonObjectLoose,
  type PlannedReadCommand,
  redactAutonomousText,
} from "./CoreAutonomousPlan.js";
import {
  type AutonomousCollectorComplete,
  type AutonomousPlanCacheEntry,
  type AutonomousRead,
  authorizedRead,
  type DiscoveredIdentity,
  extractReadOnlySkillExcerpt,
  isMetaInspectionCommand,
  isSafeReadOnlyCliArgv,
  loadSkillGuidesForCli,
  materializeArgv,
  type SkillGuideEntry,
  skillGuidesFingerprint,
} from "./CoreAutonomousSkillGuard.js";
import { cliOutput, type Program, program } from "./CoreConnectorProcess.js";
import { ConnectorIssue, record, type Session } from "./CoreConnectorSession.js";

export {
  extractReadOnlySkillExcerpt,
  isSafeReadOnlyCliArgv,
  loadSkillGuidesForCli,
  skillGuidesFingerprint,
  type AutonomousCollectorComplete,
  type AutonomousPlanCacheEntry,
  type DiscoveredIdentity,
  type SkillGuideEntry,
};

const AUTONOMOUS_PLAN_CACHE_TTL_MS = 6 * 60 * 60_000;

/**
 * Execute a bounded, Skill-aware, strictly read-only autonomous collection pass for a CLI plugin.
 */
export async function runAutonomousCliCollection(params: {
  binding: Binding;
  programSpec: Program;
  commandBase: string;
  profile?: string;
  profileFlag?: string;
  ownerName?: string;
  coveredBuiltInSources?: readonly string[];
  guides: readonly SkillGuideEntry[];
  reads: readonly AutonomousRead[];
  chatDispatch?: import("./CoreConnectorSession.js").ChatDispatchBindingSpec;
  from: string;
  until: string;
  session: Session;
  complete: AutonomousCollectorComplete;
  verifyActor?: () => Promise<void>;
  planCache?: Map<string, AutonomousPlanCacheEntry>;
  checkEffects?: (effects: ConnectorReadEffect[]) => void;
}): Promise<{ items: Original[]; gaps: string[] }> {
  const {
    binding,
    programSpec,
    commandBase,
    profile,
    profileFlag,
    ownerName,
    coveredBuiltInSources,
    guides,
    reads,
    chatDispatch,
    from,
    until,
    session,
    complete,
    verifyActor,
    planCache,
  } = params;
  const itemsByObject = new Map<string, Original>();
  const gaps: string[] = [];
  if (!guides.length || !reads.length) {
    gaps.push("未发现包含可用只读命令语法的本地技能文档");
    return { items: [], gaps };
  }

  let executedCount = 0;
  let succeededCount = 0;
  const executedSigs = new Set<string>();
  const roundSummaries: string[] = [];
  const commandConcurrency = 3;

  const executeBatch = async (planned: PlannedReadCommand[]) => {
    for (const cmd of planned) {
      executedSigs.add(JSON.stringify(cmd.argv));
      executedCount += 1;
    }
    type CmdOutcome =
      | { ok: true; cmd: PlannedReadCommand; produced: Original[]; summary: string }
      | { ok: false; gap: string }
      | { ok: false; fatal: unknown };
    const outcomes: Array<CmdOutcome | undefined> = new Array(planned.length);
    let cursor = 0;
    const workerCount = Math.min(commandConcurrency, planned.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < planned.length) {
          const idx = cursor;
          cursor += 1;
          const cmd = planned[idx]!;
          try {
            session.check();
            if (verifyActor) await verifyActor();
            const read = authorizedRead(reads, commandBase, cmd.argv, from, until);
            if (!read) throw new ConnectorIssue("命令不在本次只读声明中");
            params.checkEffects?.([...(read.effects ?? []), ...cmd.effects]);
            const output = await cliOutput(session, programSpec, cmd.argv, {
              timeoutMs: 60_000,
              isolateTimeout: true,
            });
            if (verifyActor) await verifyActor();
            const produced = normalizeCommandOutputToOriginals({
              binding,
              commandBase,
              cmd,
              rawOutput: output,
              from,
              until,
              profileFlag,
              chatDispatch,
            });
            outcomes[idx] = {
              ok: true,
              cmd,
              produced,
              summary: `Command: ${commandBase} ${cmd.argv.join(" ")}\nResult preview:\n${redactAutonomousText(output.trim()).slice(0, 1200)}`,
            };
          } catch (err) {
            if (session.signal.aborted) {
              outcomes[idx] = { ok: false, fatal: err };
              return;
            }
            const msg = err instanceof ConnectorIssue ? err.message : "命令执行失败";
            outcomes[idx] = { ok: false, gap: `${cmd.purpose}：${msg}` };
          }
        }
      })
    );
    const batchSucceeded: PlannedReadCommand[] = [];
    const batchGaps: string[] = [];
    for (const outcome of outcomes) {
      if (!outcome) continue;
      if ("fatal" in outcome) throw outcome.fatal;
      if (outcome.ok) {
        succeededCount += 1;
        batchSucceeded.push(outcome.cmd);
        for (const item of outcome.produced) {
          const prev = itemsByObject.get(item.object);
          if (!prev || item.text.length >= prev.text.length) {
            itemsByObject.set(item.object, item);
          }
        }
        roundSummaries.push(outcome.summary);
      } else {
        batchGaps.push(outcome.gap);
      }
    }
    return { batchSucceeded, batchGaps };
  };

  const planFingerprint = hash(
    "autonomous-plan-v2",
    reads,
    binding.source,
    commandBase,
    profile ?? "",
    skillGuidesFingerprint(guides),
    coveredBuiltInSources ?? []
  );
  const cached = planCache?.get(binding.source);
  if (
    cached &&
    cached.fingerprint === planFingerprint &&
    cached.expiresAt > Date.now() &&
    cached.commands.length
  ) {
    const replayed: PlannedReadCommand[] = [];
    let consentRevoked = false;
    for (const entry of cached.commands) {
      const argv = materializeArgv(entry.argvTemplate, from, until);
      const read = authorizedRead(reads, commandBase, argv, from, until);
      if (read && !isMetaInspectionCommand(argv, profileFlag)) {
        try {
          params.checkEffects?.([...(read.effects ?? []), ...entry.effects]);
        } catch {
          planCache!.delete(binding.source);
          consentRevoked = true;
          break;
        }
        replayed.push({ argv, template: read.argvTemplate, purpose: entry.purpose, effects: entry.effects });
      }
    }
    if (!consentRevoked && replayed.length === cached.commands.length) {
      const { batchSucceeded, batchGaps } = await executeBatch(replayed.slice(0, MAX_AUTONOMOUS_COMMANDS));
      if (batchGaps.length === 0 && batchSucceeded.length > 0) {
        cached.expiresAt = Date.now() + AUTONOMOUS_PLAN_CACHE_TTL_MS;
        return { items: [...itemsByObject.values()], gaps };
      }
      planCache!.delete(binding.source);
      if (batchSucceeded.length > 0) {
        gaps.push(...batchGaps);
        return { items: [...itemsByObject.values()], gaps };
      }
      // Every cached command failed; reset and fall through to fresh AI planning.
      executedCount = 0;
      executedSigs.clear();
    }
  }

  // Invalid, stale or incomplete command lists must not be offered to the probe planner.
  if (cached) planCache?.delete(binding.source);
  for (let round = 0; round < 2 && executedCount < MAX_AUTONOMOUS_COMMANDS; round += 1) {
    session.check();
    const req = buildCollectionPlanPrompt({
      pluginLabel: binding.label,
      commandBase,
      from,
      until,
      ownerName,
      coveredBuiltInSources,
      guides,
      reads,
      priorObservations: round > 0 ? roundSummaries.join("\n\n").slice(0, 6000) : undefined,
    });
    const planResp = await complete(req, session.signal);
    if (planResp.rejected || !planResp.text.trim()) {
      if (round === 0) gaps.push(planResp.rejected || "自主采集规划未返回有效结果");
      break;
    }
    const planned = extractPlannedCommands(
      planResp.text,
      reads,
      from,
      until,
      commandBase,
      profile,
      profileFlag,
      params.checkEffects
    )
      .filter((c) => !executedSigs.has(JSON.stringify(c.argv)))
      .slice(0, MAX_AUTONOMOUS_COMMANDS - executedCount);
    if (!planned.length) break;

    const { batchSucceeded, batchGaps } = await executeBatch(planned);
    gaps.push(...batchGaps);
    if (round === 0 && planCache && batchSucceeded.length > 0) {
      planCache.set(binding.source, {
        fingerprint: planFingerprint,
        expiresAt: Date.now() + AUTONOMOUS_PLAN_CACHE_TTL_MS,
        commands: batchSucceeded.map((cmd) => ({
          argvTemplate: cmd.template.slice(),
          effects: cmd.effects,
          purpose: cmd.purpose,
        })),
      });
    }
  }

  // Never report complete: true with 0 executed commands, which would cause Journal to retire historical items.
  if (succeededCount === 0 && gaps.length === 0) {
    gaps.push("本轮未规划出可执行的只读采集命令，保留既有记录");
  }

  return { items: [...itemsByObject.values()], gaps };
}

function stripUnboundPlaceholderPairs(args: readonly string[], profile?: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const cur = args[i];
    if (cur.includes("{{profile}}") && profile) {
      out.push(cur.replaceAll("{{profile}}", profile));
      continue;
    }
    if (cur.includes("{{")) {
      if (out.length > 0 && out[out.length - 1].startsWith("-") && !out[out.length - 1].includes("=")) {
        out.pop();
      }
      continue;
    }
    out.push(cur);
  }
  return out;
}

/**
 * Best-effort, strictly read-only owner identity discovery from configured Mail accounts
 * and enabled/auto-discovered CLI plugins using their declarative authProbe / identityArgs.
 */
export async function discoverOwnerIdentity(params: {
  mailAccounts?: readonly Pick<MailAccountConfig, "enabled" | "name" | "email">[];
  plugins?: readonly PluginManifest[];
  resolveProgram?: (plugin: PluginManifest) => Promise<Program | null>;
  searchDirs?: string[];
}): Promise<DiscoveredIdentity | null> {
  const candidates: PluginManifest[] = [...(params.plugins ?? []).filter((p) => p.enabled && p.cli?.command)];

  const { Session: ConnSession } = await import("./CoreConnectorSession.js");
  for (const plugin of candidates) {
    if (!plugin.cli?.command) continue;
    const cmdBase = basename(plugin.cli.command).toLowerCase();
    const profileKey = plugin.cli.authProbe?.profileSettingKey || "defaultProfile";
    const configuredProfile = plugin.settings?.[profileKey]?.trim() || undefined;
    const rawProbes: string[][] = [
      ...(plugin.cli.authProbe?.profileListArgs?.length ? [plugin.cli.authProbe.profileListArgs] : []),
      ...(plugin.cli.authProbe?.statusArgs?.length ? [plugin.cli.authProbe.statusArgs] : []),
      ...(plugin.cli.identityArgs?.length ? [plugin.cli.identityArgs] : []),
    ];
    const probeCandidates: string[][] = [];
    const seenArgs = new Set<string>();
    for (const rawArgs of rawProbes) {
      const staticArgs = stripUnboundPlaceholderPairs(rawArgs, configuredProfile);
      if (!staticArgs.length) continue;
      const sig = JSON.stringify(staticArgs);
      if (seenArgs.has(sig)) continue;
      seenArgs.add(sig);
      probeCandidates.push(staticArgs);
    }
    if (!probeCandidates.length) continue;

    const spec = params.resolveProgram
      ? await params.resolveProgram(plugin).catch(() => null)
      : await program(plugin.cli.command, [], {}, params.searchDirs ?? [], {
          keychainFallbackEnv: plugin.cli.keychainFallbackEnv,
        }).catch(() => null);
    if (!spec) continue;

    for (const args of probeCandidates) {
      if (!isSafeReadOnlyCliArgv(args, cmdBase, probeCandidates)) continue;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3500);
      const sess = new ConnSession(controller.signal, undefined, true);
      try {
        const raw = await cliOutput(sess, spec, args);
        const parsed = parseJsonObjectLoose(raw);
        if (!parsed) continue;
        const data = (
          record(parsed.data) ? parsed.data : record(parsed.result) ? parsed.result : parsed
        ) as Record<string, unknown>;
        let profileRow: Record<string, unknown> | undefined;
        const profilesList = Array.isArray(data.profiles) ? data.profiles.filter(record) : [];
        if (profilesList.length > 0) {
          profileRow =
            (configuredProfile ? profilesList.find((p) => p.profile === configuredProfile) : undefined) ??
            profilesList.find((p) => p.isCurrent === true || p.isOrgCurrent === true) ??
            profilesList.find((p) => p.isPrimary === true) ??
            profilesList[0];
        }
        const user = profileRow ?? (record(data.user) ? (data.user as Record<string, unknown>) : data);
        const name = [
          user.name,
          user.nick,
          user.nickName,
          user.displayName,
          user.userName,
          user.user_name,
          data.userName,
          data.user_name,
          data.name,
        ]
          .find((v): v is string => typeof v === "string" && v.trim().length > 0)
          ?.trim();
        const role = [
          user.title,
          user.position,
          user.jobTitle,
          user.department,
          user.deptName,
          user.corpName,
          user.corp_name,
          data.corpName,
          data.corp_name,
        ]
          .find((v): v is string => typeof v === "string" && v.trim().length > 0)
          ?.trim();
        const email = [user.email, user.orgEmail, data.email]
          .find((v): v is string => typeof v === "string" && v.includes("@"))
          ?.trim();
        const accountId = [
          user.userId,
          user.user_id,
          user.userid,
          user.id,
          data.userId,
          data.user_id,
          data.accountId,
          data.account_id,
        ]
          .find((v): v is string => typeof v === "string" && v.trim().length > 0)
          ?.trim();
        if (name) {
          return { name, role, email, accountId, source: plugin.name || cmdBase };
        }
      } catch {
        // Best-effort read-only probe; fall through quietly
      } finally {
        clearTimeout(timer);
        sess.close();
      }
    }
  }

  const mail = (params.mailAccounts ?? []).find((a) => a.enabled && (a.name?.trim() || a.email?.trim()));
  if (mail) {
    const fallbackName = mail.name?.trim() || mail.email.split("@")[0]?.trim() || "";
    if (fallbackName) {
      return { name: fallbackName, email: mail.email, source: "邮箱配置" };
    }
  }

  return null;
}
