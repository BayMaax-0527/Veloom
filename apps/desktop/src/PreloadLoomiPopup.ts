import type { VeloomApi } from "@veloom/shared";

/**
 * Minimal-privilege renderer bridge exposed exclusively to the `#loomi` floating popup
 * (`--veloom-loomi-popup`). Exposes only popup-scoped chat, Quick Inbox, Surface actions,
 * attested local image decode/drop inspection, and HTML document export.
 */
export function buildLoomiPopupApi(api: VeloomApi) {
  const { pickFiles, submit, getDroppedFilePaths } = api.quickInbox;
  const { getStatus: getWebSearchStatus } = api.webSearch;
  return {
    loomiPopup: api.loomiPopup,
    extensions: { resolvePersonalSkillReview: api.extensions.resolvePersonalSkillReview },
    webSearch: {
      getStatus: getWebSearchStatus,
    },
    surface: {
      app: api.surface.app,
      state: api.surface.state,
      sendMail: api.surface.sendMail,
      createCalendarEvent: api.surface.createCalendarEvent,
      exportCalendarIcs: api.surface.exportCalendarIcs,
    },
    quickInbox: { pickFiles, submit, getDroppedFilePaths },
    speech: api.speech,
    files: {
      openExternalUrl: api.files.openExternalUrl,
      readImageDataUrl: api.files.readImageDataUrl,
      resolveDroppedFiles: api.files.resolveDroppedFiles,
      exportHtmlToPdf: api.files.exportHtmlToPdf,
      exportHtmlToPng: api.files.exportHtmlToPng,
    },
    chat: { revokeTempAttachmentPaths: api.chat.revokeTempAttachmentPaths },
    diagnostics: api.diagnostics,
  };
}
