// Local, offline Apple Silicon development package. Run npm run build first, then
// node_modules/.bin/tsx scripts/PackageDesktop.ts --output "$HOME/HES/EverCalc成果输出/<new directory>"
import { execFileSync } from "node:child_process";
import { build } from "esbuild";
import {
  constants,
  copyFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { adapterEntry, checkContent, desktopAssets, iconFile, requireFile } from "./PackageDesktopAssets.js";
import { developmentName } from "./PackageDesktopProfile.js";

const script = fileURLToPath(import.meta.url);
const root = realpathSync(resolve(dirname(script), ".."));
const base = join(homedir(), "HES", "EverCalc成果输出");
const display = "Veloom 脉络开发版（未公证）";
const bundleId = "local.veloom.loom-development";
const electron = "node_modules/electron/dist";
const stock = electron + "/Electron.app/Contents";
const calendarUsage = "在你选择并授权系统日历后，脉络只读查询所选日历，用于整理日程和提示时间冲突。";
const notice =
  [
    display,
    "仅供本机 Apple Silicon 开发测试，使用本机临时签名。未经过 Apple 公证，请勿对外分发。",
    "开发版独立保存数据库和配置，位于 ~/Library/Application Support/" + developmentName + "。",
    "不携带日常 Veloom 配置、模型凭据、工作区或测试样本。模型和插件需要单独配置。",
    "开发配置隔离不等于系统沙箱。主动选择真实文件、授权系统日历、登录第三方服务或调用本机 CLI 仍会操作真实资源。",
    "建议使用测试账号和工作区副本。请勿使用系统安全绕过指令。",
  ].join("\n") + "\n";

export function outputPath(args: string[], allowedBase = base) {
  const dir = args[1];
  if (
    args.length !== 2 ||
    args[0] !== "--output" ||
    !dir ||
    !isAbsolute(dir) ||
    resolve(dir) !== dir ||
    dirname(dir) !== allowedBase ||
    basename(dir).startsWith(".") ||
    /[\x00-\x1f:\\]/.test(dir)
  ) {
    throw new Error("请指定成果输出下全新的直接子目录 --output " + allowedBase + "/<目录名>");
  }
  return dir;
}

function write(path: string, contents: Buffer | string, mode = 0o644) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents, { flag: "wx", mode });
}

function copy(src: string, dest: string) {
  const input = requireFile(root, src);
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(input, dest, constants.COPYFILE_EXCL);
}

function readJson(file: string) {
  return JSON.parse(readFileSync(requireFile(root, file), "utf8"));
}

function plist(src: string, dest: string, props: Record<string, string>) {
  const input = requireFile(root, src);
  const original = JSON.parse(
    execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", input], { encoding: "utf8" })
  );
  delete original.ElectronAsarIntegrity;
  const xml = execFileSync("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", "-"], {
    input: JSON.stringify({ ...original, ...props }),
  });
  write(dest, xml);
}

function sign(item: string) {
  execFileSync("/usr/bin/codesign", ["--force", "--timestamp=none", "--sign", "-", item], { stdio: "pipe" });
}

// Reconstruct the known Electron layout with only its internal relative symlinks. Never
// recursively copy a developer's Electron.app, its default app, or files later dropped into it.
function frameworks(contents: string) {
  const src = stock + "/Frameworks";
  const dest = join(contents, "Frameworks");
  for (const name of ["Electron Framework", "Mantle", "ReactiveObjC", "Squirrel"]) {
    const frame = name + ".framework";
    const input = join(src, frame, "Versions/A");
    const output = join(dest, frame, "Versions/A");
    const files = [name, "Resources/Info.plist"];
    const links = [name, "Resources"];
    const binaries: string[] = [];
    if (name === "Squirrel") binaries.push("Resources/ShipIt");
    if (name === "Electron Framework") {
      files.push(
        "Libraries/vk_swiftshader_icd.json",
        "Resources/MainMenu.nib",
        "Resources/icudtl.dat",
        "Resources/chrome_100_percent.pak",
        "Resources/chrome_200_percent.pak",
        "Resources/resources.pak",
        "Resources/v8_context_snapshot.arm64.bin"
      );
      binaries.push(
        "Libraries/libffmpeg.dylib",
        "Libraries/libvk_swiftshader.dylib",
        "Helpers/chrome_crashpad_handler",
        "Helpers/app_shim_loader"
      );
      links.push("Libraries", "Helpers");
      for (const locale of readdirSync(join(root, input, "Resources"))) {
        if (/^[a-z]{2,3}(?:_[A-Za-z0-9]{2,4})?\.lproj$/.test(locale))
          files.push("Resources/" + locale + "/locale.pak");
      }
    }
    for (const file of [...files, ...binaries]) copy(join(input, file), join(output, file));
    symlinkSync("A", join(dest, frame, "Versions/Current"));
    for (const link of links) symlinkSync("Versions/Current/" + link, join(dest, frame, link));
    for (const bin of binaries) sign(join(output, bin));
    sign(join(dest, frame));
  }
  for (const role of ["", "GPU", "Plugin", "Renderer"]) {
    const suffix = " Helper" + (role ? " (" + role + ")" : "");
    const inName = "Electron" + suffix;
    const outName = developmentName + suffix;
    const input = join(src, inName + ".app/Contents");
    const output = join(dest, outName + ".app/Contents");
    copy(join(input, "MacOS", inName), join(output, "MacOS", outName));
    // Chromium's helper sandbox asks macOS for a read extension on this path.
    mkdirSync(join(output, "Resources"));
    copy(join(input, "PkgInfo"), join(output, "PkgInfo"));
    plist(join(input, "Info.plist"), join(output, "Info.plist"), {
      CFBundleName: outName,
      CFBundleExecutable: outName,
      CFBundleIdentifier: bundleId + ".helper" + (role ? "." + role.toLowerCase() : ""),
    });
    sign(dirname(output));
  }
}

export function runtimeManifest(version: string) {
  if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)) throw new Error("无法识别版本号");
  return {
    name: "veloom-loom-dev",
    productName: display,
    private: true,
    version,
    type: "module",
    main: "DevStart.js",
  };
}

export async function bootstrap() {
  const bundle = await build({
    absWorkingDir: root,
    stdin: {
      contents: [
        'import { app } from "electron";',
        'import { prepareDevelopmentSession } from "./scripts/PackageDesktopProfile.ts";',
        "try {",
        "  prepareDevelopmentSession(app);",
        '  await import("./dist/desktop/main.js");',
        "} catch (error) {",
        '  if (process.env.VELOOM_SMOKE_TEST !== "1") throw error;',
        '  console.error("VELOOM_SMOKE_START_FAILED", error);',
        "  app.exit(1);",
        "}",
      ].join("\n"),
      resolveDir: root,
    },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    write: false,
    logLevel: "silent",
    external: ["electron", "./dist/desktop/main.js"],
  });
  return bundle.outputFiles[0].text;
}

function copyAsset(file: string, app: string) {
  const dest = join(app, file);
  if (/\.(?:icns|png|node)$/.test(file)) {
    copy(file, dest);
    if (file.endsWith(".node")) sign(dest);
    return;
  }
  let content = readFileSync(requireFile(root, file), "utf8");
  checkContent(file, content);
  if (file.endsWith("/package.json")) {
    const pkg = JSON.parse(content);
    // No scripts, private registry configuration or development metadata.
    const names = ["name", "version", "type", "main", "exports", "imports", "license", "bin"];
    content =
      JSON.stringify(Object.fromEntries(names.filter((k) => k in pkg).map((k) => [k, pkg[k]]))) + "\n";
  }
  write(dest, content, file === adapterEntry ? 0o755 : 0o644);
}

// Resolve real Node exports from inside the finished app. A graph alone can miss computed
// imports or conditional "module-sync" entries and leave a signed package unable to start.
function verifyModules(app: string) {
  const entries = [
    "@agentclientprotocol/sdk",
    "@modelcontextprotocol/sdk/client/index.js",
    "@modelcontextprotocol/sdk/server/mcp.js",
    "@xmldom/xmldom",
    "zod",
    "exceljs",
    "jszip",
    "mammoth",
    "@napi-rs/canvas",
    "pdfjs-dist/legacy/build/pdf.mjs",
    "pdfjs-dist/legacy/build/pdf.worker.mjs",
  ];
  const code = [
    'import { pathToFileURL } from "node:url";',
    'const base = pathToFileURL(process.cwd() + "/node_modules/").href;',
    "for (const name of " + JSON.stringify(entries) + ") {",
    '  if (!import.meta.resolve(name).startsWith(base)) throw new Error("非包内依赖 " + name);',
    "  await import(name);",
    "}",
  ].join("\n");
  execFileSync(process.execPath, ["--no-global-search-paths", "--input-type=module", "-e", code], {
    cwd: app,
    stdio: "pipe",
    timeout: 30000,
    env: { PATH: "/usr/bin:/bin", HOME: "/var/empty", DISABLE_SYSTEM_FONTS_LOAD: "1" },
  });
}

async function packageDesktop() {
  if (process.platform !== "darwin" || process.arch !== "arm64")
    throw new Error("只支持 Apple Silicon 上的本机打包");
  const output = outputPath(process.argv.slice(2));
  if (realpathSync(base) !== base) throw new Error("成果输出目录不可重定向");
  const manifest = runtimeManifest(readJson("package.json").version);
  const runtime = readFileSync(requireFile(root, electron + "/version"), "utf8").trim();
  if (runtime !== readJson("package-lock.json").packages["node_modules/electron"].version) {
    throw new Error("Electron 与锁文件版本不一致");
  }
  const plan = await desktopAssets(root);
  const start = await bootstrap();
  mkdirSync(output, { mode: 0o700 }); // Exclusive reservation. Never merge into an existing output.
  const appBundle = join(output, display + ".app");
  const contents = join(appBundle, "Contents");
  const resources = join(contents, "Resources");
  const app = join(resources, "app");
  write(join(output, "开发测试包说明（未公证）.txt"), notice);
  copy(stock + "/MacOS/Electron", join(contents, "MacOS", developmentName));
  copy(stock + "/PkgInfo", join(contents, "PkgInfo"));
  const version = manifest.version.split("-")[0];
  plist(stock + "/Info.plist", join(contents, "Info.plist"), {
    CFBundleName: developmentName,
    CFBundleDisplayName: display,
    CFBundleIdentifier: bundleId,
    CFBundleExecutable: developmentName,
    CFBundleIconFile: "Veloom.icns",
    CFBundleShortVersionString: version,
    CFBundleVersion: version,
    NSCalendarsFullAccessUsageDescription: calendarUsage,
    NSCalendarsUsageDescription: calendarUsage,
  });
  for (const locale of readdirSync(join(root, stock, "Resources"))) {
    if (/^[a-z]{2,3}(?:_[A-Za-z0-9]{2,4})?\.lproj$/.test(locale))
      mkdirSync(join(resources, locale), { recursive: true });
  }
  copy(iconFile, join(resources, "Veloom.icns"));
  for (const file of ["LICENSE", "LICENSES.chromium.html"]) copy(join(electron, file), join(resources, file));
  frameworks(contents);
  write(join(app, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
  write(join(app, manifest.main), start);
  for (const file of plan.files) copyAsset(file, app);
  const bin = join(app, "node_modules/.bin");
  mkdirSync(bin);
  symlinkSync(relative(bin, join(app, adapterEntry)), join(bin, "codex-acp"));
  verifyModules(app);
  sign(appBundle);
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", appBundle], { stdio: "pipe" });
  console.log(
    JSON.stringify(
      {
        appBundle,
        executable: join(contents, "MacOS", developmentName),
        version: manifest.version,
        electron: runtime,
        signature: "ad hoc",
        notarized: false,
        assets: plan.files.length,
        ui: plan.ui,
        packages: plan.packages,
      },
      null,
      2
    )
  );
}

if (process.argv[1] && resolve(process.argv[1]) === script) {
  await packageDesktop().catch((error) => {
    console.error(error instanceof Error ? error.message : "开发包生成失败");
    process.exitCode = 1;
  });
}
