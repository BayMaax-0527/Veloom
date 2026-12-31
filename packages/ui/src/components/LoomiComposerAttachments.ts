import { t } from "@veloom/shared/I18n.js";
import type { LoomiAttachment, useLoomiDrafts } from "../app/UseLoomiDrafts.js";
import type { AgentController } from "../app/UseProactiveAgent.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import type { LoomiProps } from "./ProactiveAgentView.js";

export type LoomiComposerDrafts = ReturnType<typeof useLoomiDrafts> &
  Pick<AgentController, "setError" | "pending"> &
  Partial<Pick<AgentController, "focusedDomain" | "selection" | "brief">>;

const HEIC_MIME_RE = /^image\/hei[cf](?:-sequence)?$/i;
const HEIC_NAME_RE = /\.(?:heic|heif)$/i;

export function isHeicImageFile(file: Pick<File, "name" | "type">): boolean {
  return HEIC_MIME_RE.test(file.type || "") || HEIC_NAME_RE.test(file.name || "");
}

function replaceHeicExtensionWithJpg(name: string): string {
  const cleaned = name.trim();
  if (!cleaned) return "pasted-image.jpg";
  if (HEIC_NAME_RE.test(cleaned)) return cleaned.replace(HEIC_NAME_RE, ".jpg");
  return cleaned;
}

function parseRasterDataUrl(dataUrl: string): { mimeType: string; dataBase64: string } | null {
  const match = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl.trim());
  if (!match) return null;
  const mimeType = match[1]!.toLowerCase() === "image/jpg" ? "image/jpeg" : match[1]!.toLowerCase();
  return { mimeType, dataBase64: match[2]!.replace(/\s+/g, "") };
}

function estimateDecodedBase64Bytes(base64: string): number {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

async function transcodeHeicBlobViaCanvas(
  file: File
): Promise<{ mimeType: string; dataBase64: string; size: number } | null> {
  if (typeof createImageBitmap !== "function" || typeof document === "undefined") return null;
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(file);
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0);
    const dataUrl = canvas.toDataURL("image/jpeg", 0.92);
    const parsed = parseRasterDataUrl(dataUrl);
    if (!parsed) return null;
    return {
      mimeType: parsed.mimeType,
      dataBase64: parsed.dataBase64,
      size: estimateDecodedBase64Bytes(parsed.dataBase64),
    };
  } catch {
    return null;
  } finally {
    bitmap?.close();
  }
}

async function convertHeicImage(file: File, projectRoot?: string | null): Promise<LoomiAttachment> {
  const client = tryGetVeloomClient();
  const resolveDropped = client?.files?.resolveDroppedFiles;
  if (typeof resolveDropped === "function") {
    try {
      const res = await resolveDropped([file], projectRoot ?? null);
      const img = res?.attachments?.find(
        (att) => att.kind === "image" && Boolean(att.dataBase64) && !HEIC_MIME_RE.test(att.mimeType || "")
      );
      if (img?.dataBase64) {
        return {
          id: crypto.randomUUID(),
          kind: "image",
          name: img.name || replaceHeicExtensionWithJpg(file.name),
          mimeType: img.mimeType || "image/jpeg",
          dataBase64: img.dataBase64,
          size: img.size ?? estimateDecodedBase64Bytes(img.dataBase64),
        };
      }
    } catch {
      // Fall through to readImageDataUrl / canvas decode
    }
  }

  const droppedPath = client?.quickInbox?.getDroppedFilePaths?.([file])?.[0];
  const readImageDataUrl = client?.files?.readImageDataUrl;
  if (droppedPath && typeof readImageDataUrl === "function") {
    try {
      const res = await readImageDataUrl(droppedPath, projectRoot ?? null);
      const parsed = res?.dataUrl ? parseRasterDataUrl(res.dataUrl) : null;
      if (parsed) {
        return {
          id: crypto.randomUUID(),
          kind: "image",
          name: replaceHeicExtensionWithJpg(file.name),
          mimeType: parsed.mimeType,
          dataBase64: parsed.dataBase64,
          size: res.size || estimateDecodedBase64Bytes(parsed.dataBase64),
        };
      }
    } catch {
      // Fall through to browser canvas decode
    }
  }

  const decoded = await transcodeHeicBlobViaCanvas(file);
  if (decoded) {
    return {
      id: crypto.randomUUID(),
      kind: "image",
      name: replaceHeicExtensionWithJpg(file.name),
      mimeType: decoded.mimeType,
      dataBase64: decoded.dataBase64,
      size: decoded.size,
    };
  }

  throw Error(t("lc.readImageFailed"));
}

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

export function readLoomiPastedImage(file: File, projectRoot?: string | null): Promise<LoomiAttachment> {
  if (isHeicImageFile(file)) {
    return convertHeicImage(file, projectRoot);
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const dataBase64 = typeof reader.result === "string" ? reader.result.split(",")[1] : undefined;
      if (!dataBase64) return reject(Error(t("lc.readImageFailed")));
      resolve({
        id: crypto.randomUUID(),
        kind: "image",
        name: file.name || t("lc.attach.defaultScreenshot"),
        mimeType: file.type || "image/png",
        dataBase64,
        size: file.size,
      });
    };
    reader.onerror = () => reject(Error(t("lc.readImageFailed")));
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
