import { modelSupportsVision } from "@veloom/shared";
import { formatIpcError } from "../app/ErrorMessages.js";
import { t } from "@veloom/shared/I18n.js";
import {
  duplicateFileFolders,
  needsReplicationStructure,
  parseReplicationCommand,
  replicationRoles,
} from "@veloom/shared/Replication.js";
import { useEffect, useEffectEvent, useMemo } from "react";
import type { LoomiAttachment, useLoomiDrafts } from "../app/UseLoomiDrafts.js";
import type { AgentController } from "../app/UseProactiveAgent.js";
import { tryGetVeloomClient, useVeloomClient } from "../services/VeloomClient.js";
import { pushFloatingToast } from "./FloatingToast.js";
import type { LoomiProps } from "./ProactiveAgentView.js";

export type LoomiComposerDrafts = ReturnType<typeof useLoomiDrafts> &
  Pick<AgentController, "setError" | "pending"> &
  Partial<Pick<AgentController, "focusedDomain" | "selection" | "brief">>;

const HEIC_MIME_RE = /^image\/hei[cf](?:-sequence)?$/i;
const HEIC_NAME_RE = /\.(?:heic|heif)$/i;

export function isHeicImageFile(file: Pick<File, "name" | "type">): boolean {
  return HEIC_MIME_RE.test(file.type || "") || HEIC_NAME_RE.test(file.name || "");
}

function rasterMime(file: File) {
  if (/^image\/(?:png|jpe?g|gif|webp)$/i.test(file.type)) return file.type;
  if (file.type && file.type !== "application/octet-stream") return;
  const suffix = /\.(png|jpe?g|gif|webp)$/i.exec(file.name)?.[1]?.toLowerCase();
  return suffix ? "image/" + (suffix === "jpg" ? "jpeg" : suffix) : undefined;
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
  const droppedPath = client?.quickInbox?.getDroppedFilePaths?.([file])?.[0];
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
          ...(img.path || droppedPath ? { sourcePath: img.path ?? droppedPath } : {}),
        };
      }
    } catch {
      // Fall through to readImageDataUrl / canvas decode
    }
  }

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
          sourcePath: droppedPath,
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
      ...(droppedPath ? { sourcePath: droppedPath } : {}),
    };
  }

  throw Error(t("lc.readImageFailed"));
}

const PICKED_IMAGE_PATH_RE = /\.(?:png|jpe?g|gif|webp|heic|heif)$/i;

export async function attachPickedFiles(
  agent: LoomiComposerDrafts,
  paths: string[],
  enabled: boolean,
  defaultDomain: LoomiProps["defaultDomain"],
  projectRoot?: string | null,
  model?: string | null,
  supplement?: "replicate" | "replay"
): Promise<void> {
  if (!paths.length || agent.locked.current) return;
  const { mode: effectiveMode, key, draft } = agent.current(enabled);
  const chat = effectiveMode === "chat";
  const inReplication = Boolean(chat && (parseReplicationCommand(draft.text)?.mode ?? supplement));
  const readImageDataUrl = tryGetVeloomClient()?.files?.readImageDataUrl;
  if (!chat || inReplication || typeof readImageDataUrl !== "function") {
    attachFiles(agent, paths, enabled, defaultDomain);
    return;
  }
  if ((agent.selection || agent.brief) && !agent.focusedDomain) {
    agent.setError(t("lc.attach.unconfirmedDomain"));
    return;
  }
  const uniquePaths = [...new Set(paths)];
  const imagePaths = uniquePaths.filter((p) => PICKED_IMAGE_PATH_RE.test(p));
  const ordinaryPaths = uniquePaths.filter((p) => !PICKED_IMAGE_PATH_RE.test(p));
  if (ordinaryPaths.length) {
    attachFiles(agent, ordinaryPaths, enabled, defaultDomain);
  }
  if (!imagePaths.length) return;
  if (model && !modelSupportsVision(model)) {
    pushFloatingToast(t("lc.comp.noVisionToast", { model }), { tone: "info" });
  }
  agent.setReading((n) => n + 1);
  try {
    const loadedImages: LoomiAttachment[] = [];
    const fallbackFilePaths: string[] = [];
    for (const imgPath of imagePaths) {
      try {
        const res = await readImageDataUrl(imgPath, projectRoot ?? null);
        const parsed = res?.dataUrl ? parseRasterDataUrl(res.dataUrl) : null;
        if (!parsed) {
          fallbackFilePaths.push(imgPath);
          continue;
        }
        const rawName = imgPath.split(/[\\/]/).at(-1) || imgPath;
        loadedImages.push({
          id: crypto.randomUUID(),
          kind: "image",
          name: replaceHeicExtensionWithJpg(rawName),
          mimeType: parsed.mimeType,
          dataBase64: parsed.dataBase64,
          size: res.size || estimateDecodedBase64Bytes(parsed.dataBase64),
          sourcePath: imgPath,
        });
      } catch {
        fallbackFilePaths.push(imgPath);
      }
    }
    if (loadedImages.length) {
      agent.edit(key, (prev) => ({
        attachments: [...prev.attachments, ...loadedImages],
        domain: prev.domain ?? (agent.focusedDomain || defaultDomain),
      }));
    }
    if (fallbackFilePaths.length) {
      attachFiles(agent, fallbackFilePaths, enabled, defaultDomain);
    }
  } finally {
    agent.setReading((n) => n - 1);
  }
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
      ...(chat && paths.length === 1 && present.size > 0 ? { replicationSingle: true } : {}),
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
        mimeType: rasterMime(file) || file.type || "image/png",
        dataBase64,
        size: file.size,
      });
    };
    reader.onerror = () => reject(Error(t("lc.readImageFailed")));
    reader.readAsDataURL(file);
  });
}

export async function appendLoomiImages(
  agent: LoomiComposerDrafts,
  enabled: boolean,
  defaultDomain: LoomiProps["defaultDomain"],
  files: File[],
  projectRoot?: string | null,
  model?: string | null
) {
  const { key, mode, draft } = agent.current(enabled);
  const chat = mode === "chat";
  const tooLarge = files.some((file) => file.size > 15 * 1024 * 1024);
  if (!chat && (tooLarge || files.length + draft.attachments.filter((a) => a.kind === "image").length > 6))
    return agent.setError(t("lc.comp.recordImgLimit"));
  if (tooLarge) return agent.setError(t("lc.comp.chatImgLimit"));
  if (chat && model && !modelSupportsVision(model))
    pushFloatingToast(t("lc.comp.noVisionToast", { model }), { tone: "info" });
  agent.setReading((n) => n + 1);
  try {
    const batch: LoomiAttachment[] = [];
    for (const file of files) batch.push(await readLoomiPastedImage(file, projectRoot));
    agent.edit(key, (prev) => ({
      attachments: [...prev.attachments, ...batch],
      domain: prev.domain ?? ((chat && agent.focusedDomain) || defaultDomain),
    }));
  } catch (err) {
    agent.setError(formatIpcError(err, t("lc.readImageFailed")));
  } finally {
    agent.setReading((n) => n - 1);
  }
}

export function attachDroppedFiles(
  agent: LoomiComposerDrafts,
  files: File[],
  pathsFor: (files: File[]) => string[],
  enabled: boolean,
  defaultDomain: LoomiProps["defaultDomain"],
  projectRoot?: string | null,
  model?: string | null
) {
  if (!files.length || agent.locked.current) return;
  const chat = agent.current(enabled).mode === "chat";
  if (chat && (agent.selection || agent.brief) && !agent.focusedDomain)
    return agent.setError(t("lc.attach.unconfirmedDomain"));
  // Keep ordinary files on the existing path-based flow. Read image bytes
  // directly, without granting access to the unredacted original.
  const raster = (file: File) => chat && (rasterMime(file) || isHeicImageFile(file));
  const images = files.filter(raster);
  const ordinary = files.filter((file) => !raster(file));
  const paths = ordinary.length ? pathsFor(ordinary) : [];
  if (paths.length !== ordinary.length) return agent.setError(t("loomi.popup.dropUnrecognized"));
  if (paths.length) attachFiles(agent, paths, enabled, defaultDomain);
  if (images.length) void appendLoomiImages(agent, enabled, defaultDomain, images, projectRoot, model);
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

export function useLoomiReplicationInputs(
  agent: LoomiComposerDrafts,
  enabled: boolean,
  projectId?: string,
  supplement?: "replicate" | "replay"
) {
  const { loomiPopup } = useVeloomClient();
  const { mode, key, draft } = agent.current(enabled);
  const phase = mode === "chat" && (parseReplicationCommand(draft.text)?.mode ?? supplement);
  const { attachments } = draft;
  const apply = useEffectEvent((next: LoomiAttachment[], warnings: string[]) => {
    if (agent.read(key).attachments !== attachments || agent.locked.current) return;
    agent.edit(key, { attachments: next });
    if (warnings.length) agent.setError(warnings.join("\n"));
  });
  const report = useEffectEvent((reason: unknown) =>
    agent.setError(reason instanceof Error ? reason.message : String(reason))
  );
  // The menu and an immediate Enter must await the same inspection; a raw
  // directory is not a single-file grant and cannot be sent as one.
  const inspect = useMemo(() => {
    if (!phase || !loomiPopup?.inspectReplication) return;
    const paths = attachments.flatMap((a) =>
      a.kind === "file" &&
      (a.isDirectory === undefined || (phase === "replicate" && needsReplicationStructure(a)))
        ? [a.path]
        : []
    );
    if (!paths.length) return;
    let pending: Promise<{ next: LoomiAttachment[]; warnings: string[] }> | undefined;
    const resolve = loomiPopup.inspectReplication;
    return () =>
      (pending ??= resolve(paths, projectId, phase).then((result) => {
        const byPath = new Map(result.attachments.filter((a) => a.path).map((a) => [a.path!, a]));
        const requests = new Set(paths);
        const next = attachments.flatMap((a): LoomiAttachment[] => {
          if (a.kind !== "file") return [a];
          const info = byPath.get(a.path);
          byPath.delete(a.path);
          if (!requests.has(a.path)) return [a];
          if (!info) return [];
          return [
            {
              ...a,
              isDirectory: false,
              ...(phase === "replicate" ? { replicationStructure: info.replicationStructure ?? null } : {}),
            },
          ];
        });
        for (const [path, info] of byPath)
          next.push({
            kind: "file",
            id: info.id,
            name: info.name,
            path,
            isExternal: true,
            isDirectory: false,
            ...(phase === "replicate" ? { replicationStructure: info.replicationStructure ?? null } : {}),
          });
        return { next, warnings: result.warnings };
      }));
  }, [phase, loomiPopup, projectId, attachments]);
  useEffect(() => {
    if (!inspect) return;
    let active = true;
    void inspect()
      .then(({ next, warnings }) => {
        if (active) apply(next, warnings);
      })
      .catch((error) => {
        if (active) report(error);
      });
    return () => {
      active = false;
    };
  }, [inspect]);
  function forChat(items: LoomiAttachment[]) {
    return items.map((item) => {
      if (item.kind !== "file") return item;
      const {
        replicationStructure: _,
        replicationRole,
        replicationSingle,
        isDirectory: _dir,
        ...file
      } = item;
      return phase === "replicate" ? { ...file, replicationRole, replicationSingle } : file;
    });
  }
  function ready() {
    if (!inspect) return forChat(attachments);
    return inspect().then(({ next, warnings }) => {
      if (warnings.length) pushFloatingToast(warnings.join("\n"), { tone: "error" });
      return forChat(next);
    });
  }
  const folders = phase && duplicateFileFolders(attachments);
  const roles = phase === "replicate" ? replicationRoles(attachments) : undefined;
  return {
    ready,
    roles,
    fileLabel: (item: Extract<LoomiAttachment, { kind: "file" }>) =>
      folders && folders.has(item.id) ? folders.get(item.id) + "/" + item.name : item.name,
  };
}
