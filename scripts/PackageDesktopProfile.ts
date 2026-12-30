import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { App } from "electron";

export const developmentName = "VeloomLoomDev";

// The service relaunched by Electron and the UI must share this one development profile.
// A CLI user-data-dir override is only for the explicit unattended smoke, under temporary storage.
export function profilePath(smoke: boolean, supplied: string, loginHome: string, temp: string) {
  if (!smoke) {
    if (supplied) throw new Error("开发包只在烟测时允许指定临时配置目录");
    return join(loginHome, "Library", "Application Support", developmentName);
  }
  if (!isAbsolute(supplied)) throw new Error("烟测需要独立的临时 --user-data-dir");
  const absolute = resolve(supplied);
  const canonical = existsSync(absolute)
    ? realpathSync(absolute)
    : join(realpathSync(dirname(absolute)), basename(absolute));
  const allowedRoots = [realpathSync(temp)];
  if (existsSync("/tmp")) allowedRoots.push(realpathSync("/tmp"));
  if (allowedRoots.includes(canonical) || !allowedRoots.some((root) => canonical.startsWith(root + sep))) {
    throw new Error("拒绝在临时目录外运行烟测");
  }
  return canonical;
}

export function prepareDevelopmentSession(app: Pick<App, "setPath" | "commandLine">) {
  const smoke = process.env.VELOOM_SMOKE_TEST === "1";
  const explicit = process.argv.some(
    (arg) => arg === "--user-data-dir" || arg.startsWith("--user-data-dir=")
  );
  const requested = explicit ? app.commandLine.getSwitchValue("user-data-dir") : "";
  const location = profilePath(smoke, requested, smoke ? "" : userInfo().homedir, tmpdir());
  // Only an explicitly isolated smoke may keep the UI alive. Ignore positional
  // arguments after "--" and reject ambiguous duplicates of either switch.
  const end = process.argv.indexOf("--");
  const args = process.argv.slice(1, end < 0 ? undefined : end);
  const only = (name: string, value: string) =>
    args.filter((a) => a === name || a.startsWith(name + "=")).length === 1 && args.includes(value);
  const interactive =
    smoke &&
    process.env.VELOOM_INTERACTIVE_SMOKE === "1" &&
    only("--user-data-dir", "--user-data-dir=" + requested) &&
    only("--use-mock-keychain", "--use-mock-keychain") &&
    app.commandLine.hasSwitch("use-mock-keychain");
  const home = join(location, "DevHome");
  mkdirSync(location, { mode: 0o700, recursive: true });
  if (realpathSync(location) !== location) throw new Error("开发配置目录不可重定向");
  mkdirSync(home, { mode: 0o700, recursive: true });
  if (realpathSync(home) !== home) throw new Error("开发主目录不可重定向");
  app.setPath("userData", location);
  app.setPath("sessionData", location);
  // Keep CLI config discovery and automatic provider probes out of the developer's normal home.
  for (const key of Object.keys(process.env)) {
    if (
      /^(?:VELOOM_DEV_URL|VELOOM_INTERACTIVE_SMOKE|CODEX_HOME|CLAUDE_CONFIG_DIR|GEMINI_CLI_HOME|OPENCODE_CONFIG(?:_DIR)?|NAPI_RS_NATIVE_LIBRARY_PATH)$|_(?:TOKEN|API_KEY|SECRET|PASSWORD)$/i.test(
        key
      )
    ) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, {
    ...(interactive ? { VELOOM_INTERACTIVE_SMOKE: "1" } : {}),
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_STATE_HOME: join(home, ".local", "state"),
  });
}
