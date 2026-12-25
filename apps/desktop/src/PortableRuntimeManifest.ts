import { delimiter, join } from "node:path";
import type { PortableRuntimeSource } from "@veloom/shared/Types.js";

export const UV_VERSION = "0.7.12";
export const PORTABLE_PYTHON_VERSION = "3.12";

export const PORTABLE_CORE_PACKAGES = [
  "duckdb",
  "pandas",
  "openpyxl",
  "xlrd",
  "numpy",
  "scipy",
  "pdfplumber",
  "pypdf",
  "python-docx",
  "python-pptx",
  "pillow",
  "matplotlib",
] as const;

export type PortableCorePackage = (typeof PORTABLE_CORE_PACKAGES)[number];

/**
 * Exact pinned versions for all 12 preinstalled core analysis packages (Python 3.12 wheels).
 * Passed to `uv pip install` via `--constraint` together with `--only-binary :all:` so
 * third-party PyPI mirrors cannot serve floating versions or execute sdist `setup.py`.
 */
export const PORTABLE_CORE_PACKAGE_VERSIONS: Readonly<Record<PortableCorePackage, string>> = {
  duckdb: "1.2.2",
  pandas: "2.2.3",
  openpyxl: "3.1.5",
  xlrd: "2.0.1",
  numpy: "2.2.4",
  scipy: "1.15.2",
  pdfplumber: "0.11.6",
  pypdf: "5.4.0",
  "python-docx": "1.1.2",
  "python-pptx": "1.0.2",
  pillow: "11.1.0",
  matplotlib: "3.10.1",
};

export const PORTABLE_PIP_HARDENING_FLAGS = ["--only-binary", ":all:"] as const;

export function buildPinnedCoreConstraintsText(): string {
  return `${PORTABLE_CORE_PACKAGES.map((pkg) => `${pkg}==${PORTABLE_CORE_PACKAGE_VERSIONS[pkg]}`).join("\n")}\n`;
}

export const ESTIMATED_PORTABLE_RUNTIME_BYTES = 165 * 1024 * 1024;

export interface UvPlatformArtifact {
  archiveName: string;
  archiveKind: "tar.gz" | "zip";
  sha256: string;
  approxBytes: number;
  binaryName: "uv" | "uv.exe";
}

const UV_ARTIFACTS: Readonly<Record<string, UvPlatformArtifact>> = {
  "darwin-arm64": {
    archiveName: "uv-aarch64-apple-darwin.tar.gz",
    archiveKind: "tar.gz",
    sha256: "189108cd026c25d40fb086eaaf320aac52c3f7aab63e185bac51305a1576fc7e",
    approxBytes: 15_200_000,
    binaryName: "uv",
  },
  "darwin-x64": {
    archiveName: "uv-x86_64-apple-darwin.tar.gz",
    archiveKind: "tar.gz",
    sha256: "a338354420dba089218c05d4d585e4bcf174a65fe53260592b2af19ceec85835",
    approxBytes: 15_800_000,
    binaryName: "uv",
  },
  "win32-x64": {
    archiveName: "uv-x86_64-pc-windows-msvc.zip",
    archiveKind: "zip",
    sha256: "2cf29c8ffaa2549aa0f86927b2510008e8ca3dcd2100277d86faf437382a371b",
    approxBytes: 17_400_000,
    binaryName: "uv.exe",
  },
  "win32-arm64": {
    archiveName: "uv-aarch64-pc-windows-msvc.zip",
    archiveKind: "zip",
    sha256: "fbedfb71356d0e63c86b507cf1434a58406afe6eac77aee9d37b8282d4006e14",
    approxBytes: 16_200_000,
    binaryName: "uv.exe",
  },
  "linux-x64": {
    archiveName: "uv-x86_64-unknown-linux-gnu.tar.gz",
    archiveKind: "tar.gz",
    sha256: "735891fb553d0be129f3aa39dc8e9c4c49aaa76ec17f7dfb6a732e79a714873a",
    approxBytes: 16_500_000,
    binaryName: "uv",
  },
  "linux-arm64": {
    archiveName: "uv-aarch64-unknown-linux-gnu.tar.gz",
    archiveKind: "tar.gz",
    sha256: "23233d2e950ed8187858350da5c6803b14cbbeaef780382093bb2f2bc4ba1200",
    approxBytes: 15_800_000,
    binaryName: "uv",
  },
};

export const PYPI_MIRROR_INDICES = {
  tsinghua: "https://pypi.tuna.tsinghua.edu.cn/simple",
  aliyun: "https://mirrors.aliyun.com/pypi/simple",
  official: "https://pypi.org/simple",
} as const;

export const UV_GITHUB_RELEASE_BASE = `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}`;
export const UV_CN_MIRROR_PREFIX = "https://ghfast.top";
export const PYTHON_STANDALONE_CN_MIRROR = "https://registry.npmmirror.com/-/binary/python-build-standalone";

export function resolveUvPlatformArtifact(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): UvPlatformArtifact | null {
  return UV_ARTIFACTS[`${platform}-${arch}`] ?? null;
}

export function formatRuntimePlatformLabel(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string {
  const osName =
    platform === "darwin"
      ? "macOS"
      : platform === "win32"
        ? "Windows"
        : platform === "linux"
          ? "Linux"
          : platform;
  const archName = arch === "arm64" ? "Apple Silicon / ARM64" : arch === "x64" ? "x64" : arch;
  return `${osName} (${archName})`;
}

export interface PortableRuntimePaths {
  rootDir: string;
  tmpDir: string;
  uvBinDir: string;
  uvBinaryPath: string;
  pythonDir: string;
  venvDir: string;
  venvBinDir: string;
  venvPythonPath: string;
  cacheDir: string;
  manifestPath: string;
}

export function resolvePortableRuntimePaths(
  dataDir: string,
  platform: NodeJS.Platform = process.platform
): PortableRuntimePaths {
  const rootDir = join(dataDir, "runtime", "portable-py");
  const isWin = platform === "win32";
  const uvBinDir = join(rootDir, "bin");
  const venvDir = join(rootDir, "venv");
  const venvBinDir = join(venvDir, isWin ? "Scripts" : "bin");
  return {
    rootDir,
    tmpDir: join(rootDir, ".tmp"),
    uvBinDir,
    uvBinaryPath: join(uvBinDir, isWin ? "uv.exe" : "uv"),
    pythonDir: join(rootDir, "python"),
    venvDir,
    venvBinDir,
    venvPythonPath: join(venvBinDir, isWin ? "python.exe" : "python"),
    cacheDir: join(rootDir, "cache"),
    manifestPath: join(rootDir, "manifest.json"),
  };
}

export function buildUvDownloadCandidates(
  artifact: UvPlatformArtifact,
  source: PortableRuntimeSource,
  customOfficialBase?: string,
  customMirrorBase?: string
): Array<{ url: string; sourceLabel: string; expectedBase?: string }> {
  const officialUrl = `${(customOfficialBase ?? UV_GITHUB_RELEASE_BASE).replace(/\/+$/, "")}/${artifact.archiveName}`;
  const mirrorUrl = customMirrorBase
    ? `${customMirrorBase.replace(/\/+$/, "")}/${artifact.archiveName}`
    : `${UV_CN_MIRROR_PREFIX}/${officialUrl}`;

  if (source === "official") {
    return [
      { url: officialUrl, sourceLabel: "GitHub Releases 官方源", expectedBase: customOfficialBase },
      { url: mirrorUrl, sourceLabel: "国内加速镜像", expectedBase: customMirrorBase },
    ];
  }
  return [
    { url: mirrorUrl, sourceLabel: "国内加速镜像", expectedBase: customMirrorBase },
    { url: officialUrl, sourceLabel: "GitHub Releases 官方源", expectedBase: customOfficialBase },
  ];
}

export function resolvePypiIndexUrls(source: PortableRuntimeSource): string[] {
  if (source === "official") {
    return [PYPI_MIRROR_INDICES.official, PYPI_MIRROR_INDICES.tsinghua];
  }
  return [PYPI_MIRROR_INDICES.tsinghua, PYPI_MIRROR_INDICES.aliyun, PYPI_MIRROR_INDICES.official];
}

/**
 * Validates a PEP-508-like package specifier before passing to `uv pip install`.
 * Blocks URL installs, editable flags, option injection (`--...`), and shell metacharacters.
 */
export function isSafePythonPackageSpec(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("-") || trimmed.length > 96) return false;
  if (/[\s;|&$`\\'"()]/.test(trimmed)) return false;
  if (trimmed.includes("://") || trimmed.includes("@")) return false;
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:\[[A-Za-z0-9,_-]{1,32}\])?(?:(?:==|>=|<=|~=|!=|>|<)[A-Za-z0-9.*+-]{1,24})?$/.test(
    trimmed
  );
}

/**
 * Constructs a strictly isolated environment for portable Python / uv subprocesses:
 * sets VIRTUAL_ENV + PYTHONNOUSERSITE=1 + PYTHONUTF8=1 and strips host PYTHONPATH/PYTHONHOME
 * and Electron/Veloom internal env vars.
 */
export function buildIsolatedPythonEnv(
  paths: PortableRuntimePaths,
  baseEnv: NodeJS.ProcessEnv = process.env,
  extraEnv?: Record<string, string>,
  platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (
      k.startsWith("VELOOM_") ||
      k.startsWith("ELECTRON_") ||
      k.startsWith("CHROME_") ||
      k === "NODE_OPTIONS"
    ) {
      continue;
    }
    env[k] = v;
  }
  delete env.PYTHONHOME;
  delete env.PYTHONPATH;
  delete env.PYTHONSTARTUP;
  delete env.PYTHONUSERBASE;
  delete env.PYTHONEXECUTABLE;
  delete env.PYTHONCASEOK;
  delete env.CONDA_PREFIX;
  delete env.CONDA_DEFAULT_ENV;

  const pathDelim = platform === "win32" ? ";" : delimiter;
  const existingPath = env.PATH ?? env.Path ?? "";
  const nextPath = [paths.venvBinDir, paths.uvBinDir, existingPath].filter(Boolean).join(pathDelim);
  env.PATH = nextPath;
  if (platform === "win32") env.Path = nextPath;

  env.VIRTUAL_ENV = paths.venvDir;
  env.PYTHONNOUSERSITE = "1";
  env.PYTHONSAFEPATH = "1";
  env.PYTHONUTF8 = "1";
  env.PYTHONIOENCODING = "utf-8";
  env.MPLBACKEND = "Agg";
  env.UV_PYTHON_INSTALL_DIR = paths.pythonDir;
  env.UV_CACHE_DIR = paths.cacheDir;
  env.UV_PYTHON_PREFERENCE = "only-managed";
  env.UV_NO_PROGRESS = "1";

  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      env[k] = v;
    }
  }
  return env;
}
