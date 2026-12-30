import { z } from "zod";
import { mailAddress } from "./ActionAddress.js";

const field = z.string().trim().min(1).max(512);
const instant = z.iso.datetime({ offset: true });

const common = {
  quiet: z.literal(true).optional(),
  scope: field,
  condition: field,
  startsAt: instant,
  expiresAt: instant,
  trigger: z.enum(["time", "event", "combined"]),
  standingEvidence: field.optional(),
  windows: z.array(z.strictObject({ start: instant, end: instant })).max(366),
};

// Only accepted in the dedicated setting of a standalone principal turn. It is never
// a card facet, evidence field, model tool permission, or UI delivery command.
export const delegationSetting = z.strictObject({
  op: z.literal("delegation"),
  action: z.enum(["grant", "revoke", "list"]),
  id: z.uuid().optional(),
  grant: z
    .discriminatedUnion("operation", [
      z.strictObject({
        operation: z.literal("compose_and_send_mail"),
        from: field,
        to: field,
        checkSenders: z.array(field).optional(),
        checkRecipients: z.array(field).min(1).optional(),
        ...common,
      }),
      z.strictObject({ operation: z.literal("replace_file_text"), project: field, path: field, ...common }),
    ])
    .optional(),
});

export type DelegationSetting = z.infer<typeof delegationSetting>;
export type Grant = NonNullable<DelegationSetting["grant"]>;
export type MailMandate = Extract<Grant, { operation: "compose_and_send_mail" }>;
export type FileMandate = Extract<Grant, { operation: "replace_file_text" }>;

export function destination(grant: Grant): string {
  return grant.operation === "compose_and_send_mail"
    ? mailAddress(grant.from) + " → " + mailAddress(grant.to)
    : grant.project + " / " + grant.path;
}
