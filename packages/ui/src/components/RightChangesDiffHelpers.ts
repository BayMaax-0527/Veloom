import { t as translate } from "@veloom/shared/I18n.js";
import { diffLines } from "diff";
import type { GitFileChange } from "../../../shared/src/Types.js";

export interface DiffRow {
  kind: "context" | "add" | "del";
  oldLine?: number;
  newLine?: number;
  text: string;
}

export interface SplitRow {
  left?: { line: number; text: string; kind: "context" | "del" };
  right?: { line: number; text: string; kind: "context" | "add" };
}

export interface ParsedPatchHunk {
  header: string;
  patch: string;
  rows: DiffRow[];
}

export function buildDiffRows(
  oldContent: string,
  newContent: string
): { unified: DiffRow[]; split: SplitRow[] } {
  const parts = diffLines(oldContent, newContent);
  const unified: DiffRow[] = [];
  const split: SplitRow[] = [];
  let oldLine = 1;
  let newLine = 1;

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    const rawLines = part.value.split("\n");
    if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();

    if (!part.added && !part.removed) {
      for (const text of rawLines) {
        unified.push({ kind: "context", oldLine, newLine, text });
        split.push({
          left: { line: oldLine, text, kind: "context" },
          right: { line: newLine, text, kind: "context" },
        });
        oldLine += 1;
        newLine += 1;
      }
      continue;
    }

    if (part.removed && parts[i + 1]?.added) {
      const next = parts[i + 1];
      const nextLines = next.value.split("\n");
      if (nextLines.length > 0 && nextLines[nextLines.length - 1] === "") nextLines.pop();

      for (const text of rawLines) {
        unified.push({ kind: "del", oldLine, text });
        oldLine += 1;
      }
      const startNew = newLine;
      for (const text of nextLines) {
        unified.push({ kind: "add", newLine, text });
        newLine += 1;
      }

      const maxLen = Math.max(rawLines.length, nextLines.length);
      const startOld = oldLine - rawLines.length;
      for (let k = 0; k < maxLen; k += 1) {
        split.push({
          left: k < rawLines.length ? { line: startOld + k, text: rawLines[k], kind: "del" } : undefined,
          right: k < nextLines.length ? { line: startNew + k, text: nextLines[k], kind: "add" } : undefined,
        });
      }
      i += 1;
      continue;
    }

    if (part.removed) {
      for (const text of rawLines) {
        unified.push({ kind: "del", oldLine, text });
        split.push({ left: { line: oldLine, text, kind: "del" } });
        oldLine += 1;
      }
    } else if (part.added) {
      for (const text of rawLines) {
        unified.push({ kind: "add", newLine, text });
        split.push({ right: { line: newLine, text, kind: "add" } });
        newLine += 1;
      }
    }
  }

  return { unified, split };
}

export function parsePatchHunks(rawPatch: string): ParsedPatchHunk[] {
  if (!rawPatch || !rawPatch.includes("@@ ")) return [];
  const lines = rawPatch.split("\n");
  const fileHeader: string[] = [];
  const hunks: ParsedPatchHunk[] = [];
  let i = 0;
  while (i < lines.length && !lines[i]!.startsWith("@@ ")) {
    fileHeader.push(lines[i]!);
    i += 1;
  }
  while (i < lines.length) {
    const rawHeader = lines[i]!;
    const header = rawHeader.replace(/\r$/, "");
    if (!header.startsWith("@@ ")) {
      i += 1;
      continue;
    }
    const rangeMatch = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/.exec(header);
    let oldLine = rangeMatch ? Number(rangeMatch[1]) : 1;
    let newLine = rangeMatch ? Number(rangeMatch[2]) : 1;
    const bodyLines: string[] = [];
    const rows: DiffRow[] = [];
    i += 1;
    while (i < lines.length && !lines[i]!.startsWith("@@ ")) {
      const rawLine = lines[i]!;
      const line = rawLine.replace(/\r$/, "");
      if (rawLine === "" && i === lines.length - 1) {
        i += 1;
        break;
      }
      bodyLines.push(rawLine);
      if (line.startsWith("+")) {
        rows.push({ kind: "add", newLine, text: line.slice(1) });
        newLine += 1;
      } else if (line.startsWith("-")) {
        rows.push({ kind: "del", oldLine, text: line.slice(1) });
        oldLine += 1;
      } else if (line.startsWith("\\")) {
        // "\ No newline at end of file" — keep in patch body only
      } else {
        rows.push({ kind: "context", oldLine, newLine, text: line.startsWith(" ") ? line.slice(1) : line });
        oldLine += 1;
        newLine += 1;
      }
      i += 1;
    }
    hunks.push({
      header,
      patch: `${[...fileHeader, rawHeader, ...bodyLines].join("\n")}\n`,
      rows,
    });
  }
  return hunks;
}

export function statusBadge(status: GitFileChange["status"]): { letter: string; cls: string; title: string } {
  switch (status) {
    case "added":
      return { letter: "A", cls: "is-added", title: translate("dr.git.added") };
    case "deleted":
      return { letter: "D", cls: "is-deleted", title: translate("dr.git.deleted") };
    case "renamed":
      return { letter: "R", cls: "is-renamed", title: translate("dr.git.renamed") };
    case "untracked":
      return { letter: "?", cls: "is-added", title: translate("dr.git.untracked") };
    default:
      return { letter: "M", cls: "is-modified", title: translate("dr.git.modified") };
  }
}
