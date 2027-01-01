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

/** Audited downward-only allowlist for third-party packages permitted to declare `hasInstallScript: true`. */
export const ALLOWED_INSTALL_SCRIPT_PACKAGES: ReadonlySet<string> = new Set([
  "node_modules/esbuild",
  "node_modules/fsevents",
]);

const FORBIDDEN_LOCK_PACKAGE_RE = /(?:^|\/)node_modules\/(?:anthropic|@anthropic-ai)(?:\/|$)/i;
const SENSITIVE_WRITE_PERMISSION_RE =
  /^\s*(contents|packages|actions|security-events)\s*:\s*["']?write["']?\b/im;
const UNSAFE_RUN_EXPR_RE = /\$\{\{\s*(?:github\.event\.|github\.head_ref\b|inputs\.)[^}]*\}\}/;

const COMMIT_SHA_40_RE = /^[0-9a-f]{40}$/;
const DOCKER_DIGEST_RE = /@sha256:[0-9a-f]{64}$/;

function extractWorkflowOnBlock(content: string): {
  isPullRequest: boolean;
  hasPullRequestTarget: boolean;
  hasWorkflowRun: boolean;
} {
  // Strip YAML full-line comments before trigger detection
  const lines = content.split(/\r?\n/).map((line) => line.replace(/#.*$/, ""));
  let onStart = -1;
  let onInline = "";
  for (let i = 0; i < lines.length; i++) {
    const m = /^on\s*:(.*)$/.exec(lines[i]!);
    if (m) {
      onStart = i;
      onInline = m[1]!.trim();
      break;
    }
  }
  if (onStart < 0) {
    return { isPullRequest: false, hasPullRequestTarget: false, hasWorkflowRun: false };
  }
  let onText = onInline;
  if (!onInline || onInline === "|" || onInline === ">") {
    const block: string[] = [];
    for (let i = onStart + 1; i < lines.length; i++) {
      const line = lines[i]!;
      if (line.trim() === "") continue;
      if (!/^\s/.test(line)) break;
      block.push(line);
    }
    onText = block.join("\n");
  }
  return {
    isPullRequest: /\bpull_request\b/.test(onText),
    hasPullRequestTarget: /\bpull_request_target\b/.test(onText),
    hasWorkflowRun: /\bworkflow_run\b/.test(onText),
  };
}

function findUnsafeRunExpressions(content: string): string[] {
  const hits: string[] = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const runMatch = /^(\s*)(?:-\s*)?run\s*:\s*(.*)$/.exec(line);
    if (!runMatch) continue;
    const baseIndent = runMatch[1]!.length + (line.includes("- run:") ? 2 : 0);
    const rest = runMatch[2]!.trim();
    if (/^[|>][+-]?\d*$/.test(rest)) {
      for (let j = i + 1; j < lines.length; j++) {
        const sub = lines[j]!;
        if (sub.trim() === "") continue;
        const subIndent = sub.search(/\S/);
        if (subIndent <= baseIndent) break;
        const m = UNSAFE_RUN_EXPR_RE.exec(sub);
        if (m) hits.push(m[0]);
      }
      continue;
    }
    const m = UNSAFE_RUN_EXPR_RE.exec(rest);
    if (m) hits.push(m[0]);
  }
  return hits;
}

function walkActionManifests(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  )) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkActionManifests(full, out);
    else if (entry.name === "action.yml" || entry.name === "action.yaml") out.push(full);
  }
  return out;
}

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
  const workspaceDirs = discoverWorkspaceDirs(repoRoot, rootPkg.workspaces);
  const workspaceDirSet = new Set(workspaceDirs);
  const manifestsToCheck: Array<{ lockKey: string; label: string; manifest: ManifestShape }> = [
    { lockKey: "", label: "根 package.json", manifest: rootPkg },
  ];

  for (const wsRel of workspaceDirs) {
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
    for (const [depName, declaredSpec] of Object.entries(declaredDeps)) {
      if (!(depName in lockedDeps)) {
        violations.push({
          category: "lockfile-integrity",
          subject: lockKey ? `${lockKey}:${depName}` : depName,
          detail: `${label} 依赖 "${depName}" 未同步写入 package-lock.json`,
        });
      } else if (lockedDeps[depName] !== declaredSpec) {
        violations.push({
          category: "lockfile-integrity",
          subject: lockKey ? `${lockKey}:${depName}` : depName,
          detail: `${label} 依赖 "${depName}" 版本声明 "${declaredSpec}" 与 package-lock.json "${lockedDeps[depName]}" 不一致`,
        });
      }
    }
  }

  let checkedPackages = 0;
  for (const [pkgKey, meta] of Object.entries(packages)) {
    const metaRec = meta as typeof meta & { hasInstallScript?: boolean };
    if (pkgKey && FORBIDDEN_LOCK_PACKAGE_RE.test(pkgKey)) {
      violations.push({
        category: "lockfile-integrity",
        subject: pkgKey,
        detail: "禁止在 package-lock.json 中引入禁用供应商包（anthropic / @anthropic-ai/*）",
      });
    }
    if (meta.link) {
      const normalizedTarget = (meta.resolved ?? "").replaceAll("\\", "/").replace(/\/+$/, "");
      if (!normalizedTarget || !workspaceDirSet.has(normalizedTarget)) {
        violations.push({
          category: "lockfile-integrity",
          subject: pkgKey,
          detail: `link 依赖目标 "${meta.resolved ?? ""}" 未指向已声明的本地 workspace 目录`,
        });
      }
      continue;
    }
    // Audit all third-party packages, both hoisted (`node_modules/*`) and nested (`packages/*/node_modules/*`);
    // skip root and first-party workspace directories (Veloom's own Apache-2.0).
    const isThirdParty = pkgKey.startsWith("node_modules/") || pkgKey.includes("/node_modules/");
    if (!pkgKey || !isThirdParty) continue;
    checkedPackages++;

    if (metaRec.hasInstallScript && !ALLOWED_INSTALL_SCRIPT_PACKAGES.has(pkgKey)) {
      violations.push({
        category: "lockfile-integrity",
        subject: pkgKey,
        detail:
          "新增包含 install script 的第三方依赖，须经人工审计并显式列入 ALLOWED_INSTALL_SCRIPT_PACKAGES",
      });
    }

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

  const auditUsesPins = (rel: string, content: string): void => {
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
  };

  const workflowsDir = join(repoRoot, ".github/workflows");
  let checkedWorkflows = 0;
  if (existsSync(workflowsDir)) {
    for (const name of readdirSync(workflowsDir).sort()) {
      if (!name.endsWith(".yml") && !name.endsWith(".yaml")) continue;
      checkedWorkflows++;
      const rel = `.github/workflows/${name}`;
      const content = readFileSync(join(workflowsDir, name), "utf8");
      const triggers = extractWorkflowOnBlock(content);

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
      if (triggers.hasPullRequestTarget) {
        violations.push({
          category: "workflow-security",
          subject: rel,
          detail: "禁止使用高风险触发器 pull_request_target（含流式数组/单值/映射语法）",
        });
      }
      if (triggers.hasWorkflowRun) {
        violations.push({
          category: "workflow-security",
          subject: rel,
          detail: "禁止未经审计使用高风险触发器 workflow_run",
        });
      }
      if (triggers.isPullRequest && SENSITIVE_WRITE_PERMISSION_RE.test(content)) {
        violations.push({
          category: "workflow-security",
          subject: rel,
          detail: "pull_request 工作流禁止声明写权限（contents/packages/actions/security-events: write）",
        });
      }
      for (const expr of findUnsafeRunExpressions(content)) {
        violations.push({
          category: "workflow-security",
          subject: rel,
          detail: `禁止在 run: 脚本中直接插值不可信表达式 "${expr}"，须通过 env: 传递`,
        });
      }
      auditUsesPins(rel, content);
    }
  }

  for (const actionFile of walkActionManifests(join(repoRoot, ".github/actions"))) {
    const rel = actionFile.slice(repoRoot.length + 1).replaceAll("\\", "/");
    const content = readFileSync(actionFile, "utf8");
    auditUsesPins(rel, content);
    for (const expr of findUnsafeRunExpressions(content)) {
      violations.push({
        category: "workflow-security",
        subject: rel,
        detail: `复合 Action 禁止在 run: 中直接插值 "${expr}"，须通过 env: 传递`,
      });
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
