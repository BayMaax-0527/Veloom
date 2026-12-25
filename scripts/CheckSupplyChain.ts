import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface SupplyChainViolation {
  category: "lockfile-integrity" | "license-compliance" | "workflow-security";
  subject: string;
  detail: string;
}

export interface SupplyChainReport {
  checkedPackages: number;
  checkedWorkflows: number;
  violations: SupplyChainViolation[];
}

/**
 * Explicit allowlist of permissive / weak-copyleft SPDX license identifiers compatible
 * with Veloom's desktop distribution. Unknown, empty, or proprietary strings fail closed.
 */
const ALLOWED_SPDX_LICENSES = new Set([
  "mit",
  "mit-0",
  "mit/x11",
  "isc",
  "0bsd",
  "bsd",
  "bsd-2-clause",
  "bsd-3-clause",
  "bsd-3-clause-clear",
  "bsd-2-clause-patent",
  "apache-2.0",
  "blueoak-1.0.0",
  "zlib",
  "unlicense",
  "cc0-1.0",
  "cc-by-3.0",
  "cc-by-4.0",
  "mpl-2.0",
  "python-2.0",
  "psf-2.0",
  "wtfpl",
  "artistic-2.0",
  "upl-1.0",
  "bsl-1.0",
  "afl-2.1",
  "afl-3.0",
  "ncsa",
  "postgresql",
  "ofl-1.1",
  "lgpl-2.1",
  "lgpl-2.1-only",
  "lgpl-2.1-or-later",
  "lgpl-3.0",
  "lgpl-3.0-only",
  "lgpl-3.0-or-later",
]);

const ALLOWED_SPDX_EXCEPTIONS = new Set([
  "llvm-exception",
  "classpath-exception-2.0",
  "gcc-exception-3.1",
  "bison-exception-2.2",
  "font-exception-2.0",
  "libtool-exception",
  "swift-exception",
  "universal-foss-exception-1.0",
  "u-boot-exception-2.0",
]);

/**
 * Explicitly audited, version-pinned legacy packages whose package-lock.json entry
 * lacks a top-level `license` field (e.g. old npm `licenses: [...]` schema).
 * Any unlisted package or bumped version without a license field fails closed.
 */
export const AUDITED_MISSING_LOCK_LICENSE_PACKAGES: Readonly<
  Record<string, { version: string; auditedLicense: string; reason: string }>
> = {
  "node_modules/buffers": {
    version: "0.1.1",
    auditedLicense: "MIT",
    reason: "Legacy substack package predating SPDX license field (MIT/X11)",
  },
  "node_modules/format": {
    version: "0.2.2",
    auditedLicense: "MIT",
    reason: "Legacy package.json declares `licenses: [{ type: 'MIT' }]` omitted by npm lockfile v3",
  },
};

/** Explicit allowlist for lockfile packages permitted without `resolved` (default empty). */
export const ALLOWED_UNRESOLVED_LOCK_PACKAGES: ReadonlySet<string> = new Set();

/** Explicit allowlist for lockfile packages permitted without strong `integrity` hash (default empty). */
export const ALLOWED_MISSING_INTEGRITY_LOCK_PACKAGES: ReadonlySet<string> = new Set();

const COMMIT_SHA_40_RE = /^[0-9a-f]{40}$/;
const DOCKER_DIGEST_RE = /@sha256:[0-9a-f]{64}$/;

function tokenizeSpdx(expr: string): string[] {
  const tokens: string[] = [];
  const re = /\(|\)|\bAND\b|\bOR\b|\bWITH\b|[^\s()]+/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(expr)) !== null) {
    tokens.push(m[0]!);
  }
  return tokens;
}

function isSingleLicenseTokenAcceptable(token: string): boolean {
  const clean = token
    .trim()
    .replace(/^["']|["']$/g, "")
    .toLowerCase();
  if (!clean) return false;
  return ALLOWED_SPDX_LICENSES.has(clean);
}

export function isLicenseAcceptable(rawLicense: string): boolean {
  const trimmed = rawLicense.trim();
  if (!trimmed) return false;
  const tokens = tokenizeSpdx(trimmed);
  if (tokens.length === 0) return false;
  let pos = 0;
  let syntaxError = false;

  function parseOr(): boolean {
    let acc = parseAnd();
    while (pos < tokens.length && /^OR$/i.test(tokens[pos]!)) {
      pos++;
      const rhs = parseAnd();
      acc = acc || rhs;
    }
    return acc;
  }

  function parseAnd(): boolean {
    let acc = parsePrimary();
    while (pos < tokens.length && /^AND$/i.test(tokens[pos]!)) {
      pos++;
      const rhs = parsePrimary();
      acc = acc && rhs;
    }
    return acc;
  }

  function parsePrimary(): boolean {
    const tok = tokens[pos];
    if (!tok || tok === ")" || /^(?:AND|OR|WITH)$/i.test(tok)) {
      syntaxError = true;
      return false;
    }
    if (tok === "(") {
      pos++;
      const inner = parseOr();
      if (tokens[pos] !== ")") {
        syntaxError = true;
        return false;
      }
      pos++;
      return inner;
    }
    pos++;
    let ok = isSingleLicenseTokenAcceptable(tok);
    if (pos < tokens.length && /^WITH$/i.test(tokens[pos]!)) {
      pos++;
      const exc = tokens[pos];
      if (!exc || exc === "(" || exc === ")" || /^(?:AND|OR|WITH)$/i.test(exc)) {
        syntaxError = true;
        return false;
      }
      pos++;
      const cleanExc = exc
        .trim()
        .replace(/^["']|["']$/g, "")
        .toLowerCase();
      ok = ok && ALLOWED_SPDX_EXCEPTIONS.has(cleanExc);
    }
    return ok;
  }

  const result = parseOr();
  if (syntaxError || pos !== tokens.length) return false;
  return result;
}

function discoverWorkspaceDirs(repoRoot: string, workspacesField: unknown): string[] {
  const patterns: string[] = Array.isArray(workspacesField)
    ? workspacesField.filter((x): x is string => typeof x === "string")
    : workspacesField &&
        typeof workspacesField === "object" &&
        Array.isArray((workspacesField as { packages?: unknown }).packages)
      ? (workspacesField as { packages: unknown[] }).packages.filter(
          (x): x is string => typeof x === "string"
        )
      : [];

  const discovered = new Set<string>();
  for (const rawPattern of patterns) {
    const pattern = rawPattern.replaceAll("\\", "/").replace(/\/+$/, "");
    if (!pattern) continue;
    if (pattern.endsWith("/*")) {
      const parentRel = pattern.slice(0, -2);
      const parentAbs = join(repoRoot, parentRel);
      if (!existsSync(parentAbs)) continue;
      for (const entry of readdirSync(parentAbs, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name)
      )) {
        if (!entry.isDirectory()) continue;
        const wsRel = `${parentRel}/${entry.name}`;
        if (existsSync(join(repoRoot, wsRel, "package.json"))) {
          discovered.add(wsRel);
        }
      }
    } else if (existsSync(join(repoRoot, pattern, "package.json"))) {
      discovered.add(pattern);
    }
  }
  return [...discovered].sort();
}

export function checkSupplyChain(repoRoot: string): SupplyChainReport {
  const violations: SupplyChainViolation[] = [];
  const pkgJsonPath = join(repoRoot, "package.json");
  const lockPath = join(repoRoot, "package-lock.json");

  if (!existsSync(pkgJsonPath) || !existsSync(lockPath)) {
    violations.push({
      category: "lockfile-integrity",
      subject: "package-lock.json",
      detail: "缺少 package.json 或 package-lock.json",
    });
    return { checkedPackages: 0, checkedWorkflows: 0, violations };
  }

  type ManifestShape = {
    workspaces?: unknown;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  };

  const rootPkg = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as ManifestShape;
  const lock = JSON.parse(readFileSync(lockPath, "utf8")) as {
    lockfileVersion?: number;
    packages?: Record<
      string,
      {
        version?: string;
        resolved?: string;
        integrity?: string;
        link?: boolean;
        inBundle?: boolean;
        license?: string | { type?: string } | Array<{ type?: string }>;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
      }
    >;
  };

  if ((lock.lockfileVersion ?? 0) < 3) {
    violations.push({
      category: "lockfile-integrity",
      subject: "package-lock.json",
      detail: `lockfileVersion 必须 >= 3（当前: ${String(lock.lockfileVersion)}）`,
    });
  }

  const packages = lock.packages ?? {};
  const manifestsToCheck: Array<{ lockKey: string; label: string; manifest: ManifestShape }> = [
    { lockKey: "", label: "根 package.json", manifest: rootPkg },
  ];

  for (const wsRel of discoverWorkspaceDirs(repoRoot, rootPkg.workspaces)) {
    const wsPkg = JSON.parse(readFileSync(join(repoRoot, wsRel, "package.json"), "utf8")) as ManifestShape;
    manifestsToCheck.push({ lockKey: wsRel, label: `${wsRel}/package.json`, manifest: wsPkg });
  }

  for (const { lockKey, label, manifest } of manifestsToCheck) {
    const lockEntry = packages[lockKey];
    if (!lockEntry) {
      violations.push({
        category: "lockfile-integrity",
        subject: lockKey || "package.json",
        detail: `${label} 未同步记录在 package-lock.json 中`,
      });
      continue;
    }
    const declaredDeps = {
      ...(manifest.dependencies ?? {}),
      ...(manifest.devDependencies ?? {}),
      ...(manifest.optionalDependencies ?? {}),
    };
    const lockedDeps = {
      ...(lockEntry.dependencies ?? {}),
      ...(lockEntry.devDependencies ?? {}),
      ...(lockEntry.optionalDependencies ?? {}),
    };
    for (const depName of Object.keys(declaredDeps)) {
      if (!(depName in lockedDeps)) {
        violations.push({
          category: "lockfile-integrity",
          subject: lockKey ? `${lockKey}:${depName}` : depName,
          detail: `${label} 依赖 "${depName}" 未同步写入 package-lock.json`,
        });
      }
    }
  }

  let checkedPackages = 0;
  for (const [pkgKey, meta] of Object.entries(packages)) {
    // Audit all third-party packages, both hoisted (`node_modules/*`) and nested (`packages/*/node_modules/*`);
    // skip root, workspace symlinks, and first-party workspace directories (Veloom's own AGPL-3.0-only).
    const isThirdParty = pkgKey.startsWith("node_modules/") || pkgKey.includes("/node_modules/");
    if (!pkgKey || meta.link || !isThirdParty) continue;
    checkedPackages++;

    if (!meta.resolved) {
      if (!ALLOWED_UNRESOLVED_LOCK_PACKAGES.has(pkgKey)) {
        violations.push({
          category: "lockfile-integrity",
          subject: pkgKey,
          detail: "缺少 resolved 下载地址字段（须指向 https://registry.npmjs.org/ 或显式白名单）",
        });
      }
    } else if (!meta.resolved.startsWith("https://")) {
      violations.push({
        category: "lockfile-integrity",
        subject: pkgKey,
        detail: `依赖下载地址必须使用 HTTPS（实际: ${meta.resolved}）`,
      });
    } else if (!meta.resolved.startsWith("https://registry.npmjs.org/")) {
      violations.push({
        category: "lockfile-integrity",
        subject: pkgKey,
        detail: `依赖下载地址必须指向官方源 https://registry.npmjs.org/（实际: ${meta.resolved}）`,
      });
    }

    if (
      (!meta.integrity || !/^(?:sha512|sha384|sha256)-/.test(meta.integrity)) &&
      !ALLOWED_MISSING_INTEGRITY_LOCK_PACKAGES.has(pkgKey)
    ) {
      violations.push({
        category: "lockfile-integrity",
        subject: pkgKey,
        detail: meta.inBundle
          ? "bundled 依赖同样须提供强哈希 integrity 校验字段（sha256/sha384/sha512）或显式白名单"
          : "缺少强哈希 integrity 校验字段（须为 sha256/sha384/sha512）",
      });
    }

    let licenseStr = "";
    if (typeof meta.license === "string") {
      licenseStr = meta.license;
    } else if (Array.isArray(meta.license)) {
      licenseStr = meta.license
        .map((item) => item?.type ?? "")
        .filter(Boolean)
        .join(" OR ");
    } else if (meta.license && typeof meta.license === "object") {
      licenseStr = meta.license.type ?? "";
    }

    if (!licenseStr.trim()) {
      const audited = AUDITED_MISSING_LOCK_LICENSE_PACKAGES[pkgKey];
      if (!audited || audited.version !== meta.version || !isLicenseAcceptable(audited.auditedLicense)) {
        violations.push({
          category: "license-compliance",
          subject: pkgKey,
          detail: `缺少许可证声明（version=${meta.version ?? "unknown"}），fail-closed 拒绝放行`,
        });
      }
    } else if (!isLicenseAcceptable(licenseStr)) {
      violations.push({
        category: "license-compliance",
        subject: pkgKey,
        detail: `检测到不兼容桌面分发或未知的非白名单许可证: "${licenseStr}"`,
      });
    }
  }

  const workflowsDir = join(repoRoot, ".github/workflows");
  let checkedWorkflows = 0;
  if (existsSync(workflowsDir)) {
    for (const name of readdirSync(workflowsDir).sort()) {
      if (!name.endsWith(".yml") && !name.endsWith(".yaml")) continue;
      checkedWorkflows++;
      const rel = `.github/workflows/${name}`;
      const content = readFileSync(join(workflowsDir, name), "utf8");

      if (!/^permissions:\s*$/m.test(content) && !/^permissions:\s+\S+/m.test(content)) {
        violations.push({
          category: "workflow-security",
          subject: rel,
          detail: "GitHub Actions 工作流缺少顶层最小权限声明 `permissions:`",
        });
      }
      if (/^\s*permissions:\s*write-all\b/m.test(content)) {
        violations.push({
          category: "workflow-security",
          subject: rel,
          detail: "禁止声明宽泛权限 `permissions: write-all`，须按需声明最小权限",
        });
      }
      if (/^\s*pull_request_target\s*:/m.test(content)) {
        violations.push({
          category: "workflow-security",
          subject: rel,
          detail: "禁止使用高风险触发器 pull_request_target",
        });
      }
      for (const m of content.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)) {
        const ref = m[1]!;
        if (ref.startsWith("./")) continue;
        if (ref.startsWith("docker://")) {
          if (!DOCKER_DIGEST_RE.test(ref)) {
            violations.push({
              category: "workflow-security",
              subject: rel,
              detail: `禁止引用未锁定摘要的 Docker Action "${ref}"，须锁定 @sha256:<64位十六进制摘要>`,
            });
          }
          continue;
        }
        const atIdx = ref.lastIndexOf("@");
        const pin = atIdx >= 0 ? ref.slice(atIdx + 1) : "";
        if (!COMMIT_SHA_40_RE.test(pin)) {
          violations.push({
            category: "workflow-security",
            subject: rel,
            detail: `禁止引用可变标签或浮动分支 Action "${ref}"，须锁定 40 位不可变 commit SHA`,
          });
        }
      }
    }
  }

  return { checkedPackages, checkedWorkflows, violations };
}

const isMainEntry = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMainEntry) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const report = checkSupplyChain(repoRoot);
  if (report.violations.length > 0) {
    console.error(`Supply-Chain & Workflow Gate FAILED: ${report.violations.length} violation(s)`);
    for (const v of report.violations) {
      console.error(`  [${v.category}] ${v.subject}: ${v.detail}`);
    }
    process.exitCode = 1;
  } else {
    console.log(
      JSON.stringify({
        status: "ok",
        checkedPackages: report.checkedPackages,
        checkedWorkflows: report.checkedWorkflows,
        violations: 0,
      })
    );
  }
}
