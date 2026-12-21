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
 * Restricted / strong-copyleft license tokens forbidden in Veloom's desktop distribution
 * unless a dual-licensed package also offers a permissive option (MIT/Apache-2.0/BSD/ISC/MPL-2.0/LGPL-dynamic).
 */
const FORBIDDEN_LICENSE_ATOM_RE =
  /^(?:AGPL|SSPL|BUSL|BSL-1\.1|Commons[\s-]*Clause|CPAL|EUPL|UNLICENSED|GPL)(?:[-+.]|$)/i;
const STRONG_GPL_ATOM_RE = /(?:^|[^L])GPL(?:-|\b)/i;

function tokenizeSpdx(expr: string): string[] {
  const tokens: string[] = [];
  const re = /\(|\)|\bAND\b|\bOR\b|[^\s()]+/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(expr)) !== null) {
    tokens.push(m[0]!);
  }
  return tokens;
}

function isSingleLicenseTokenAcceptable(token: string): boolean {
  const clean = token.trim().replace(/^["']|["']$/g, "");
  if (!clean) return true;
  if (/^UNLICENSED$/i.test(clean)) return false;
  if (FORBIDDEN_LICENSE_ATOM_RE.test(clean)) return false;
  if (STRONG_GPL_ATOM_RE.test(clean)) return false;
  return true;
}

export function isLicenseAcceptable(rawLicense: string): boolean {
  const trimmed = rawLicense.trim();
  if (!trimmed) return true;
  // Normalize space-separated compounds like "Commons Clause" into single atom before tokenizing
  const normalized = trimmed.replace(/\bCommons\s+Clause\b/gi, "Commons-Clause");
  const tokens = tokenizeSpdx(normalized);
  if (tokens.length === 0) return true;
  let pos = 0;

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
    if (!tok) return true;
    if (tok === "(") {
      pos++;
      const inner = parseOr();
      if (tokens[pos] === ")") pos++;
      return inner;
    }
    pos++;
    // Handle `WITH <exception>` modifier without treating WITH as a separate failing atom
    if (pos < tokens.length && /^WITH$/i.test(tokens[pos]!)) {
      pos += 2;
    }
    return isSingleLicenseTokenAcceptable(tok);
  }

  return parseOr();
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

  const rootPkg = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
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
  const lockRoot = packages[""] ?? {};
  const declaredDeps = {
    ...(rootPkg.dependencies ?? {}),
    ...(rootPkg.devDependencies ?? {}),
  };
  const lockedRootDeps = {
    ...(lockRoot.dependencies ?? {}),
    ...(lockRoot.devDependencies ?? {}),
  };

  for (const depName of Object.keys(declaredDeps)) {
    if (!(depName in lockedRootDeps)) {
      violations.push({
        category: "lockfile-integrity",
        subject: depName,
        detail: `根 package.json 依赖 "${depName}" 未同步写入 package-lock.json`,
      });
    }
  }

  let checkedPackages = 0;
  for (const [pkgKey, meta] of Object.entries(packages)) {
    // Only audit third-party packages under node_modules/; skip root, workspace links,
    // and first-party workspace directories (which carry Veloom's own AGPL-3.0-only license).
    if (!pkgKey || meta.link || !pkgKey.startsWith("node_modules/")) continue;
    checkedPackages++;

    if (meta.resolved) {
      if (!meta.resolved.startsWith("https://")) {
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
    }
    if (!meta.inBundle && (!meta.integrity || !/^(?:sha512|sha384|sha256)-/.test(meta.integrity))) {
      violations.push({
        category: "lockfile-integrity",
        subject: pkgKey,
        detail: "缺少强哈希 integrity 校验字段（须为 sha256/sha384/sha512）",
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

    if (licenseStr && !isLicenseAcceptable(licenseStr)) {
      violations.push({
        category: "license-compliance",
        subject: pkgKey,
        detail: `检测到不兼容桌面分发的强传染/受限许可证: "${licenseStr}"`,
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
        const atIdx = ref.lastIndexOf("@");
        const tag = atIdx >= 0 ? ref.slice(atIdx + 1) : "";
        if (!tag || /^(?:main|master|HEAD|latest|refs\/heads\/.+)$/i.test(tag)) {
          violations.push({
            category: "workflow-security",
            subject: rel,
            detail: `禁止引用浮动分支 Action "${ref}"，须固定主版本标签或 commit SHA`,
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
