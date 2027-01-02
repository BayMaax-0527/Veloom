import { z } from "zod";

const emptyTuple = z.tuple([]);
const speechLanguageEnum = z.enum(["auto", "zh", "en", "yue", "ja", "ko"]);

const speechStartSessionSchema = z
  .looseObject({
    engine: z.enum(["local_sensevoice", "cloud_api"]).optional(),
    language: speechLanguageEnum.optional(),
    projectId: z.string().max(256).nullish(),
    projectRoot: z.string().max(2048).nullish(),
    privacyProtected: z.boolean().optional(),
    domain: z.enum(["work", "personal"]).optional(),
    recordAudioPath: z.string().max(2048).nullish(),
  })
  .nullish();

const fileTranscribeId = z.string().trim().min(1).max(128);
const transcribeWorkspaceMediaSchema = z.strictObject({
  projectRoot: z.string().min(1).max(4096),
  filePath: z.string().min(1).max(4096),
  projectId: z.string().max(256).nullish(),
  ingestToLoomi: z.boolean().optional(),
  domain: z.enum(["work", "personal"]).optional(),
  language: speechLanguageEnum.optional(),
  jobId: fileTranscribeId.optional(),
});

const ingestMarkdownToLoomiSchema = z.strictObject({
  projectRoot: z.string().min(1).max(4096),
  filePath: z.string().min(1).max(4096),
  projectId: z.string().max(256).nullish(),
  domain: z.enum(["work", "personal"]).optional(),
});

export const SPEECH_IPC_SCHEMAS: Readonly<Record<string, z.ZodType>> = {
  "veloom:speech:getStatus": emptyTuple,
  "veloom:speech:cancelInstall": emptyTuple,
  "veloom:speech:uninstall": emptyTuple,
  "veloom:speech:openSettings": emptyTuple,
  "veloom:speech:install": z.tuple([
    z.enum(["auto", "official", "mirror"]).nullish(),
    z.enum(["paraformer_zh_en", "sensevoice_small"]).nullish(),
  ]),
  "veloom:speech:checkMicPermission": z.tuple([z.boolean().optional()]),
  "veloom:speech:startSession": z.tuple([speechStartSessionSchema]),
  "veloom:speech:cancelFileTranscribe": z.tuple([fileTranscribeId]),
  "veloom:speech:transcribeWorkspaceMedia": z.tuple([transcribeWorkspaceMediaSchema]),
  "veloom:speech:ingestDocToLoomi": z.tuple([ingestMarkdownToLoomiSchema]),
};
