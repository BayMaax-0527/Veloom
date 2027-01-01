import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface DocsSyncViolation {
  file: string;
  rule:
    | "broken-local-link"
    | "missing-infra-module"
    | "undocumented-infra-gate"
    | "stale-baseline"
    | "version-mismatch"
    | "license-mismatch";
  detail: string;
}

export interface DocsSyncReport {
  checkedDocs: number;
  checkedLinks: number;
  violations: DocsSyncViolation[];
}

export const REQUIRED_INFRA_FILES = [
  "apps/desktop/src/SecureIpc.ts",
  "apps/desktop/src/SecureIpcPush.ts",
  "apps/desktop/src/IpcSchemas.ts",
  "apps/desktop/src/VeloomLogger.ts",
  "apps/desktop/src/WorkerSupervisor.ts",
  "apps/desktop/src/MainRuntimeEnv.ts",
  "apps/desktop/src/DatabaseMessages.ts",
  "packages/shared/src/IpcContract.ts",
  "packages/shared/src/StructuredLogger.ts",
  "packages/shared/src/LlmResilience.ts",
  "packages/shared/src/ModelRegistry.ts",
  "packages/shared/src/SafeTrash.ts",
  "packages/shared/src/I18n.ts",
  "packages/ui/src/services/VeloomClient.ts",
  "scripts/CheckIronRules.ts",
  "scripts/CheckArchRules.ts",
  "scripts/CheckVisualRules.ts",
  "scripts/CheckBundleBudget.ts",
  "scripts/CheckSupplyChain.ts",
  "scripts/BenchScalePerf.ts",
  "scripts/CheckDocsSync.ts",
] as const;

const REQUIRED_ARCH_DOC_MENTIONS = [
  "SecureIpc.ts",
  "IpcContract.ts",
  "IpcSchemas.ts",
  "StructuredLogger.ts",
  "LlmResilience.ts",
  "ModelRegistry.ts",
  "WorkerSupervisor.ts",
  "SafeTrash.ts",
  "I18n.ts",
] as const;

const STALE_DOC_SNIPPETS = ["main @ 96489d6", "1,612"] as const;

function stripFencedCodeBlocks(markdown: string): string {
  return markdown.replace(/```[\s\S]*?```/g, "");
}

export function checkReleaseVersions(repoRoot: string): DocsSyncViolation[] {
  const violations: DocsSyncViolation[] = [];
  const { version } = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { version: string };
  const currentVersion = (file: string, field: string, actual?: string) => {
    if (actual !== version)
      violations.push({
        file,
        rule: "version-mismatch",
        detail: `${field} 应为 ${version}，实际为 ${actual ?? "缺失"}`,
      });
  };
  for (const file of [
    "README.md",
    "README_EN.md",
    "site/index.html",
    "site/en/index.html",
    "CHANGELOG.md",
    "CHANGELOG_EN.md",
  ]) {
    const raw = existsSync(join(repoRoot, file)) ? readFileSync(join(repoRoot, file), "utf8") : "";
    if (file.startsWith("CHANGELOG")) {
      currentVersion(file, "最近发布版本", /^## \[v([^\]]+)\]/m.exec(raw)?.[1]);
    } else if (file.startsWith("site/")) {
      const release = raw.split("\n").find((line) => line.includes("<code>Apache-2.0</code>"));
      currentVersion(file, "页面版本", release?.match(/<code>([0-9][^<]*)<\/code>/)?.[1]);
      currentVersion(file, "softwareVersion", /"softwareVersion"\s*:\s*"([^"]+)"/.exec(raw)?.[1]);
    } else {
      const release = raw
        .split("\n")
        .find((line) => line.includes(file === "README.md" ? "当前版本为" : "at version"));
      currentVersion(file, "当前版本", release?.match(/`([0-9][^`]*)`/)?.[1]);
    }
  }

  return violations;
}

const SPDX_LICENSE_URLS: Record<string, string> = {
  "Apache-2.0": "https://www.apache.org/licenses/LICENSE-2.0",
  MIT: "https://opensource.org/licenses/MIT",
  "AGPL-3.0-only": "https://www.gnu.org/licenses/agpl-3.0.html",
};

export function checkSiteLicense(repoRoot: string): DocsSyncViolation[] {
  const violations: DocsSyncViolation[] = [];
  const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { license?: string };
  if (!pkg.license) return violations;
  const expectedUrl = SPDX_LICENSE_URLS[pkg.license];
  if (!expectedUrl) return violations;
  for (const file of ["site/index.html", "site/en/index.html"]) {
    const abs = join(repoRoot, file);
    if (!existsSync(abs)) continue;
    const raw = readFileSync(abs, "utf8");
    const actual = /"license"\s*:\s*"([^"]+)"/.exec(raw)?.[1];
    if (actual !== expectedUrl) {
      violations.push({
        file,
        rule: "license-mismatch",
        detail: `JSON-LD "license" 应与 package.json (${pkg.license}) 一致为 ${expectedUrl}，实际为 ${actual ?? "缺失"}`,
      });
    }
  }
  return violations;
}

export function checkDocsSync(repoRoot: string): DocsSyncReport {
  const violations = [...checkReleaseVersions(repoRoot), ...checkSiteLicense(repoRoot)];
  const docRelPaths: string[] = [];
  for (const topDoc of ["AGENTS.md", "README.md", "README_EN.md"]) {
    if (existsSync(join(repoRoot, topDoc))) docRelPaths.push(topDoc);
  }
  const docsDir = join(repoRoot, "docs");
  if (existsSync(docsDir)) {
    for (const name of readdirSync(docsDir).sort()) {
      if (name.endsWith(".md")) docRelPaths.push(`docs/${name}`);
    }
  }

  let checkedLinks = 0;
  for (const relDoc of docRelPaths) {
    const absDoc = join(repoRoot, relDoc);
    const raw = readFileSync(absDoc, "utf8");
    const prose = stripFencedCodeBlocks(raw);

    for (const m of prose.matchAll(/(?<!!)\[[^\]]+\]\(([^)]+)\)/g)) {
      const rawTarget = m[1]!.trim().split(/\s+/)[0] ?? "";
      if (!rawTarget || rawTarget.startsWith("#") || /^(?:https?:|mailto:|file:|data:)/i.test(rawTarget)) {
        continue;
      }
      const cleanRel = decodeURIComponent(rawTarget.split("#")[0]!.split("?")[0]!);
      if (!cleanRel) continue;
      checkedLinks++;
      const resolved = resolve(dirname(absDoc), cleanRel);
      if (!existsSync(resolved)) {
        violations.push({
          file: relDoc,
          rule: "broken-local-link",
          detail: `文档相对链接目标不存在: "${rawTarget}"`,
        });
      }
    }

    if (relDoc === "docs/architecture.md" || relDoc === "docs/TODO.md") {
      for (const stale of STALE_DOC_SNIPPETS) {
        if (raw.includes(stale)) {
          violations.push({
            file: relDoc,
            rule: "stale-baseline",
            detail: `文档仍残留旧基线标记 "${stale}"，请同步至最新工程基线`,
          });
        }
      }
    }
  }

  for (const reqFile of REQUIRED_INFRA_FILES) {
    if (!existsSync(join(repoRoot, reqFile))) {
      violations.push({
        file: reqFile,
        rule: "missing-infra-module",
        detail: `核心基础设施模块缺失: ${reqFile}`,
      });
    }
  }

  const archDocPath = join(repoRoot, "docs/architecture.md");
  if (existsSync(archDocPath)) {
    const archContent = readFileSync(archDocPath, "utf8");
    for (const token of REQUIRED_ARCH_DOC_MENTIONS) {
      if (!archContent.includes(token)) {
        violations.push({
          file: "docs/architecture.md",
          rule: "undocumented-infra-gate",
          detail: `架构总纲未记录关键基础设施模块 "${token}"`,
        });
      }
    }
  }

  return {
    checkedDocs: docRelPaths.length,
    checkedLinks,
    violations,
  };
}

const isMainEntry = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMainEntry) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const report = checkDocsSync(repoRoot);
  if (report.violations.length > 0) {
    console.error(`Documentation Sync Gate FAILED: ${report.violations.length} violation(s)`);
    for (const v of report.violations) {
      console.error(`  [${v.rule}] ${v.file}: ${v.detail}`);
    }
    process.exitCode = 1;
  } else {
    console.log(
      JSON.stringify({
        status: "ok",
        checkedDocs: report.checkedDocs,
        checkedLinks: report.checkedLinks,
        verifiedInfraModules: REQUIRED_INFRA_FILES.length,
      })
    );
  }
}
