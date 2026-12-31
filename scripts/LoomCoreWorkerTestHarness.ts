import { mkdir, utimes, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { HostQuery } from "../apps/desktop/src/CoreReadSession.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { hash, type Request } from "../packages/context-loom/src/core/Contracts.js";
import type { ApiProviderProfile, MailAccountConfig } from "../packages/shared/src/Types.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { isolatedRoot, owner, samples } from "./fixtures/CoreSamples.js";

async function desktopAccess() {
  const api =
    "data:text/javascript," +
    encodeURIComponent(
      "export const net={},app={},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={}," +
        "nativeTheme={},session={},safeStorage={},screen={},nativeImage={},protocol={};" +
        "import {EventEmitter} from 'node:events'; export class Notification extends EventEmitter {" +
        "static mode='unsupported'; static isSupported(){return this.mode!=='unsupported'}; show(){" +
        "const mode=Notification.mode; if(mode==='throw') throw new Error('test');" +
        "if(mode==='fail'){this.emit('failed');this.emit('failed');return;} " +
        "this.emit('show'); this.emit('click'); this.emit('failed');this.emit('close')}}"
    );
  const imports = registerHooks({
    resolve(name, context, next) {
      return name === "electron" ? { shortCircuit: true, url: api } : next(name, context);
    },
  });
  try {
    const { findAccess, ReadSession } = await import("../apps/desktop/src/CoreAccess.js");
    const { net, dialog } = (await import(api)) as {
      net: { fetch: typeof fetch };
      dialog: typeof import("electron").dialog;
    };
    const { DesktopLoom } = await import("../apps/desktop/src/DesktopLoom.js");
    const { Notification } = (await import(api)) as { Notification: { mode: string } };
    const { showDesktopNotification } = await import("../apps/desktop/src/MainRuntime.js");
    return { findAccess, ReadSession, net, dialog, DesktopLoom, Notification, showDesktopNotification };
  } finally {
    imports.deregister();
  }
}

export const { findAccess, ReadSession, net, dialog, DesktopLoom, Notification, showDesktopNotification } =
  await desktopAccess();

export const signal = () => new AbortController().signal;
export const profile: ApiProviderProfile = {
  protocol: "openai-compatible",
  baseUrl: "https://mock.example.test/v1",
  enabled: true,
  id: "offline",
  name: "Synthetic",
  models: [fixtureModel],
  defaultModel: fixtureModel,
  apiKey: "mock-only",
  headers: { "X-Demo": "one" },
};
export const request: Request = {
  stage: "S1",
  system: "system",
  input: "synthetic",
  hash: hash("S1", "system", "synthetic"),
};
export const completion = (text: string, extra: Record<string, unknown> = {}) =>
  Response.json({
    choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }],
    model: fixtureModel,
    usage: { prompt_tokens: 31, completion_tokens: 12, total_tokens: 43 },
    ...extra,
  });
export function deferred() {
  let done!: () => void;
  const ready = new Promise<void>((resolve) => {
    done = resolve;
  });
  return { ready, done };
}
export type Pull = Extract<HostQuery, { kind: "pull" }>;

export async function runtime(t: TestContext, port = 0) {
  const root = isolatedRoot(t);
  const project = { id: "demo", name: "Demo", path: join(root, "workspace") };
  await mkdir(project.path);
  const modified = new Date(Date.now() - 60_000);
  await writeFile(join(project.path, "project.md"), samples.role);
  await utimes(join(project.path, "project.md"), modified, modified);
  const mail: MailAccountConfig = {
    id: "test",
    name: "样本邮箱",
    preset: "custom",
    email: "chen@example.test",
    imapHost: "127.0.0.1",
    imapPort: port,
    imapTls: false,
    smtpHost: "",
    smtpPort: 0,
    smtpTls: false,
    username: "chen@example.test",
    password: "mock-mail",
    enabled: true,
    hasPassword: true,
    domainScope: "work",
  };
  const prefs = {
    loomBackgroundProviderId: "api:" + profile.id,
    loomBackgroundModelId: fixtureModel,
    defaultProviderId: "api:other",
    defaultModelId: "other",
    defaultThoughtLevel: "high",
    budget: { dailyLimitUsd: 5, monthlyLimitUsd: null, pauseBackgroundOnLimit: true },
  };
  const settings = { apiKey: profile.apiKey, enabled: true, cost: 0 };
  const usage: Array<Record<string, unknown>> = [];
  const rt = {
    dataDir: join(root, "desktop", "veloom-data"),
    cachedPreferences: prefs,
    db: {
      listProjects: () => [project],
      getUsageStats: () => ({ totals: { costsByCurrency: { USD: settings.cost } } }),
      recordUsageEvent: (e: Record<string, unknown>) => usage.push(e),
    },
    configStore: {
      listApiProfiles: async () => [{ ...profile, apiKey: settings.apiKey }],
      listMailAccounts: async () => [mail],
      listMailAccountsWithSecrets: async () => [mail],
      loomSwitches: async () => ({ enabled: settings.enabled, mailEnabled: true }),
    },
  } as unknown as MainRuntime;
  const selection = { ...owner, projectIds: [project.id], mailIds: port ? [mail.id] : [] };
  return { rt, prefs, settings, selection, usage };
}
