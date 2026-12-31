import { t } from "@veloom/shared/I18n.js";
import type { LoomiAttachment, useLoomiDrafts } from "../app/UseLoomiDrafts.js";
import type { AgentController } from "../app/UseProactiveAgent.js";
import type { LoomiProps } from "./ProactiveAgentView.js";

export type LoomiComposerDrafts = ReturnType<typeof useLoomiDrafts> &
  Pick<AgentController, "setError" | "pending"> &
  Partial<Pick<AgentController, "focusedDomain" | "selection" | "brief">>;

export function attachFiles(
  agent: LoomiComposerDrafts,
  paths: string[],
  enabled: boolean,
  defaultDomain: LoomiProps["defaultDomain"]
) {
  if (!paths.length || agent.locked.current) return;
  const { mode: effectiveMode, key, draft } = agent.current(enabled);
  const todo = effectiveMode === "todo";
  const chat = effectiveMode === "chat";
  if (chat && (agent.selection || agent.brief) && !agent.focusedDomain)
    return agent.setError(t("lc.attach.unconfirmedDomain"));
  const present = new Set(draft.attachments.flatMap((a) => (a.kind === "file" ? [a.path] : [])));
  const additions = [...new Set(paths)].filter((path) => !present.has(path));
  if (!additions.length) return;
  if (!chat && additions.length + present.size > (todo ? 40 : 8))
    return agent.setError(todo ? t("lc.attach.todoLimit") : t("lc.attach.recordLimit"));
  const files = additions.map(
    (path): LoomiAttachment => ({
      id: crypto.randomUUID(),
      kind: "file",
      path,
      isExternal: true,
      name: path.split(/[\\/]/).at(-1) || path,
    })
  );
  agent.edit(key, (prev) => ({
    attachments: [...prev.attachments, ...files],
    domain: prev.domain ?? ((chat && agent.focusedDomain) || defaultDomain),
  }));
  if (!chat && !todo) agent.openRecord();
}

export function readLoomiPastedImage(file: File): Promise<LoomiAttachment> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const dataBase64 = typeof reader.result === "string" ? reader.result.split(",")[1] : undefined;
      if (!dataBase64) return reject(Error(t("lc.readImageFailed")));
      resolve({
        id: crypto.randomUUID(),
        kind: "image",
        name: file.name || t("lc.attach.defaultScreenshot"),
        mimeType: file.type,
        dataBase64,
        size: file.size,
      });
    };
    reader.readAsDataURL(file);
  });
}

export function setFileRole(
  agent: LoomiComposerDrafts,
  key: string,
  id: string,
  replicationRole: "target" | "source"
) {
  agent.edit(key, (prev) => ({
    attachments: prev.attachments.map((a) =>
      a.id === id && a.kind === "file" ? { ...a, replicationRole } : a
    ),
  }));
}
