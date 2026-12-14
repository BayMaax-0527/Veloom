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
      message: "要添加文件还是文件夹？",
      buttons: ["选择文件", "选择文件夹", "取消"],
      defaultId: 0,
      cancelId: 2,
    });
    if (response === 2) return { canceled: true, filePaths: [] };
    properties = [response === 1 ? "openDirectory" : "openFile", "multiSelections"];
  }
  return dialog.showOpenDialog({ title: "选择文件、图片或文件夹", properties });
}
