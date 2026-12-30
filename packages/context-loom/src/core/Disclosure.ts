import {
  bodyWarning as loomerBodyWarning,
  disclosure as loomerDisclosure,
  markDisclosures as loomerMarkDisclosures,
  ownerProhibitsMail as loomerOwnerProhibitsMail,
  principalProhibitsChannel,
} from "@loomer/core/delivery";
import type { CoreDocument } from "@veloom/shared/LoomCoreTypes.js";

export { principalProhibitsChannel };

export function disclosure(material: string, rules: string, general = true): string {
  return loomerDisclosure(material, rules, general, { locale: "zh-CN" });
}

export function bodyWarning(body: string): string {
  return loomerBodyWarning(body, { locale: "zh-CN" });
}

export function markDisclosures(doc: CoreDocument, rules: string): void {
  loomerMarkDisclosures(doc, rules, { locale: "zh-CN" });
}

export function ownerProhibitsMail(rules: string, recipient: string, subject: string, body: string): boolean {
  return loomerOwnerProhibitsMail(rules, recipient, subject, body, {
    productAliases: ["loomi"],
  });
}
