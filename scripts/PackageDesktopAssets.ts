import { build } from "esbuild";
import { existsSync, lstatSync, readFileSync, realpathSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export const desktopEntries = [
  "dist/desktop/main.js",
  "dist/desktop/preload.cjs",
  "dist/desktop/CoreWorker.cjs",
  "dist/desktop/CoreOfficeWorker.js",
  "dist/desktop/speech-worker.cjs",
  "dist/workspace-mcp/server.js",
  "dist/workspace-mcp/relay.js",
];

// Runtime-resolved entries. MainRuntime passes the detected local Codex CLI via CODEX_PATH.
// Do not ship another CLI, any of its profiles, or the development .bin directory.
const adapter = "node_modules/@agentclientprotocol/codex-acp/dist/index.js";
export const adapterEntry = adapter;
const nativeBinding = "node_modules/@napi-rs/canvas-darwin-arm64/skia.darwin-arm64.node";
const dynamicEntries = [
  adapter,
  "node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs",
  "node_modules/@napi-rs/canvas/index.js",
];

export const bundledPlugins = [
  "connectors/calendar/plugin.json",
  "connectors/mail/plugin.json",
  "context-loom/plugin.json",
  ...["dingtalk", "feishu", "volcengine", "wecom"].flatMap((id) => [
    "templates/" + id + "/plugin.json",
    "templates/" + id + "/skills/" + (id === "dingtalk" ? "dingtalk-distill" : id + "-cli") + "/SKILL.md",
  ]),
].map((file) => "plugins/" + file);

export const iconFile = "apps/desktop/assets/icons/icon.icns";
const icons = [
  "app-icon-light.png",
  "app-icon-dark.png",
  "icon-light.icns",
  "icon-dark.icns",
  "icon.icns",
  "trayTemplate.png",
  "trayTemplate@2x.png",
  "trayTemplate@3x.png",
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

// Follow the actual index and Vite's static, lazy and worker references, ignoring unreferenced
// chunks and any stray files under dist. Vite emits JS strings with several quote styles.
export function uiFiles(load: (file: string) => string) {
  const files = new Set(["dist/ui/index.html"]);
  const references = /(?:^|["'\x60/])([A-Za-z0-9_][A-Za-z0-9_.-]*-[A-Za-z0-9_-]{8}\.(?:m?js|css))["'\x60]/g;
  for (const file of files) {
    for (const match of load(file).matchAll(references)) files.add("dist/ui/assets/" + match[1]);
  }
  if (![...files].some((file) => /\/index-[\w-]{8}\.js$/.test(file))) throw new Error("缺少 Vite 页面入口");
  return [...files, "dist/ui/favicon-light.svg", "dist/ui/favicon-dark.svg"];
}

const license = /^(?:licen[cs]e|notice|copying)(?:\.(?:md|txt))?$/i;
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
  return license.test(basename(file)) || /\.(?:[cm]?js|json)$/.test(file) || file === nativeBinding;
}

type LockRecord = { version: string; dev?: boolean; link?: boolean; integrity?: string };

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
  for (const file of Object.keys(graph.metafile.inputs)) {
    if (desktopEntries.includes(file)) continue;
    if (!allowedDependency(file)) throw new Error("不允许携带该依赖文件 " + file);
    modules.add(file);
    let dir = dirname(file);
    while (dir !== "." && !lock[dir]) {
      if (!boundaries.has(dir)) {
        boundaries.add(dir);
        const manifest = join(dir, "package.json");
        if (existsSync(resolve(root, manifest))) modules.add(manifest);
      }
      dir = dirname(dir);
    }
    if (packages.has(dir)) continue;
    const record = lock[dir];
    const manifest = join(dir, "package.json");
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
      if (license.test(name)) modules.add(join(dir, name));
    }
  }
  if (!modules.has(nativeBinding)) throw new Error("缺少本机 PDF 解析所需的 Apple Silicon 模块");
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

export async function desktopAssets(root: string) {
  const { modules, packages } = await nodeFiles(root);
  const ui = uiFiles((path) => readFileSync(requireFile(root, path), "utf8"));
  const files = [...desktopEntries, ...ui, ...icons, ...bundledPlugins, ...modules].sort();
  for (const file of files) requireFile(root, file);
  return { files, packages: packages.size, ui: ui.length };
}
