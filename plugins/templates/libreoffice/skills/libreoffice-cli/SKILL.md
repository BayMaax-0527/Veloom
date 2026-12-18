---
name: libreoffice-cli
description: 调用本机官方 LibreOffice 命令行（soffice --headless）执行 PPT/Word/Excel 转为 PDF 或现代 OOXML 格式转换，并配合 Veloom 右栏实现像素级版式预览。
---

# LibreOffice 官方命令行（`soffice`）文档渲染与转换

1. **确认本机 `soffice` 可用**：
   - macOS 默认路径：`/Applications/LibreOffice.app/Contents/MacOS/soffice` 或 `/opt/homebrew/bin/soffice`。
   - Windows 默认路径：`C:\Program Files\LibreOffice\program\soffice.exe`。
   - 运行 `soffice --version` 核对版本；若未安装，请引导用户通过 Homebrew（`brew install --cask libreoffice`）、winget（`winget install TheDocumentFoundation.LibreOffice`）或官方下载页 `https://www.libreoffice.org/download/download-libreoffice/` 安装。
2. **使用独立用户配置目录避免进程锁冲突**：
   - 执行无头转换时，始终传入临时配置目录与 `--headless`，避免与桌面已打开的 LibreOffice 实例冲突：
     ```bash
     soffice --headless -env:UserInstallation=file:///tmp/lo-profile --convert-to pdf --outdir "<输出目录>" "<源文件>"
     ```
3. **常见格式转换**：
   - PPT / Word 转高保真 PDF：`--convert-to pdf`
   - 旧版 `.doc` / `.ppt` / `.xls` 升级为现代格式：`--convert-to docx` / `--convert-to pptx` / `--convert-to xlsx`
4. **合规与安全约束**：
   - 仅以独立子进程方式调用用户本机安装的官方原版 LibreOffice（MPL-2.0），禁止修改或重新分发二进制文件。
   - 输出文件默认写入用户当前工作空间或明确指定的导出目录，不覆盖原始文件。
