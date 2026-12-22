import { z } from "zod";

export const taskAccessSchema = z.strictObject({
  providerId: z.string().min(1).max(512),
  modelId: z.string().max(512).nullable(),
  preset: z.enum(["ask", "assist", "full"]),
  readOnly: z.boolean().optional(),
  noCommands: z.boolean().optional(),
  noExtensions: z.boolean().optional(),
  noDesktop: z.boolean().optional(),
  noNetwork: z.boolean().optional(),
});
export type TaskAccess = z.infer<typeof taskAccessSchema>;
// Replaying a question cannot carry a one-task elevation to a new execution.
export const retryAccessSchema = taskAccessSchema.extend({ preset: z.enum(["ask", "assist"]) });
export type RetryAccess = z.infer<typeof retryAccessSchema>;
export function retryAccess(
  choice?: TaskAccess,
  target?: Pick<TaskAccess, "providerId" | "modelId">
): RetryAccess | undefined {
  if (!choice?.providerId.startsWith("api:")) return;
  if (!target) return { ...choice, preset: choice.preset === "assist" ? "assist" : "ask" };
  if (!target.providerId.startsWith("api:")) return;
  // Only restrictions travel to another API model. ACP uses the engine’s own modes.
  return { ...choice, providerId: target.providerId, modelId: target.modelId, preset: "ask" };
}

export function checkTaskAccess(access: TaskAccess | undefined, providerId: string, modelId?: string | null) {
  if (!access) return;
  if (
    !providerId.startsWith("api:") ||
    providerId !== access.providerId ||
    (access.preset === "full" && !access.modelId && Boolean(modelId)) ||
    (access.modelId && modelId && access.modelId !== modelId)
  )
    throw new Error("连接或模型已变更，请重新选择授权范围。");
}
