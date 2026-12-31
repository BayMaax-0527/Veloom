import { z } from "zod";

/** Structured reply intent. Never infer deadlines or a recipient from the delivered body. */
export const followUpExpectationSchema = z
  .strictObject({
    expectsReply: z.boolean(),
    expectedByMs: z
      .number()
      .int()
      .positive()
      .max(8640000000000000)
      .optional()
      .describe("有明确回复时限时填写 Unix 毫秒时间戳"),
    counterpartyName: z.string().trim().min(1).max(256).optional(),
    topic: z.string().trim().min(1).max(500).optional(),
  })
  .describe("仅在需要等待对方回复时设置 expectsReply=true，topic 说明等待事项");
