import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type ReleaseTarget = "macos" | "windows" | "linux";

export interface ReleasePreflightOptions {
  repoRoot?: string;
  target?: ReleaseTarget;
  strict?: boolean;
  env?: NodeJS.ProcessEnv;
  expectedTag?: string;
}

export interface ReleasePreflightReport {
  status: "ok" | "failed";
  target: ReleaseTarget;
  strict: boolean;
  version: string | null;
  electronVersion: string | null;
  signedReady: boolean;
  notarizationReady: boolean;
  updateFeedUrl: string | null;
  warnings: string[];
  errors: string[];
}

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function detectDefaultReleaseTarget(platform: NodeJS.Platform = process.platform): ReleaseTarget {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  return "linux";
}

function hasNonEmpty(env: NodeJS.ProcessEnv, key: string): boolean {
  return Boolean(env[key]?.trim());
}

export function verifyReleaseReadiness(options: ReleasePreflightOptions = {}): ReleasePreflightReport {
  const repoRoot = options.repoRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const target = options.target ?? detectDefaultReleaseTarget();
  const strict = Boolean(options.strict);
  const env = options.env ?? process.env;
  const warnings: string[] = [];
  const errors: string[] = [];

  let version: string | null = null;
  let electronVersion: string | null = null;

  const pkgPath = join(repoRoot, "package.json");
  if (!existsSync(pkgPath)) {
    errors.push(`Missing package.json at ${pkgPath}`);
  } else {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        version?: unknown;
        devDependencies?: Record<string, string>;
        dependencies?: Record<string, string>;
      };
      if (typeof pkg.version === "string" && SEMVER_RE.test(pkg.version.trim())) {
        version = pkg.version.trim();
      } else {
        errors.push(`Invalid semver version in package.json: ${String(pkg.version ?? "")}`);
      }
      electronVersion = pkg.devDependencies?.electron ?? pkg.dependencies?.electron ?? null;
      if (!electronVersion) {
        errors.push("Missing electron version in package.json dependencies/devDependencies");
      }
    } catch (err) {
      errors.push(`Failed to parse package.json: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const lockPath = join(repoRoot, "package-lock.json");
  if (existsSync(lockPath)) {
    try {
      const lock = JSON.parse(readFileSync(lockPath, "utf8")) as {
        version?: string;
        packages?: Record<string, { version?: string }>;
      };
      if (version && lock.version && lock.version !== version) {
        warnings.push(`package-lock.json version (${lock.version}) differs from package.json (${version})`);
      }
      const lockedElectron = lock.packages?.["node_modules/electron"]?.version;
      if (!lockedElectron) {
        warnings.push("package-lock.json does not contain a resolved node_modules/electron entry");
      }
    } catch (err) {
      warnings.push(`Could not parse package-lock.json: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const isTagRef =
    env.GITHUB_REF_TYPE === "tag" ||
    (!env.GITHUB_REF_TYPE && Boolean(env.GITHUB_REF?.startsWith("refs/tags/")));
  const rawTag =
    options.expectedTag ??
    (isTagRef && env.GITHUB_REF_NAME?.startsWith("v") ? env.GITHUB_REF_NAME : undefined);
  if (rawTag && version) {
    const expected = `v${version}`;
    if (rawTag !== expected) {
      errors.push(`Release tag ${rawTag} does not match package.json version (${expected})`);
    }
  }

  const updateFeedUrl = env.VELOOM_UPDATE_FEED_URL?.trim() || null;
  if (updateFeedUrl) {
    try {
      const parsed = new URL(updateFeedUrl);
      if (parsed.protocol !== "https:") {
        errors.push(`VELOOM_UPDATE_FEED_URL must use https:// (got ${parsed.protocol})`);
      }
    } catch {
      errors.push(`VELOOM_UPDATE_FEED_URL is not a valid URL: ${updateFeedUrl}`);
    }
  }

  let signedReady = false;
  let notarizationReady = true;

  if (target === "macos") {
    const entitlementsPath = join(repoRoot, "apps/desktop/build/entitlements.mac.plist");
    if (!existsSync(entitlementsPath)) {
      const msg = `Missing macOS Hardened Runtime entitlements file: ${entitlementsPath}`;
      if (strict) errors.push(msg);
      else warnings.push(msg);
    }
    const helperEntitlementsPath = join(repoRoot, "apps/desktop/build/entitlements.mac.helper.plist");
    if (!existsSync(helperEntitlementsPath)) {
      const msg = `Missing macOS non-TCC helper entitlements file: ${helperEntitlementsPath}`;
      if (strict) errors.push(msg);
      else warnings.push(msg);
    }
    signedReady = hasNonEmpty(env, "APPLE_SIGNING_IDENTITY");
    const hasCscLink = hasNonEmpty(env, "CSC_LINK");
    const hasCscPassword = hasNonEmpty(env, "CSC_KEY_PASSWORD");
    if (hasCscLink && !hasCscPassword) {
      errors.push("macOS CSC_LINK requires paired CSC_KEY_PASSWORD");
    }
    if (strict && hasNonEmpty(env, "CI") && (!hasCscLink || !hasCscPassword)) {
      errors.push("Strict macOS CI signing requires CSC_LINK and CSC_KEY_PASSWORD");
    }

    const hasAppleIdNotary =
      hasNonEmpty(env, "APPLE_ID") &&
      hasNonEmpty(env, "APPLE_APP_SPECIFIC_PASSWORD") &&
      hasNonEmpty(env, "APPLE_TEAM_ID");
    const hasApiKeyNotary =
      hasNonEmpty(env, "APPLE_API_KEY") &&
      hasNonEmpty(env, "APPLE_API_KEY_ID") &&
      hasNonEmpty(env, "APPLE_API_ISSUER");
    notarizationReady = hasAppleIdNotary || hasApiKeyNotary;

    if (!signedReady) {
      const msg = "macOS signing credentials not configured (APPLE_SIGNING_IDENTITY)";
      if (strict) errors.push(msg);
      else warnings.push(msg);
    }
    if (!notarizationReady) {
      const msg =
        "macOS notarization credentials not configured (APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID or APPLE_API_KEY triplet)";
      if (strict) errors.push(msg);
      else warnings.push(msg);
    }
  } else if (target === "windows") {
    const hasCsc = hasNonEmpty(env, "CSC_LINK") && hasNonEmpty(env, "CSC_KEY_PASSWORD");
    const hasWinCsc = hasNonEmpty(env, "WIN_CSC_LINK") && hasNonEmpty(env, "WIN_CSC_KEY_PASSWORD");
    signedReady = hasWinCsc || hasCsc;
    if (!signedReady) {
      const msg =
        "Windows Authenticode signing credentials not configured (WIN_CSC_LINK + WIN_CSC_KEY_PASSWORD or CSC_LINK + CSC_KEY_PASSWORD)";
      if (strict) errors.push(msg);
      else warnings.push(msg);
    }
    const winTimestampUrl = env.WIN_TIMESTAMP_URL?.trim();
    if (winTimestampUrl) {
      try {
        const parsed = new URL(winTimestampUrl);
        if (parsed.protocol !== "https:") {
          errors.push(`WIN_TIMESTAMP_URL must use https:// (got ${parsed.protocol})`);
        }
      } catch {
        errors.push(`WIN_TIMESTAMP_URL is not a valid URL: ${winTimestampUrl}`);
      }
    }
  } else {
    signedReady = hasNonEmpty(env, "GPG_SIGNING_KEY");
    if (!signedReady) {
      if (strict) {
        errors.push("Strict Linux release requires GPG_SIGNING_KEY");
      } else {
        warnings.push("Linux package signing key (GPG_SIGNING_KEY) is optional and not set");
      }
    }
  }

  return {
    status: errors.length === 0 ? "ok" : "failed",
    target,
    strict,
    version,
    electronVersion,
    signedReady,
    notarizationReady,
    updateFeedUrl,
    warnings,
    errors,
  };
}

function parseCliArgs(argv: string[]): ReleasePreflightOptions {
  const opts: ReleasePreflightOptions = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--strict") {
      opts.strict = true;
    } else if (arg === "--target" && argv[i + 1]) {
      const val = argv[++i];
      if (val === "macos" || val === "windows" || val === "linux") {
        opts.target = val;
      } else {
        throw new Error(`Unsupported --target value: ${val} (expected macos | windows | linux)`);
      }
    } else if (arg === "--tag" && argv[i + 1]) {
      opts.expectedTag = argv[++i];
    }
  }
  return opts;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseCliArgs(process.argv.slice(2));
  const report = verifyReleaseReadiness(opts);
  if (report.status === "failed") {
    console.error(JSON.stringify(report, null, 2));
    process.exit(1);
  }
  console.log(JSON.stringify(report));
}
