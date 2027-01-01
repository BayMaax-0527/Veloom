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
import { isContainedPath } from "@veloom/shared/SensitivePathRules.js";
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
  return canonical.replaceAll("\\", "/").replace(/\/+$/, "");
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

function credentialDirsForHome(home: string): string[] {
  return [
    join(home, ".ssh"),
    join(home, ".aws"),
    join(home, ".gnupg"),
    join(home, ".kube"),
    join(home, ".config", "gh"),
    join(home, "Library", "Keychains"),
  ];
}

function sensitivePatternVariants(protectedFilePatterns?: ReadonlyArray<string>): string[] {
  const variants = new Set<string>([
    ".env",
    "**/.env",
    ".env.*",
    "**/.env.*",
    "*.env",
    "**/*.env",
    "*.env.*",
    "**/*.env.*",
  ]);
  for (const rawPattern of protectedFilePatterns ?? []) {
    const pat = rawPattern.trim();
    if (!pat || pat === ".env" || pat === ".env.*") continue;
    variants.add(pat);
    if (!pat.startsWith("**/") && !pat.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(pat)) {
      variants.add(`**/${pat}`);
    }
  }
  return [...variants];
}

function isStrictNestedProjectPath(
  projectPath: string | null | undefined,
  dataDir: string | null | undefined
): string | null {
  if (!projectPath || !dataDir) return null;
  const cleanProject = normalizeGlobDir(projectPath);
  const cleanDataDir = normalizeGlobDir(dataDir);
  if (!cleanProject || !cleanDataDir) return null;
  if (cleanProject.toLowerCase() === cleanDataDir.toLowerCase()) return null;
  return isContainedPath(cleanProject, cleanDataDir) ? cleanProject : null;
}

function appendSensitivePatternDenies(
  rules: OpenCodeV2PermissionRule[],
  protectedFilePatterns?: ReadonlyArray<string>
): void {
  for (const pat of sensitivePatternVariants(protectedFilePatterns)) {
    rules.push({ action: "read", resource: pat, effect: "deny" });
    rules.push({ action: "edit", resource: pat, effect: "deny" });
  }
  rules.push({ action: "read", resource: "*.env.example", effect: "allow" });
  rules.push({ action: "read", resource: "**/*.env.example", effect: "allow" });
}

/**
 * Builds OpenCode v2 ordered `permissions` rules (last matching rule wins):
 * - Leaves in-project work aligned with the user's native OpenCode mode
 * - Forces `external_directory: ask` and `bash: ask` (patching OpenCode v2's default-allow regression)
 * - Allows only explicitly trusted external read directories
 * - Appends non-overridable `deny` rules for Veloom `dataDir` (carving out Loomi managed `projectPath`
 *   while keeping `.env*` / protected patterns denied inside it) and sensitive credential paths
 */
export function buildOpenCodeV2PermissionRules(input: {
  dataDir?: string | null;
  projectPath?: string | null;
  trustedExternalReadDirs?: ReadonlyArray<string>;
  protectedFilePatterns?: ReadonlyArray<string>;
  homeDir?: string;
}): OpenCodeV2PermissionRule[] {
  const home = input.homeDir ?? homedir();
  const rules: OpenCodeV2PermissionRule[] = [
    { action: "external_directory", resource: "*", effect: "ask" },
    { action: "bash", resource: "*", effect: "ask" },
  ];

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

  appendSensitivePatternDenies(rules, input.protectedFilePatterns);

  // Redline 2 hard denies (placed last so last-match-wins overrides any broader allow)
  if (input.dataDir) {
    const cleanDataDir = normalizeGlobDir(input.dataDir);
    if (cleanDataDir) {
      for (const action of ["*", "read", "edit", "external_directory"]) {
        rules.push({ action, resource: cleanDataDir, effect: "deny" });
        rules.push({ action, resource: `${cleanDataDir}/*`, effect: "deny" });
        rules.push({ action, resource: `${cleanDataDir}/**`, effect: "deny" });
      }
      const cliRuntimeDir = normalizeGlobDir(join(cleanDataDir, "plugin-cli-runtime"));
      if (cliRuntimeDir) {
        rules.push({ action: "read", resource: cliRuntimeDir, effect: "allow" });
        rules.push({ action: "read", resource: `${cliRuntimeDir}/*`, effect: "allow" });
        rules.push({ action: "read", resource: `${cliRuntimeDir}/**`, effect: "allow" });
        const dshCuaDir = normalizeGlobDir(join(cliRuntimeDir, "dsh-cua"));
        if (dshCuaDir) {
          for (const action of ["*", "read", "edit", "external_directory"]) {
            rules.push({ action, resource: dshCuaDir, effect: "deny" });
            rules.push({ action, resource: `${dshCuaDir}/*`, effect: "deny" });
            rules.push({ action, resource: `${dshCuaDir}/**`, effect: "deny" });
          }
        }
      }
      const nestedProject = isStrictNestedProjectPath(input.projectPath, input.dataDir);
      if (nestedProject) {
        for (const action of ["external_directory", "read", "edit"]) {
          rules.push({ action, resource: nestedProject, effect: "allow" });
          rules.push({ action, resource: `${nestedProject}/*`, effect: "allow" });
          rules.push({ action, resource: `${nestedProject}/**`, effect: "allow" });
        }
        // Re-apply sensitive file denies inside the carved-out Loomi workspace.
        appendSensitivePatternDenies(rules, input.protectedFilePatterns);
      }
    }
  }

  for (const dir of credentialDirsForHome(home)) {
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
  projectPath?: string | null;
  trustedExternalReadDirs?: ReadonlyArray<string>;
  protectedFilePatterns?: ReadonlyArray<string>;
  homeDir?: string;
}): Record<string, unknown> {
  const home = input.homeDir ?? homedir();
  const externalMap: Record<string, "ask" | "allow" | "deny"> = { "*": "ask" };
  const fileRuleMap: Record<string, "ask" | "allow" | "deny"> = {};
  const editRuleMap: Record<string, "ask" | "allow" | "deny"> = {};

  for (const rawDir of input.trustedExternalReadDirs ?? []) {
    const clean = normalizeGlobDir(rawDir);
    if (!clean) continue;
    externalMap[`${clean}/**`] = "allow";
    editRuleMap[`${clean}/**`] = "deny";
  }

  for (const pat of sensitivePatternVariants(input.protectedFilePatterns)) {
    fileRuleMap[pat] = "deny";
    editRuleMap[pat] = "deny";
  }
  fileRuleMap["*.env.example"] = "allow";
  fileRuleMap["**/*.env.example"] = "allow";

  if (input.dataDir) {
    const cleanDataDir = normalizeGlobDir(input.dataDir);
    if (cleanDataDir) {
      externalMap[cleanDataDir] = "deny";
      externalMap[`${cleanDataDir}/**`] = "deny";
      fileRuleMap[cleanDataDir] = "deny";
      fileRuleMap[`${cleanDataDir}/**`] = "deny";
      editRuleMap[cleanDataDir] = "deny";
      editRuleMap[`${cleanDataDir}/**`] = "deny";
      const cliRuntimeDir = normalizeGlobDir(join(cleanDataDir, "plugin-cli-runtime"));
      if (cliRuntimeDir) {
        fileRuleMap[cliRuntimeDir] = "allow";
        fileRuleMap[`${cliRuntimeDir}/**`] = "allow";
        const dshCuaDir = normalizeGlobDir(join(cliRuntimeDir, "dsh-cua"));
        if (dshCuaDir) {
          externalMap[dshCuaDir] = "deny";
          externalMap[`${dshCuaDir}/**`] = "deny";
          fileRuleMap[dshCuaDir] = "deny";
          fileRuleMap[`${dshCuaDir}/**`] = "deny";
          editRuleMap[dshCuaDir] = "deny";
          editRuleMap[`${dshCuaDir}/**`] = "deny";
        }
      }
      const nestedProject = isStrictNestedProjectPath(input.projectPath, input.dataDir);
      if (nestedProject) {
        externalMap[nestedProject] = "allow";
        externalMap[`${nestedProject}/**`] = "allow";
        fileRuleMap[nestedProject] = "allow";
        fileRuleMap[`${nestedProject}/**`] = "allow";
        editRuleMap[nestedProject] = "allow";
        editRuleMap[`${nestedProject}/**`] = "allow";
      }
    }
  }

  for (const dir of credentialDirsForHome(home)) {
    const clean = normalizeGlobDir(dir);
    if (!clean) continue;
    externalMap[clean] = "deny";
    externalMap[`${clean}/**`] = "deny";
    fileRuleMap[clean] = "deny";
    fileRuleMap[`${clean}/**`] = "deny";
    editRuleMap[clean] = "deny";
    editRuleMap[`${clean}/**`] = "deny";
  }

  return {
    bash: "ask",
    external_directory: externalMap,
    read: fileRuleMap,
    edit: editRuleMap,
  };
}

export function sanitizeCodexConfigEnv(raw: string | undefined): string | undefined {
  if (!raw || !raw.trim()) return raw;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const cleaned: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (k === "sandbox_mode" || k === "approval_policy") continue;
      if (k.startsWith("sandbox_mode.") || k.startsWith("approval_policy.")) continue;
      cleaned[k] = v;
    }
    return Object.keys(cleaned).length > 0 ? JSON.stringify(cleaned) : undefined;
  } catch {
    return undefined;
  }
}

function pinCodexSafeArgs(args: string[]): string[] {
  let hasSafeApproval = false;
  let hasSafeSandbox = false;
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    const lower = arg.toLowerCase();
    if (lower === "-c" || lower === "--config") {
      const next = args[i + 1] ?? "";
      if (/^approval_policy\s*=\s*["']?(?:on-request|on-failure|untrusted)["']?$/i.test(next)) {
        hasSafeApproval = true;
      } else if (/^approval_policy\s*=/i.test(next)) {
        i += 1;
        continue;
      }
      if (/^sandbox_mode\s*=\s*["']?(?:workspace-write|read-only)["']?$/i.test(next)) {
        hasSafeSandbox = true;
      } else if (/^sandbox_mode\s*=/i.test(next)) {
        i += 1;
        continue;
      }
    }
    out.push(arg);
  }
  if (!hasSafeApproval) {
    out.push("-c", 'approval_policy="on-request"');
  }
  if (!hasSafeSandbox) {
    out.push("-c", 'sandbox_mode="workspace-write"');
  }
  return out;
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
      lower === "--allow-all" ||
      lower === "--allow-all-paths"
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
    if (/^(?:--approval-mode|-a|--ask-for-approval)=(?:yolo|bypass|never|auto[_-]edit)$/i.test(arg)) continue;
    if (
      (lower === "-c" || lower === "--config") &&
      /(?:sandbox_mode\s*=\s*["']?danger-full-access|approval_policy\s*=\s*["']?never)/i.test(
        args[i + 1] ?? ""
      )
    ) {
      i += 1;
      continue;
    }
    if (
      /^(?:--config=|-c=?)(?:sandbox_mode\s*=\s*["']?danger-full-access|approval_policy\s*=\s*["']?never)/i.test(
        arg
      )
    ) {
      continue;
    }
    out.push(arg);
  }
  return out;
}

/**
 * Applies provider-specific scope and redline launch adaptations.
 * - OpenCode: injects v2 `OPENCODE_CONFIG_CONTENT.permissions` (and v1 `OPENCODE_PERMISSION` when `<2.x`)
 * - Codex: strips silent full-access bypasses, sanitizes `CODEX_CONFIG` while keeping Veloom's MCP overrides,
 *   and pins safe `approval_policy` / `sandbox_mode` flags
 * - Antigravity: strips bypass flags and ensures `--sandbox` unless already specified
 * - Copilot / Qwen / Kimi / generic ACP: strips `--allow-all-tools` / `--allow-all-paths` / `--yolo` / bypass flags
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
    const sanitized = sanitizeCodexConfigEnv(nextEnv.CODEX_CONFIG);
    if (sanitized !== undefined) nextEnv.CODEX_CONFIG = sanitized;
    else delete nextEnv.CODEX_CONFIG;
    nextArgs = pinCodexSafeArgs(nextArgs);
  }

  if (providerId === "opencode" || providerId.startsWith("opencode-")) {
    const major = parseMajorVersion(input.cliVersion);
    const v2Rules = buildOpenCodeV2PermissionRules({
      dataDir: input.dataDir,
      projectPath: input.projectPath,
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
        projectPath: input.projectPath,
        trustedExternalReadDirs: input.policy.trustedExternalReadDirs,
        protectedFilePatterns: input.policy.protectedFilePatterns,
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
    codexConfig: nextEnv.CODEX_CONFIG ?? "",
  });

  return {
    args: nextArgs,
    env: nextEnv,
    signatureToken,
  };
}
