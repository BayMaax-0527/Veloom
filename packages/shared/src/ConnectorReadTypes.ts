import { z } from "zod";

const readEffect = z.enum(["accessLog", "markRead"]);
export type ConnectorReadEffect = z.infer<typeof readEffect>;

// Only the host derives these identities. The grant carries no command, URL, template,
// credentials, environment, raw cursor or model-selected arguments.
export const connectorReadGrantSchema = z
  .strictObject({
    instance: z.string().regex(/^(cli|mcp):[a-f0-9]{32}$/),
    kind: z.enum(["cli", "mcp"]),
    tool: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.:/-]{0,127}$/),
    account: z
      .string()
      .min(1)
      .max(160)
      .regex(/^[^\s\p{Cc}-][^\p{Cc}]*$/u),
    revision: z.string().regex(/^[a-f0-9]{64}\.[a-f0-9]{64}\.[01]$/),
    domain: z.enum(["work", "personal"]),
    readEffects: z.array(readEffect).max(2).optional(),
  })
  .refine((value) => value.instance.startsWith(value.kind + ":"), "插件实例与来源类别不符");

export type ConnectorReadGrant = z.infer<typeof connectorReadGrantSchema>;
export interface ConnectorReadOption {
  /** Navigation only. Permissions bind to the instance, never the plugin card or label. */
  pluginKey?: string;
  instance: string;
  kind: "cli" | "mcp";
  label: string;
  grant?: ConnectorReadGrant;
  unavailable?: string;
  /** Show an explicit foreground inspection action. Listing by itself never probes the plugin. */
  inspect?: boolean;
  events?: boolean;
  /** Potential effects only. Never part of an automatically suggested grant. */
  effects?: ConnectorReadEffect[];
}
export interface ConnectorChangeSet<T = never> {
  nextProbeAt?: string;
  listening?: boolean;
  review?: "due" | "failed" | "recovered";
  /** Consumed locally before transferring opaque changes to Pulse. */
  capture?: T[];
  status: "complete" | "limited";
  through?: string;
  changes: { object: string; version: string; when: string }[];
  reason?: string;
}
