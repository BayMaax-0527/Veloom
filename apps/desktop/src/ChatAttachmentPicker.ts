import { t } from "@veloom/shared/I18nRuntime.js";
import type {
  MessageBoxOptions,
  MessageBoxReturnValue,
  OpenDialogOptions,
  OpenDialogReturnValue,
} from "electron";

export async function chooseChatAttachmentPaths(
  platform: NodeJS.Platform,
  dialog: {
    showMessageBox: (options: MessageBoxOptions) => Promise<MessageBoxReturnValue>;
    showOpenDialog: (options: OpenDialogOptions) => Promise<OpenDialogReturnValue>;
  }
): Promise<OpenDialogReturnValue> {
  let properties: OpenDialogOptions["properties"] = ["openFile", "openDirectory", "multiSelections"];
  if (platform !== "darwin") {
    const { response } = await dialog.showMessageBox({
      type: "question",
      message: t("rt.dialog.pickAttachPrompt"),
      buttons: [t("rt.dialog.pickAttachFiles"), t("rt.dialog.pickAttachFolder"), t("rt.dialog.cancel")],
      defaultId: 0,
      cancelId: 2,
    });
    if (response === 2) return { canceled: true, filePaths: [] };
    properties = [response === 1 ? "openDirectory" : "openFile", "multiSelections"];
  }
  return dialog.showOpenDialog({ title: t("rt.dialog.pickAttachTitle"), properties });
}
