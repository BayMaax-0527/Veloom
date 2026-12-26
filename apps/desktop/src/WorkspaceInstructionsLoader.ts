import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";

export const DEFAULT_WORKSPACE_INSTRUCTIONS_MAX_CHARS = 16_384;

export interface WorkspaceInstructionsResult {
  prompt: string;
  sources: string[];
}

function isContainedPath(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : root + sep);
}

function toPosixRelative(root: string, absPath: string): string {
  return relative(root, absPath).split(sep).join("/");
}

async function readIfContainedRegularFile(
  realRoot: string,
  candidatePath: string
): Promise<{ realPath: string; content: string } | null> {
  try {
    const realTarget = await realpath(candidatePath);
    if (!isContainedPath(realRoot, realTarget)) return null;
    const info = await stat(realTarget);
    if (!info.isFile() || info.size === 0 || info.size > 256 * 1024) return null;
    const content = await readFile(realTarget, "utf8");
    const trimmed = content.trim();
    if (!trimmed) return null;
    return { realPath: realTarget, content: trimmed };
  } catch {
    return null;
  }
}

export async function loadWorkspaceInstructions(params: {
  projectRoot: string;
  focusPaths?: readonly string[];
  maxTotalChars?: number;
}): Promise<WorkspaceInstructionsResult> {
  const maxTotalChars = Math.max(
    256,
    Math.min(64 * 1024, Math.floor(params.maxTotalChars ?? DEFAULT_WORKSPACE_INSTRUCTIONS_MAX_CHARS))
  );
  let realRoot: string;
  try {
    realRoot = await realpath(params.projectRoot);
  } catch {
    return { prompt: "", sources: [] };
  }

  // Collect directories from projectRoot down through ancestors of focusPaths.
  // Never read CLAUDE.md or .claude/** (prohibited by repository policy).
  const candidateDirs = new Set<string>([realRoot]);
  for (const rawFocus of params.focusPaths ?? []) {
    if (!rawFocus || typeof rawFocus !== "string") continue;
    const absFocus = resolve(realRoot, rawFocus);
    let realFocus: string;
    try {
      realFocus = await realpath(absFocus);
    } catch {
      continue;
    }
    if (!isContainedPath(realRoot, realFocus)) continue;
    let dir: string;
    try {
      const info = await stat(realFocus);
      dir = info.isDirectory() ? realFocus : dirname(realFocus);
    } catch {
      continue;
    }
    const chain: string[] = [];
    while (isContainedPath(realRoot, dir)) {
      chain.push(dir);
      if (dir === realRoot) break;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      candidateDirs.add(chain[i]!);
    }
  }

  // Order deterministically: root first, then shallowest -> deepest, lexicographical tie-break.
  const orderedDirs = Array.from(candidateDirs).sort((a, b) => {
    const relA = relative(realRoot, a);
    const relB = relative(realRoot, b);
    const depthA = relA ? relA.split(sep).length : 0;
    const depthB = relB ? relB.split(sep).length : 0;
    if (depthA !== depthB) return depthA - depthB;
    return relA.localeCompare(relB);
  });

  const seenRealPaths = new Set<string>();
  const sources: string[] = [];
  const sections: string[] = [];
  let usedChars = 0;

  const tryAddFile = async (absPath: string): Promise<boolean> => {
    if (usedChars >= maxTotalChars) return false;
    const loaded = await readIfContainedRegularFile(realRoot, absPath);
    if (!loaded || seenRealPaths.has(loaded.realPath)) return true;
    seenRealPaths.add(loaded.realPath);
    const relLabel = toPosixRelative(realRoot, loaded.realPath);
    const header = `## ${relLabel}\n`;
    const remaining = maxTotalChars - usedChars;
    if (remaining <= header.length + 16) return false;
    const bodyBudget = remaining - header.length - 2;
    const body =
      loaded.content.length > bodyBudget
        ? `${loaded.content.slice(0, Math.max(0, bodyBudget - 1))}…`
        : loaded.content;
    const block = `${header}${body}`;
    sections.push(block);
    sources.push(relLabel);
    usedChars += block.length + 2;
    return usedChars < maxTotalChars;
  };

  for (const dir of orderedDirs) {
    if (!(await tryAddFile(join(dir, "AGENTS.md")))) break;
    const rulesDir = join(dir, ".veloom", "rules");
    try {
      const realRulesDir = await realpath(rulesDir);
      if (!isContainedPath(realRoot, realRulesDir)) continue;
      const entries = await readdir(realRulesDir, { withFileTypes: true });
      const mdFiles = entries
        .filter(
          (entry) => (entry.isFile() || entry.isSymbolicLink()) && entry.name.toLowerCase().endsWith(".md")
        )
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b));
      let keepGoing = true;
      for (const name of mdFiles) {
        if (!(await tryAddFile(join(realRulesDir, name)))) {
          keepGoing = false;
          break;
        }
      }
      if (!keepGoing) break;
    } catch {
      // No .veloom/rules directory at this level.
    }
  }

  if (sections.length === 0) return { prompt: "", sources: [] };
  return {
    prompt: `<veloom_workspace_instructions>\n${sections.join("\n\n")}\n</veloom_workspace_instructions>`,
    sources,
  };
}
