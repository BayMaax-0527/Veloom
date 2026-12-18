import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface DocsSyncViolation {
  file: string;
  rule: "broken-local-link" | "missing-infra-module" | "undocumented-infra-gate" | "stale-baseline";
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

export function checkDocsSync(repoRoot: string): DocsSyncReport {
  const violations: DocsSyncViolation[] = [];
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
