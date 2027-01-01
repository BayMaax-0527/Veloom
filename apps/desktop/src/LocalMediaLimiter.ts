import { AsyncSemaphore, sofficeSemaphore } from "@veloom/shared/SofficeRunner.js";

export { AsyncSemaphore, sofficeSemaphore };
export const ocrSemaphore = new AsyncSemaphore(2);
export const officeWorkerSemaphore = new AsyncSemaphore(3);

export const HARDENED_PDFJS_OPTIONS = {
  disableFontFace: true,
  useSystemFonts: true,
  verbosity: 0,
} as const;
