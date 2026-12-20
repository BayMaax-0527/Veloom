import { createHash } from "node:crypto";
import type { MarketplaceInstallSpec } from "../../shared/src/Types.js";

type Stdio = Extract<MarketplaceInstallSpec, { kind: "mcp_stdio" }>;
// Match only verified, versioned registry commands. Preserve custom arguments and future releases.
const fixes = [
  {
    command: "npx",
    args: ["-y", "@microsoft/fabric-mcp@1.4.0", "server", "start"],
    append: ["--mode", "all"],
  },
  { command: "npx", args: ["-y", "lelu-mcp@0.1.9"], append: ["start"] },
  { command: "uvx", args: ["fhir-mcp-server@0.11.0"], append: ["--transport", "stdio"] },
  { command: "uvx", args: ["markitdown-mcp@0.0.1a4"], prepend: ["--with", "pydantic==2.11.10"] },
  { command: "npx", args: ["-y", "@bytebase/dbhub@2.3.0"], envKey: "DSN" },
];
export function stdioInstallId(command: string, args: string[]) {
  return (
    "mcp-" +
    createHash("sha256")
      .update(JSON.stringify(["stdio", command.trim(), args]))
      .digest("hex")
      .slice(0, 24)
  );
}

export function registryDefaults(spec: Stdio): Stdio {
  const fix = fixes.find(
    (f) => f.command === spec.command && JSON.stringify(f.args) === JSON.stringify(spec.args)
  );
  if (!fix) return spec;
  return {
    ...spec,
    args: [...(fix.prepend ?? []), ...fix.args, ...(fix.append ?? [])],
    ...(fix.envKey ? { envKeys: [...new Set([...(spec.envKeys ?? []), fix.envKey])] } : {}),
  };
}

// Preserve the original registration ID for grants, disabled state and existing references.
export function isPreviousInstall(id: string, spec: Stdio) {
  return fixes.some(
    (f) =>
      f.command === spec.command &&
      id === stdioInstallId(f.command, f.args) &&
      JSON.stringify([...(f.prepend ?? []), ...f.args, ...(f.append ?? [])]) === JSON.stringify(spec.args)
  );
}

export function installedDefaults(id: string, command?: string, args?: string[]) {
  if (!command || !args || !id.startsWith("mcp-") || id !== stdioInstallId(command, args)) return;
  return registryDefaults({ kind: "mcp_stdio", command, args, serverName: "" });
}
