import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, posix, resolve } from "node:path";
import { build } from "esbuild";

export const desktopEntries = [
  "dist/desktop/main.js",
  "dist/desktop/preload.cjs",
  "dist/desktop/CoreOfficeWorker.js",
  "dist/desktop/BackupWorker.js",
  "dist/desktop/SheetWorker.js",
  "dist/desktop/speech-worker.cjs",
  "dist/desktop/cua-proxy.js",
  "dist/desktop/cua-observer.mjs",
  "dist/workspace-mcp/server.js",
  "dist/workspace-mcp/relay.js",
];

// Runtime-resolved entries. MainRuntime passes the detected local Codex CLI via CODEX_PATH.
// Do not ship another CLI, any of its profiles, or the development .bin directory.
const adapter = "node_modules/@agentclientprotocol/codex-acp/dist/index.js";
export const adapterEntry = adapter;
const nativeBinding = "node_modules/@napi-rs/canvas-darwin-arm64/skia.darwin-arm64.node";
const CANVAS_NATIVE_BINDING_RE = /^node_modules\/@napi-rs\/canvas-[a-z0-9-]+\/skia\.[a-z0-9-]+\.node$/;

export const MACOS_CALENDAR_USAGE_DESCRIPTION =
  "在你选择并授权系统日历后，脉络用于读取所选日历忙闲与日程，并仅在你逐项确认签发后将本人日程写入指定可写日历（不发送邀请）。";
export const MACOS_CALENDAR_WRITE_USAGE_DESCRIPTION =
  "仅在你逐项确认并签发后，将本人日程写入你指定的 macOS 可写日历，不会自动发送参会邀请。";
export const MACOS_MICROPHONE_USAGE_DESCRIPTION =
  "在你主动点击语音输入按钮后，Veloom 使用麦克风录制当前语音并转写为输入框草稿。";

export interface MacosBundlePlistInput {
  bundleName: string;
  displayName: string;
  bundleId: string;
  executableName: string;
  version: string;
  iconFileName?: string;
}

export const MACOS_STRIPPED_STOCK_PLIST_KEYS = [
  "NSAppTransportSecurity",
  "NSCameraUsageDescription",
  "NSBluetoothAlwaysUsageDescription",
  "NSBluetoothPeripheralUsageDescription",
] as const;

export function macosUrlTypesPlist(bundleId: string): Array<{
  CFBundleTypeRole: string;
  CFBundleURLName: string;
  CFBundleURLSchemes: string[];
}> {
  return [
    {
      CFBundleTypeRole: "Editor",
      CFBundleURLName: bundleId,
      CFBundleURLSchemes: ["veloom"],
    },
  ];
}

export function buildMacosHelperBundleId(mainBundleId: string, helperAppName: string): string {
  const roleMatch = /\(([^)]+)\)\.app$/i.exec(helperAppName);
  const roleSlug = roleMatch?.[1]
    ?.trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
  return roleSlug ? `${mainBundleId}.helper.${roleSlug}` : `${mainBundleId}.helper`;
}

export function macosBundlePlistProps(input: MacosBundlePlistInput): Record<string, string> {
  const shortVersion = input.version.split("-")[0] || input.version;
  return {
    CFBundleName: input.bundleName,
    CFBundleDisplayName: input.displayName,
    CFBundleIdentifier: input.bundleId,
    CFBundleExecutable: input.executableName,
    CFBundleIconFile: input.iconFileName ?? "Veloom.icns",
    CFBundleShortVersionString: shortVersion,
    CFBundleVersion: shortVersion,
    NSCalendarsFullAccessUsageDescription: MACOS_CALENDAR_USAGE_DESCRIPTION,
    NSCalendarsWriteOnlyAccessUsageDescription: MACOS_CALENDAR_WRITE_USAGE_DESCRIPTION,
    NSCalendarsUsageDescription: MACOS_CALENDAR_USAGE_DESCRIPTION,
    NSMicrophoneUsageDescription: MACOS_MICROPHONE_USAGE_DESCRIPTION,
  };
}

export const RUNTIME_VERIFICATION_MODULES = [
  "@agentclientprotocol/sdk",
  "@modelcontextprotocol/sdk/client/index.js",
  "@modelcontextprotocol/sdk/server/mcp.js",
  "@xmldom/xmldom",
  "zod",
  "docx",
  "exceljs",
  "jszip",
  "mammoth",
  "zip-stream",
  "@napi-rs/canvas",
  "pdf-lib",
  "@pdf-lib/fontkit",
  "pdfjs-dist/legacy/build/pdf.mjs",
  "pdfjs-dist/legacy/build/pdf.worker.mjs",
] as const;

export function verifyRuntimeModuleResolution(cwd: string): void {
  const code = [
    'import { realpathSync } from "node:fs";',
    'import { resolve, sep } from "node:path";',
    'import { fileURLToPath } from "node:url";',
    'const norm = (p) => (process.platform === "win32" ? p.toLowerCase() : p);',
    'const base = norm(realpathSync(resolve(process.cwd(), "node_modules"))) + sep;',
    "for (const name of " + JSON.stringify(RUNTIME_VERIFICATION_MODULES) + ") {",
    "  const resolvedPath = norm(realpathSync(fileURLToPath(import.meta.resolve(name))));",
    '  if (!resolvedPath.startsWith(base)) throw new Error("非包内依赖 " + name);',
    "  await import(name);",
    "}",
  ].join("\n");
  const sysRoot = process.env.SystemRoot ?? "C:\\Windows";
  const env: NodeJS.ProcessEnv =
    process.platform === "win32"
      ? {
          SystemRoot: sysRoot,
          PATH: `${sysRoot}\\System32;${sysRoot}`,
          TEMP: process.env.TEMP ?? process.env.TMP ?? "C:\\Temp",
          DISABLE_SYSTEM_FONTS_LOAD: "1",
        }
      : {
          PATH: "/usr/bin:/bin",
          HOME: "/var/empty",
          DISABLE_SYSTEM_FONTS_LOAD: "1",
        };
  execFileSync(process.execPath, ["--no-global-search-paths", "--input-type=module", "-e", code], {
    cwd,
    stdio: "pipe",
    timeout: 30000,
    env,
  });
}

/**
 * Verifies post-ASAR-split ESM & CJS module resolution across both `app.asar` and `app.asar.unpacked`
 * using the real Electron runtime (`ELECTRON_RUN_AS_NODE=1`), catching broken external imports,
 * missing `package.json` `"type": "module"`, or broken worker thread resolution.
 */
export function verifyPackagedAsarRuntime(asarPath: string, electronBinaryPath: string): void {
  const unpackedDir = `${asarPath}.unpacked`;
  const checkCode = [
    'import { existsSync } from "node:fs";',
    'import { join } from "node:path";',
    'import { pathToFileURL } from "node:url";',
    'import { Worker } from "node:worker_threads";',
    `const asarPath = ${JSON.stringify(asarPath)};`,
    `const unpackedDir = ${JSON.stringify(unpackedDir)};`,
    `const mods = ${JSON.stringify(RUNTIME_VERIFICATION_MODULES)};`,
    'for (const rel of ["dist/workspace-mcp/server.js", "dist/workspace-mcp/relay.js", "dist/desktop/CodexEphemeral.mjs", "node_modules/@agentclientprotocol/codex-acp/dist/index.js"]) {',
    "  const full = join(asarPath, rel);",
    '  if (!existsSync(full)) throw new Error("Missing packed ASAR entry: " + full);',
    "}",
    'if (!existsSync(join(unpackedDir, "package.json"))) throw new Error("Missing app.asar.unpacked/package.json");',
    'const asarMainUrl = pathToFileURL(join(asarPath, "dist/desktop/main.js")).href;',
    "for (const name of mods) {",
    "  const resolvedUrl = import.meta.resolve(name, asarMainUrl);",
    "  await import(resolvedUrl);",
    "}",
    'await import(pathToFileURL(join(unpackedDir, "dist/desktop/cua-observer.mjs")).href);',
    'for (const workerRel of ["dist/desktop/CoreOfficeWorker.js", "dist/desktop/SheetWorker.js", "dist/desktop/BackupWorker.js"]) {',
    "  await new Promise((resolveWorker, rejectWorker) => {",
    "    const w = new Worker(pathToFileURL(join(asarPath, workerRel)), {",
    "      execArgv: [],",
    '      workerData: { type: ".docx", bytes: new Uint8Array([1, 2, 3]), entry: "SheetWorker", job: { type: "__ping__" } },',
    "    });",
    "    let loaderErr = null;",
    '    w.once("error", (err) => {',
    "      if (/ERR_MODULE_NOT_FOUND|Cannot find package|Cannot use import statement/.test(String(err))) loaderErr = err;",
    "    });",
    '    w.once("message", () => resolveWorker(null));',
    '    w.once("exit", () => (loaderErr ? rejectWorker(loaderErr) : resolveWorker(null)));',
    "  });",
    "}",
  ].join("\n");
  execFileSync(electronBinaryPath, ["--input-type=module", "-e", checkCode], {
    stdio: "pipe",
    timeout: 30_000,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      DISABLE_SYSTEM_FONTS_LOAD: "1",
    },
  });
}

export function readValidatedElectronRuntimeVersion(root: string): string {
  const runtime = readFileSync(requireFile(root, "node_modules/electron/dist/version"), "utf8").trim();
  const lockPkg = JSON.parse(readFileSync(requireFile(root, "package-lock.json"), "utf8")).packages?.[
    "node_modules/electron"
  ];
  if (!runtime || runtime !== lockPkg?.version) {
    throw new Error("Electron 与锁文件版本不一致");
  }
  return runtime;
}
const dynamicEntries = [
  adapter,
  "node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs",
  "node_modules/@napi-rs/canvas/index.js",
];

export const bundledPlugins = [
  "connectors/calendar/plugin.json",
  "connectors/mail/plugin.json",
  "intelligent-ui/plugin.json",
  "intelligent-ui/skills/veloom-intelligent-ui/SKILL.md",
  "templates/charts/plugin.json",
  "templates/charts/skills/veloom-charts/SKILL.md",
  "templates/charts/mcp/ChartsMcpValidator.mjs",
  "templates/charts/mcp/ChartsMcpServer.mjs",
  ...["computeruse", "dingtalk", "feishu", "libreoffice", "volcengine", "wecom"].flatMap((id) => [
    "templates/" + id + "/plugin.json",
    "templates/" + id + "/skills/" + (id === "dingtalk" ? "dingtalk-distill" : id + "-cli") + "/SKILL.md",
  ]),
].map((file) => "plugins/" + file);

export const BINARY_ASSET_RE =
  /\.(?:icns|png|jpg|jpeg|webp|ico|node|wasm|bin|pak|dat|dylib|dll|so|bcmap|pfb|ttf|otf|woff2|pdf|docx|xlsx|pptx|wav|mp3|mp4)$/i;

export const iconFile = "apps/desktop/assets/icons/icon.icns";
const icons = [
  "app-icon-light.png",
  "app-icon-dark.png",
  "icon-light.icns",
  "icon-dark.icns",
  "icon.icns",
  "icon.ico",
  "icon-light.ico",
  "icon-dark.ico",
  "trayTemplate.png",
  "trayTemplate@2x.png",
  "trayTemplate@3x.png",
  "tray-white.png",
  "tray-white@2x.png",
  "tray-dark.png",
  "tray-dark@2x.png",
].map((file) => "apps/desktop/assets/icons/" + file);

export function requireFile(root: string, file: string) {
  if (!file || file.includes("\\") || file.split("/").some((part) => !part || part.startsWith("."))) {
    throw new Error("不安全的打包路径 " + file);
  }
  const absolute = join(root, file);
  if (realpathSync(absolute) !== absolute || !lstatSync(absolute).isFile()) {
    throw new Error("打包输入必须是目录内的普通文件 " + file);
  }
  return absolute;
}

const UI_PDFJS_RESOURCE_RE =
  /^dist\/ui\/pdfjs\/(?:cmaps\/[^/.][^/]*\.bcmap|standard_fonts\/[^/.][^/]*\.(?:pfb|ttf|otf))$/;

function collectUiPdfjsResourceFiles(root: string): string[] {
  const out: string[] = [];
  for (const subdir of ["cmaps", "standard_fonts"] as const) {
    const relDir = `dist/ui/pdfjs/${subdir}`;
    const absDir = join(root, relDir);
    if (!existsSync(absDir)) {
      throw new Error(`缺少前端 PDF 运行时资源目录 ${relDir}`);
    }
    for (const entry of readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      if (!entry.isFile()) continue;
      const rel = `${relDir}/${entry.name}`;
      if (UI_PDFJS_RESOURCE_RE.test(rel)) {
        out.push(rel);
      }
    }
  }
  if (!out.some((f) => f.includes("/cmaps/") && f.endsWith(".bcmap"))) {
    throw new Error("缺少 dist/ui/pdfjs/cmaps/*.bcmap 字体映射文件");
  }
  if (!out.some((f) => f.includes("/standard_fonts/") && /\.(?:pfb|ttf|otf)$/.test(f))) {
    throw new Error("缺少 dist/ui/pdfjs/standard_fonts 标准字体文件");
  }
  return out;
}

// Follow the actual index and Vite's static, lazy and worker references, ignoring unreferenced
// chunks and any stray files under dist. Vite emits JS strings with several quote styles.
export function uiFiles(load: (file: string) => string, root?: string) {
  const files = new Set(["dist/ui/index.html"]);
  const references = /(?:^|["'\x60/])([A-Za-z0-9_][A-Za-z0-9_.-]*-[A-Za-z0-9_-]{8}\.(?:m?js|css))["'\x60]/g;
  for (const file of files) {
    for (const match of load(file).matchAll(references)) files.add("dist/ui/assets/" + match[1]);
  }
  if (![...files].some((file) => /\/index-[\w-]{8}\.js$/.test(file))) throw new Error("缺少 Vite 页面入口");
  const pdfjsAssets = root ? collectUiPdfjsResourceFiles(root) : [];
  return [...files, "dist/ui/favicon-light.svg", "dist/ui/favicon-dark.svg", ...pdfjsAssets];
}

const license = /^(?:licen[cs]e|notice|copying)(?:[_-][a-z0-9]+)?(?:\.(?:md|txt))?$/i;
const PDFJS_RESOURCE_RE =
  /^node_modules\/pdfjs-dist\/(?:cmaps\/[^/]+\.bcmap|standard_fonts\/[^/]+\.(?:pfb|ttf|otf))$/;
export function allowedDependency(file: string) {
  if (
    !file.startsWith("node_modules/") ||
    file.includes("\\") ||
    file
      .split("/")
      .some(
        (part) =>
          !part ||
          part.startsWith(".") ||
          /^(?:__)?(?:tests?|fixtures?|examples?|mocks?|specs?|demos?)(?:__|[._-]|$)/i.test(part) ||
          /\.(?:test|spec)\./i.test(part)
      )
  )
    return false;
  return (
    license.test(basename(file)) ||
    /\.(?:[cm]?js|json)$/.test(file) ||
    CANVAS_NATIVE_BINDING_RE.test(file) ||
    PDFJS_RESOURCE_RE.test(file)
  );
}

type LockRecord = { version: string; dev?: boolean; link?: boolean; integrity?: string };

function collectPdfjsResourceFiles(root: string): string[] {
  const out: string[] = [];
  for (const subdir of ["cmaps", "standard_fonts"] as const) {
    const relDir = `node_modules/pdfjs-dist/${subdir}`;
    const absDir = join(root, relDir);
    if (!existsSync(absDir)) {
      throw new Error(`缺少 PDF 运行时资源目录 ${relDir}`);
    }
    for (const entry of readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      if (!entry.isFile()) continue;
      const rel = `${relDir}/${entry.name}`;
      if (allowedDependency(rel)) {
        out.push(rel);
      }
    }
  }
  if (!out.some((f) => f.includes("/cmaps/") && f.endsWith(".bcmap"))) {
    throw new Error("缺少 pdfjs-dist/cmaps/*.bcmap 字体映射文件");
  }
  if (!out.some((f) => f.includes("/standard_fonts/") && /\.(?:pfb|ttf|otf)$/.test(f))) {
    throw new Error("缺少 pdfjs-dist/standard_fonts 标准字体文件");
  }
  return out;
}

// Use esbuild only for a dependency graph. Copy the original modules, native code and Node
// package boundaries, retaining ESM/CJS and relative module resolution exactly as installed.
async function nodeFiles(root: string) {
  const entryPoints = [...desktopEntries, ...dynamicEntries];
  for (const entry of entryPoints) requireFile(root, entry);
  const graph = await build({
    absWorkingDir: root,
    entryPoints,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    external: ["electron"],
    conditions: ["node", "node-addons", "module-sync"],
    mainFields: ["main"],
    loader: { ".node": "file" },
    metafile: true,
    write: false,
    outdir: "dist/trace",
    logLevel: "silent",
  });
  const lock: Record<string, LockRecord> = JSON.parse(
    readFileSync(requireFile(root, "package-lock.json"), "utf8")
  ).packages;
  const packages = new Set<string>();
  const modules = new Set<string>();
  const boundaries = new Set<string>();
  for (const rawFile of Object.keys(graph.metafile.inputs)) {
    const file = rawFile.replaceAll("\\", "/");
    if (desktopEntries.includes(file)) continue;
    if (!allowedDependency(file)) throw new Error("不允许携带该依赖文件 " + file);
    modules.add(file);
    let dir = posix.dirname(file);
    while (dir !== "." && !lock[dir]) {
      if (!boundaries.has(dir)) {
        boundaries.add(dir);
        const manifest = posix.join(dir, "package.json");
        if (existsSync(resolve(root, manifest))) modules.add(manifest);
      }
      dir = posix.dirname(dir);
    }
    if (packages.has(dir)) continue;
    const record = lock[dir];
    const manifest = posix.join(dir, "package.json");
    if (
      !record?.integrity ||
      record.dev ||
      record.link ||
      JSON.parse(readFileSync(requireFile(root, manifest), "utf8")).version !== record.version
    ) {
      throw new Error("依赖未锁定为生产版本 " + dir);
    }
    packages.add(dir);
    modules.add(manifest);
    for (const name of readdirSync(join(root, dir))) {
      if (license.test(name)) modules.add(posix.join(dir, name));
    }
  }
  for (const pdfAsset of collectPdfjsResourceFiles(root)) {
    modules.add(pdfAsset);
  }
  const hasNativeCanvas =
    process.platform === "darwin" && process.arch === "arm64"
      ? modules.has(nativeBinding)
      : [...modules].some((item) => CANVAS_NATIVE_BINDING_RE.test(item));
  if (!hasNativeCanvas) throw new Error("缺少本机 PDF 解析所需的原生 Skia 模块");
  return { modules, packages };
}

export function checkContent(file: string, data: string) {
  // Fail without printing the matching payload or its surrounding text.
  if (
    /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----|\b(?:sk-(?:proj-)?[a-zA-Z0-9_-]{28,}|gh[pousr]_[a-zA-Z0-9]{32,}|AKIA[A-Z0-9]{16})\b/.test(
      data
    )
  ) {
    throw new Error("疑似凭据，停止打包 " + file);
  }
}

function collectBundledShowcaseFiles(root: string): string[] {
  const showcaseRoot = join(root, "examples", "showcase");
  if (!existsSync(showcaseRoot)) {
    throw new Error(`Missing required starter showcase directory: ${showcaseRoot}`);
  }
  const out: string[] = [];
  const walk = (absDir: string, relPrefix: string) => {
    for (const entry of readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      if (entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
      const rel = `${relPrefix}/${entry.name}`;
      const abs = join(absDir, entry.name);
      if (entry.isDirectory()) walk(abs, rel);
      else if (entry.isFile()) out.push(rel);
    }
  };
  walk(showcaseRoot, "examples/showcase");
  if (out.length === 0) {
    throw new Error(`Starter showcase directory is empty: ${showcaseRoot}`);
  }
  return out;
}

export async function desktopAssets(root: string) {
  const { modules, packages } = await nodeFiles(root);
  const ui = uiFiles((path) => readFileSync(requireFile(root, path), "utf8"), root);
  const showcase = collectBundledShowcaseFiles(root);
  const files = [
    ...desktopEntries,
    "dist/desktop/CodexEphemeral.mjs",
    ...readdirSync(join(root, "apps/desktop/src/VeloomOffice"))
      .filter((name) => name.endsWith(".py"))
      .map((name) => "dist/desktop/VeloomOffice/" + name),
    ...ui,
    ...icons,
    ...bundledPlugins,
    ...showcase,
    ...modules,
  ].sort();
  for (const file of files) requireFile(root, file);
  return { files, packages: packages.size, ui: ui.length };
}
