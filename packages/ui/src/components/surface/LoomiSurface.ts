import { t } from "@veloom/shared/I18n.js";
import { loomiScope } from "./SurfaceReferences.js";
import type { AgentController } from "../../app/UseProactiveAgent.js";
import type { LiteDomain } from "@veloom/shared/LoomLite.js";

export function loomiSurface(
  agent: Pick<AgentController, "read" | "edit" | "chatKey" | "create" | "setMode" | "setError"> & {
    focusedDomain?: LiteDomain;
  },
  turnId: string,
  domain: LiteDomain
) {
  return {
    owner: { kind: "loomi" as const, turnId, domain },
    domain,
    draftKey: agent.chatKey,
    allowApp: true,
    referenceScope: (editing: boolean) => {
      const draft = agent.read(agent.chatKey);
      if (editing) {
        if (
          (agent.focusedDomain && agent.focusedDomain !== domain) ||
          (draft.domain && draft.domain !== domain && (draft.text || draft.attachments.length))
        )
          return;
        if (draft.domain !== domain) agent.edit(agent.chatKey, { domain });
      }
      return loomiScope(agent.chatKey, domain);
    },
    prefill: (text: string) => {
      const draft = agent.read(agent.chatKey);
      if (
        (agent.focusedDomain && agent.focusedDomain !== domain) ||
        (draft.domain && draft.domain !== domain && (draft.text || draft.attachments.length))
      ) {
        agent.setError(t("ms.surface.loomiDomainConflict"));
        return false;
      }
      agent.setMode("chat");
      agent.edit(agent.chatKey, (d) => ({ text: d.text ? d.text + "\n" + text : text, domain }));
      requestAnimationFrame(() => document.getElementById("agent-input")?.focus());
    },
    promote: (title: string) => agent.create(title, domain, []),
  };
}
