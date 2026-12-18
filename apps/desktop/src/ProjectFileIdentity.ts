import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { projectFileIdentity } from "../../../packages/shared/src/ProjectFiles.js";
import type { PromptAttachment } from "../../../packages/shared/src/Types.js";

export async function assertProjectFileIdentities(
  attachments: readonly PromptAttachment[],
  context: { projectRoot: string; assertInsideProject(path: string, root: string): Promise<string> }
) {
  for (const item of attachments) {
    if (item.kind !== "file" || item.fileIdentity === undefined) continue;
    const error = new Error(`「${item.name}」已移动、被替换或无法读取，请移除后重新选择文件。`);
    try {
      if (!item.path) throw error;
      const safe = await context.assertInsideProject(item.path, context.projectRoot);
      await access(safe, constants.R_OK);
      if ((await projectFileIdentity(safe)) !== item.fileIdentity) throw error;
    } catch {
      throw error;
    }
  }
}
