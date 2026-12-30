import { createMandateSignatures } from "@loomer/core/delivery";

export {
  buildTemporaryWatchCheckWireSchema,
  type MandateSignature,
  type MandateStepContext,
  mandateAskDecisionSchema,
  mandateAuditAssessmentSchema,
  mandateFileAuditWireSchema,
  mandateFilePatchWireSchema,
  mandateFileReplaceSchema,
  mandateMailAuditWireSchema,
  mandateMailDraftWireSchema,
  mandateMailSendSchema,
  mandateWaitDecisionSchema,
  missedMandateNoticeWireSchema,
  type TemporaryWatchCheckContext,
  type TemporaryWatchCheckOutcome,
} from "@loomer/core/delivery";

const ZH_CN_MANDATE_SIGNATURES = createMandateSignatures("zh-CN");

export const mandateMailDraftSignature = ZH_CN_MANDATE_SIGNATURES.mandateMailDraftSignature;
export const mandateMailAuditSignature = ZH_CN_MANDATE_SIGNATURES.mandateMailAuditSignature;
export const mandateFilePatchSignature = ZH_CN_MANDATE_SIGNATURES.mandateFilePatchSignature;
export const mandateFileAuditSignature = ZH_CN_MANDATE_SIGNATURES.mandateFileAuditSignature;
export const missedMandateNoticeSignature = ZH_CN_MANDATE_SIGNATURES.missedMandateNoticeSignature;
export const temporaryWatchCheckSignature = ZH_CN_MANDATE_SIGNATURES.temporaryWatchCheckSignature;
