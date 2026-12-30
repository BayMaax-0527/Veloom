import {
  type CompiledParseResult,
  parseWithCompiledSchema as loomerParseWithCompiledSchema,
  type ParseCompiledSchemaOptions,
} from "@loomer/core/ldce";
import type { z } from "zod";

export {
  assertNoForcedBooleanGate,
  type CompiledOutputContract,
  type CompiledParseResult,
  type CompileOutputContractOptions,
  compileOutputContract,
  DEFAULT_RATIONALE_DESCRIPTION,
  extractJsonFromModelText,
  ForcedBooleanGateError,
  type OpenAiStrictJsonSchemaPayload,
  type ParseCompiledSchemaOptions,
  type TargetCompileOptions,
  toCompactTypeDsl,
  toGeminiJsonSchema,
  toOpenAiStrictSchema,
  toStandardToolJsonSchema,
} from "@loomer/core/ldce";

export function parseWithCompiledSchema<T>(
  zodSchema: z.ZodType<T>,
  rawTextOrObj: unknown,
  options: ParseCompiledSchemaOptions = {}
): CompiledParseResult<T> {
  return loomerParseWithCompiledSchema(zodSchema, rawTextOrObj, {
    locale: "zh-CN",
    ...options,
  });
}
