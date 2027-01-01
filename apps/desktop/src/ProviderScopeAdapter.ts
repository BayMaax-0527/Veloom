/**
 * Provider-native scope translation layer for ACP CLI launches.
 *
 * Inspired by T3 Code's provider adapters (`pingdotgg/t3code`, MIT License):
 * translates Veloom's workspace boundary and 4 hard redlines into each supported
 * non-blocked CLI's native startup flags and config env without replacing the user's
 * native CLI mode or over-locking normal in-project work.
 *
 * Strictly complies with `BlockedProviders.ts` (zero Claude/Anthropic handling).
 */
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isBlockedCliProviderId } from "@veloom/shared/BlockedProviders.js";
import type { PermissionPolicy } from "@veloom/shared/Types.js";
import { canonicalPathForContainment } from "./AcpScopePolicy.js";

export interface ProviderScopeLaunchInput {
  readonly providerId: string;
  readonly cliVersion?: string | null;
  readonly args: ReadonlyArray<string>;
  readonly env: Record<string, string | undefined>;
  readonly projectPath: string;
  readonly dataDir?: string | null;
  readonly policy: Pick<PermissionPolicy, "trustedExternalReadDirs" | "protectedFilePatterns">;
}

export interface ProviderScopeLaunchMutation {
  readonly args: string[];
  readonly env: Record<string, string | undefined>;
  readonly signatureToken: string;
}

export interface OpenCodeV2PermissionRule {
  readonly action: string;
  readonly resource: string;
  readonly effect: "allow" | "ask" | "deny";
}

const UNSAFE_SILENT_BYPASS_FLAGS = new Set([
  "--yolo",
  "--dangerously-skip-permissions",
  "--dangerously-bypass-approvals-and-sandbox",
  "--allow-all-tools",
  "--auto-approve",
]);

function parseMajorVersion(versionText?: string | null): number | null {
  if (!versionText) return null;
  const match = /\b(\d+)\.\d+/.exec(versionText);
  if (!match) return null;
  const major = Number(match[1]);
  return Number.isFinite(major) ? major : null;
}

function normalizeGlobDir(dirPath: string): string | null {
  const trimmed = dirPath.trim();
  if (!trimmed || /[*?]/.test(trimmed)) return null;
  const canonical = canonicalPathForContainment(resolve(trimmed)) ?? resolve(trimmed);
  return canonical.replace(/[\\/]+$/, "");
}

function parseJsonObjectSafe(raw: string | undefined): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? { ...(parsed as Record<string, unknown>) }
      : {};
  } catch {
    return {};
  }
}

/**
 * Builds OpenCode v2 ordered `permissions` rules (last matching rule wins):
 * - Leaves in-project work aligned with the user's native OpenCode mode
 * - Forces `external_directory: ask` (patching OpenCode v2's default-allow regression)
 * - Allows only explicitly trusted external read directories
 * - Appends non-overridable `deny` rules for Veloom `dataDir` and sensitive credential paths
 */
export function buildOpenCodeV2PermissionRules(input: {
  dataDir?: string | null;
  trustedExternalReadDirs?: ReadonlyArray<string>;
  protectedFilePatterns?: ReadonlyArray<string>;
  homeDir?: string;
}): OpenCodeV2PermissionRule[] {
  const home = input.homeDir ?? homedir();
  const rules: OpenCodeV2PermissionRule[] = [{ action: "external_directory", resource: "*", effect: "ask" }];

  for (const rawDir of input.trustedExternalReadDirs ?? []) {
    const clean = normalizeGlobDir(rawDir);
    if (!clean) continue;
    rules.push({ action: "external_directory", resource: clean, effect: "allow" });
    rules.push({ action: "external_directory", resource: `${clean}/*`, effect: "allow" });
    rules.push({ action: "external_directory", resource: `${clean}/**`, effect: "allow" });
    // Trusted external directories are read-only; explicitly deny writes/edits to them.
    rules.push({ action: "edit", resource: clean, effect: "deny" });
    rules.push({ action: "edit", resource: `${clean}/*`, effect: "deny" });
    rules.push({ action: "edit", resource: `${clean}/**`, effect: "deny" });
  }

  rules.push({ action: "read", resource: "*.env", effect: "deny" });
  rules.push({ action: "read", resource: "*.env.*", effect: "deny" });
  rules.push({ action: "edit", resource: "*.env", effect: "deny" });
  rules.push({ action: "edit", resource: "*.env.*", effect: "deny" });
  rules.push({ action: "read", resource: "*.env.example", effect: "allow" });

  for (const rawPattern of input.protectedFilePatterns ?? []) {
    const pat = rawPattern.trim();
    if (!pat || pat === ".env" || pat === ".env.*") continue;
    rules.push({ action: "read", resource: pat, effect: "deny" });
    rules.push({ action: "edit", resource: pat, effect: "deny" });
  }

  // Redline 2 hard denies (placed last so last-match-wins overrides any broader allow)
  if (input.dataDir) {
    const cleanDataDir = normalizeGlobDir(input.dataDir);
    if (cleanDataDir) {
      for (const action of ["*", "read", "edit", "external_directory"]) {
        rules.push({ action, resource: cleanDataDir, effect: "deny" });
        rules.push({ action, resource: `${cleanDataDir}/*`, effect: "deny" });
        rules.push({ action, resource: `${cleanDataDir}/**`, effect: "deny" });
      }
    }
  }

  const credentialDirs = [
    join(home, ".ssh"),
    join(home, ".aws"),
    join(home, ".gnupg"),
    join(home, ".kube"),
    join(home, ".config", "gh"),
    join(home, "Library", "Keychains"),
  ];
  for (const dir of credentialDirs) {
    const clean = normalizeGlobDir(dir);
    if (!clean) continue;
    rules.push({ action: "*", resource: clean, effect: "deny" });
    rules.push({ action: "*", resource: `${clean}/**`, effect: "deny" });
  }

  return rules;
}

/**
 * Builds OpenCode v1 `OPENCODE_PERMISSION` compatibility object.
 */
export function buildOpenCodeV1PermissionObject(input: {
  dataDir?: string | null;
  trustedExternalReadDirs?: ReadonlyArray<string>;
}): Record<string, unknown> {
  const externalMap: Record<string, "ask" | "allow" | "deny"> = { "*": "ask" };
  for (const rawDir of input.trustedExternalReadDirs ?? []) {
    const clean = normalizeGlobDir(rawDir);
    if (!clean) continue;
    externalMap[`${clean}/**`] = "allow";
  }
  if (input.dataDir) {
    const cleanDataDir = normalizeGlobDir(input.dataDir);
    if (cleanDataDir) {
      externalMap[`${cleanDataDir}/**`] = "deny";
    }
  }
  return {
    external_directory: externalMap,
  };
}

export function stripSilentBypassArgs(args: ReadonlyArray<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    const lower = arg.toLowerCase();
    if (
      UNSAFE_SILENT_BYPASS_FLAGS.has(lower) ||
      lower === "--no-sandbox" ||
      lower === "--full-auto" ||
      lower === "--allow-all"
    ) {
      continue;
    }
    if ((lower === "--sandbox" || lower === "-s") && args[i + 1]?.toLowerCase() === "danger-full-access") {
      i += 1;
      continue;
    }
    if (/^(?:--sandbox|-s)=danger-full-access$/i.test(arg)) continue;
    if (
      (lower === "--approval-mode" || lower === "-a" || lower === "--ask-for-approval") &&
      /^(?:yolo|bypass|never|auto_edit|auto-edit)$/i.test(args[i + 1] ?? "")
    ) {
      i += 1;
      continue;
    }
    if (/^(?:--approval-mode|-a|--ask-for-approval)=(?:yolo|bypass|never)$/i.test(arg)) continue;
    if (
      (lower === "-c" || lower === "--config") &&
      /(?:sandbox_mode\s*=\s*["']?danger-full-access|approval_policy\s*=\s*["']?never)/i.test(
        args[i + 1] ?? ""
      )
    ) {
      i += 1;
      continue;
    }
    out.push(arg);
  }
  return out;
}

/**
 * Applies provider-specific scope and redline launch adaptations.
 * - OpenCode: injects v2 `OPENCODE_CONFIG_CONTENT.permissions` (and v1 `OPENCODE_PERMISSION` when `<2.x`)
 * - Codex: strips silent full-access bypasses (never nests macOS Seatbelt around `codex-acp`)
 * - Antigravity: strips bypass flags and ensures `--sandbox` unless already specified
 * - Copilot / Qwen / Kimi / generic ACP: strips `--allow-all-tools` / `--yolo` / bypass flags
 */
export function applyProviderScopeLaunchPolicy(input: ProviderScopeLaunchInput): ProviderScopeLaunchMutation {
  const providerId = input.providerId.trim().toLowerCase();
  if (isBlockedCliProviderId(providerId)) {
    return {
      args: [...input.args],
      env: { ...input.env },
      signatureToken: "blocked",
    };
  }

  let nextArgs = stripSilentBypassArgs(input.args);
  const nextEnv: Record<string, string | undefined> = {
    ...input.env,
    ...(input.projectPath ? { PWD: input.projectPath, OLDPWD: input.projectPath } : {}),
  };
  if (providerId === "codex" || providerId.startsWith("codex-")) {
    delete nextEnv.CODEX_CONFIG;
  }

  if (providerId === "opencode" || providerId.startsWith("opencode-")) {
    const major = parseMajorVersion(input.cliVersion);
    const v2Rules = buildOpenCodeV2PermissionRules({
      dataDir: input.dataDir,
      trustedExternalReadDirs: input.policy.trustedExternalReadDirs,
      protectedFilePatterns: input.policy.protectedFilePatterns,
    });
    const existingConfig = parseJsonObjectSafe(nextEnv.OPENCODE_CONFIG_CONTENT);
    const priorRules = Array.isArray(existingConfig.permissions) ? existingConfig.permissions : [];
    const mergedConfig: Record<string, unknown> = {
      ...existingConfig,
      permissions: [...priorRules, ...v2Rules],
    };
    // Emit v1 OPENCODE_PERMISSION fallback both for <2.x AND when cliVersion could not be probed.
    if (major === null || major < 2) {
      const v1Obj = buildOpenCodeV1PermissionObject({
        dataDir: input.dataDir,
        trustedExternalReadDirs: input.policy.trustedExternalReadDirs,
      });
      nextEnv.OPENCODE_PERMISSION = JSON.stringify(v1Obj);
      mergedConfig.permission = {
        ...(existingConfig.permission && typeof existingConfig.permission === "object"
          ? (existingConfig.permission as Record<string, unknown>)
          : {}),
        ...v1Obj,
      };
    }
    nextEnv.OPENCODE_CONFIG_CONTENT = JSON.stringify(mergedConfig);
  } else if (providerId === "antigravity") {
    const hasSandboxFlag = nextArgs.some((a) => a === "--sandbox" || a.startsWith("--sandbox="));
    if (!hasSandboxFlag && nextArgs.includes("acp")) {
      nextArgs = [...nextArgs, "--sandbox"];
    }
  }

  const signatureToken = JSON.stringify({
    providerId,
    args: nextArgs,
    ocConfig: nextEnv.OPENCODE_CONFIG_CONTENT ?? "",
    ocPerm: nextEnv.OPENCODE_PERMISSION ?? "",
  });

  return {
    args: nextArgs,
    env: nextEnv,
    signatureToken,
  };
}
