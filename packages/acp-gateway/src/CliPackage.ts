import { isBlockedCliCommand } from "@veloom/shared/BlockedProviders.js";

export function stripNpmPackageVersion(spec: string): string {
  const clean = spec.trim();
  if (!clean) return "";
  if (clean.startsWith("@")) {
    const slashIdx = clean.indexOf("/");
    if (slashIdx < 0) return clean;
    const versionAt = clean.indexOf("@", slashIdx + 1);
    return versionAt > 0 ? clean.slice(0, versionAt) : clean;
  }
  const versionAt = clean.indexOf("@");
  return versionAt > 0 ? clean.slice(0, versionAt) : clean;
}

/** The npm package name and its package.json bin key are separate identifiers. */
export function npmCliExecutable(spec: string, fallback: string): string {
  const pkg = stripNpmPackageVersion(spec);
  if (pkg === "dirac-cli") return "dirac";
  if (pkg === "@kilocode/cli") return "kilo";
  const tail = pkg.split("/").pop();
  return tail && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(tail) && !tail.includes("..") ? tail : fallback;
}

// uv tool install accepts a Python package with an exact pin or uv's @version shorthand.
// Keep paths, URLs, extras, ranges and command flags out of the registry package argument.
export function parseUvToolPackage(raw: unknown): { spec: string; name: string } | null {
  if (typeof raw !== "string" || raw.length > 214) return null;
  const spec = raw.trim();
  const parts = /^([a-zA-Z0-9](?:[a-zA-Z0-9._-]*[a-zA-Z0-9])?)(?:(==|@)(.+))?$/.exec(spec);
  if (!parts || spec.includes("..")) return null;
  const [, name, separator, version] = parts;
  if (
    version &&
    !(separator === "@" && version === "latest") &&
    !/^\d+(?:\.\d+)*(?:(?:a|b|rc)\d+)?(?:\.post\d+)?(?:\.dev\d+)?(?:\+[a-zA-Z0-9]+(?:[._-][a-zA-Z0-9]+)*)?$/.test(
      version
    )
  )
    return null;
  if (isBlockedCliCommand("uvx", [name])) return null;
  return { spec, name };
}

/** siGit requires its ACP flag even for registry releases that omit the argument list. */
export function registryLaunchArgs(id: string, args?: readonly string[]): string[] {
  if (id === "sigit" && !args?.length) return ["--acp"];
  return [...(args ?? [])];
}
