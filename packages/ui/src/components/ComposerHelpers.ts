import type {
  AvailableCommandItem,
  PromptAttachment,
  SkillInfo,
} from "../../../shared/src/Types.js";

export const MAX_IMAGES_PER_MESSAGE = 10;
export const MAX_IMAGE_BYTES = 15 * 1024 * 1024;

export interface MentionOption {
  id: string;
  kind: "file" | "loom_note";
  name: string;
  subtitle: string;
  path: string;
  relativePath: string;
  isDirectory?: boolean;
}

export interface SlashOption {
  name: string;
  description: string;
  source: "acp" | "skill";
}

const LOOM_ROLE_LABELS: Record<string, string> = {
  entity: "人物与组织",
  matter: "事项与项目",
  domain: "领域与知识",
  case: "案例与复盘",
  method: "方法与套路",
};

export function formatLoomRoleLabel(role: string): string {
  return LOOM_ROLE_LABELS[role] ?? role;
}

export function readFileAsImageAttachment(file: File): Promise<PromptAttachment | null> {
  if (!file.type.startsWith("image/")) return Promise.resolve(null);
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      const dataBase64 = comma >= 0 ? result.slice(comma + 1) : "";
      if (!dataBase64) {
        resolve(null);
        return;
      }
      resolve({
        id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        kind: "image",
        name: file.name || "粘贴的图片.png",
        mimeType: file.type || "image/png",
        dataBase64,
      });
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

export function detectAtTrigger(text: string, caretPos: number): { start: number; query: string } | null {
  const before = text.slice(0, caretPos);
  const match = /(?:^|\s)@([^\s@]*)$/.exec(before);
  if (!match) return null;
  const query = match[1] ?? "";
  const start = caretPos - query.length - 1;
  return { start, query };
}

export function detectSlashTrigger(text: string, caretPos: number): { query: string } | null {
  const before = text.slice(0, caretPos);
  const match = /^\/([^\s/]*)$/.exec(before);
  if (!match) return null;
  return { query: match[1] ?? "" };
}

export function buildMentionOptions(
  rawQuery: string,
  allLoomCandidates: MentionOption[],
  allFileCandidates: MentionOption[]
): MentionOption[] {
  const q = rawQuery.trim().toLowerCase();
  const loomOut: MentionOption[] = [];
  const fileOut: MentionOption[] = [];

  for (const item of allLoomCandidates) {
    if (
      !q ||
      item.name.toLowerCase().includes(q) ||
      item.relativePath.toLowerCase().includes(q)
    ) {
      loomOut.push(item);
      if (loomOut.length >= 6) break;
    }
  }

  for (const f of allFileCandidates) {
    if (
      !q ||
      f.name.toLowerCase().includes(q) ||
      f.relativePath.toLowerCase().includes(q)
    ) {
      fileOut.push({ ...f, subtitle: f.relativePath });
      if (fileOut.length >= 12) break;
    }
  }

  return [...loomOut, ...fileOut].slice(0, 16);
}

export function buildSlashOptions(
  rawQuery: string,
  availableCommands: AvailableCommandItem[],
  skills: SkillInfo[]
): SlashOption[] {
  const q = rawQuery.trim().toLowerCase();
  const map = new Map<string, SlashOption>();

  for (const cmd of availableCommands) {
    const cleanName = cmd.name.replace(/^\/+/, "");
    if (!cleanName) continue;
    map.set(cleanName.toLowerCase(), {
      name: cleanName,
      description: cmd.description || "ACP 引擎内置命令",
      source: "acp",
    });
  }

  for (const sk of skills) {
    const key = sk.name.toLowerCase();
    if (!map.has(key)) {
      map.set(key, {
        name: sk.name,
        description: sk.description || `Agent Skill (${sk.scope})`,
        source: "skill",
      });
    }
  }

  return Array.from(map.values())
    .filter((item) => !q || item.name.toLowerCase().includes(q) || item.description.toLowerCase().includes(q))
    .slice(0, 12);
}

export function mergePromptAttachments(
  current: PromptAttachment[],
  incoming: PromptAttachment[],
  warnings: string[] = []
): { added: PromptAttachment[]; nextAttachments: PromptAttachment[]; warning: string | null } {
  const existingImages = current.filter((a) => a.kind === "image").length;
  let nextImages = existingImages;
  const existingPaths = new Set(
    current
      .filter((a) => a.kind !== "image" && a.path)
      .map((a) => `${a.kind}:${a.path}`)
  );

  const added: PromptAttachment[] = [];
  const extraWarnings = [...warnings];

  for (const att of incoming) {
    if (att.kind === "image") {
      if (nextImages >= MAX_IMAGES_PER_MESSAGE) {
        extraWarnings.push(`一条消息最多添加 ${MAX_IMAGES_PER_MESSAGE} 张图片`);
        continue;
      }
      nextImages += 1;
      added.push(att);
    } else {
      const key = att.path ? `${att.kind}:${att.path}` : att.id;
      if (existingPaths.has(key)) continue;
      existingPaths.add(key);
      added.push(att);
    }
  }

  return {
    added,
    nextAttachments: added.length > 0 ? [...current, ...added] : current,
    warning: extraWarnings.length > 0 ? extraWarnings[0] : null,
  };
}
