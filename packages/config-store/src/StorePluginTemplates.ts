import { createHash } from "node:crypto";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { sharedLogger } from "@veloom/shared/StructuredLogger.js";
import type { PluginManifest } from "@veloom/shared/Types.js";
import type { RawPluginJson } from "./StoreHelpers.js";
import { invalidateMcpGrants, readMcpFile } from "./StoreMcp.js";
import {
  installImportedPlugin,
  readPluginState,
  togglePluginOp,
  togglePluginUnlocked,
  writePluginState,
  type StorePluginContext,
} from "./StorePlugins.js";

async function pluginMcpIdsLocal(ctx: StorePluginContext, plugin: PluginManifest): Promise<string[]> {
  const { mcpServers } = await readMcpFile(ctx.mcpFilePath);
  return (plugin.mcpServers ?? []).map((server) => server.id).filter((id) => !Object.hasOwn(mcpServers, id));
}

export function installConnectorTemplateOp(
  ctx: StorePluginContext,
  templateName: string,
  expectedPluginId?: string
): Promise<{
  installedPluginId: string;
  created: boolean;
  enabledChanged: boolean;
  plugins: PluginManifest[];
}> {
  return ctx.serialize(async () => {
    const cleanTemplate = templateName.trim();
    if (!/^[a-z0-9_]+$/i.test(cleanTemplate)) {
      throw new Error("无效的连接器模板标识");
    }
    const templateDir = join(ctx.bundledPluginsDir, "templates", cleanTemplate);
    const rawText = await readFile(join(templateDir, "plugin.json"), "utf8").catch(() => {
      throw new Error(`未找到官方连接器模板「${cleanTemplate}」`);
    });
    const parsed = JSON.parse(rawText) as Partial<RawPluginJson>;
    if (typeof parsed.id !== "string" || !parsed.id || typeof parsed.name !== "string" || !parsed.name) {
      throw new Error("连接器模板缺少有效的 id 或 name 字段");
    }
    if (expectedPluginId && parsed.id !== expectedPluginId) {
      throw new Error("连接器模板标识与市场条目不匹配");
    }
    const existing = (await ctx.listPlugins()).find((plugin) => plugin.id === parsed.id);
    if (existing) {
      const before = await readPluginState(ctx.pluginStatePath);
      const enabledChanged = !existing.enabled;
      if (enabledChanged) {
        await writePluginState(ctx.pluginStatePath, {
          ...before,
          enabled: { ...before.enabled, [parsed.id]: true },
        });
      }
      return {
        installedPluginId: parsed.id,
        created: false,
        enabledChanged,
        plugins: await ctx.listPlugins(),
      };
    }
    const dirName = parsed.id.replace(/[^a-zA-Z0-9._-]+/g, "-");
    const installed = await installImportedPlugin(ctx, parsed.id, dirName, undefined, (stage) =>
      cp(templateDir, stage, { recursive: true, force: false, errorOnExist: true })
    );
    return {
      installedPluginId: installed.importedPluginId,
      created: true,
      enabledChanged: true,
      plugins: installed.plugins,
    };
  });
}

export function deleteUserPluginOp(ctx: StorePluginContext, id: string): Promise<PluginManifest[]> {
  return ctx.serialize(async () => {
    const plugins = await ctx.listPlugins();
    const target = plugins.find((p) => p.id === id);
    if (!target) return plugins;
    if (target.bundled) throw new Error("内置插件不能删除，仅支持关闭停用");
    const userPluginsRoot = resolve(join(ctx.configDir, "plugins"));
    const pluginDir = resolve(dirname(target.path));
    const rel = relative(userPluginsRoot, pluginDir);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`)) {
      throw new Error("目标插件路径超出用户插件目录范围");
    }
    await invalidateMcpGrants(ctx.mcpTokensPath, await pluginMcpIdsLocal(ctx, target));
    await moveToSystemTrash(pluginDir);
    const state = await readPluginState(ctx.pluginStatePath);
    delete state.enabled[id];
    delete state.settings[id];
    await writePluginState(ctx.pluginStatePath, state);
    return ctx.listPlugins();
  });
}

export interface RepoPluginInstallInput {
  pluginId: string;
  templateName: string;
  repoUrl: string;
  repoBranch: string;
  repoSubdir: string;
  files: string[];
  fileSha256?: Record<string, string>;
}

function sha256Text(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export async function installRepoPluginOp(
  ctx: StorePluginContext,
  spec: RepoPluginInstallInput,
  fetchImpl: typeof fetch = fetch
): Promise<{
  installedPluginId: string;
  created: boolean;
  enabledChanged?: boolean;
  source: "remote" | "template_fallback" | "existing";
  plugins: PluginManifest[];
}> {
  const cleanId = spec.pluginId.trim();
  const cleanTemplate = spec.templateName.trim();
  const repoBase = spec.repoUrl.trim().replace(/\/+$/, "");
  const branch = spec.repoBranch.trim().replace(/^\/+|\/+$/g, "") || "main";
  const subdir = spec.repoSubdir.trim().replace(/^\/+|\/+$/g, "");
  if (!cleanId || !/^[a-zA-Z0-9._-]+$/.test(cleanId)) {
    throw new Error("无效的插件标识");
  }
  const parsedRepo = URL.parse(repoBase);
  if (!parsedRepo || parsedRepo.protocol !== "https:") {
    throw new Error("远端插件仓库仅支持 HTTPS 地址");
  }
  if (!Array.isArray(spec.files) || !spec.files.includes("plugin.json")) {
    throw new Error("远端插件清单必须包含 plugin.json");
  }

  const preExisting = (await ctx.listPlugins()).find((p) => p.id === cleanId);
  if (preExisting) {
    let enabledChanged = false;
    if (!preExisting.enabled) {
      await togglePluginOp(ctx, cleanId, true);
      enabledChanged = true;
    }
    return {
      installedPluginId: cleanId,
      created: false,
      enabledChanged,
      source: "existing",
      plugins: await ctx.listPlugins(),
    };
  }

  const downloaded = new Map<string, string>();
  let remoteOk = true;
  try {
    const templateDir = /^[a-z0-9_]+$/i.test(cleanTemplate)
      ? join(ctx.bundledPluginsDir, "templates", cleanTemplate)
      : null;
    await Promise.all(
      spec.files.map(async (rawRel) => {
        const relFile = rawRel.trim().replace(/^\/+/, "");
        if (
          !relFile ||
          relFile.includes("\\") ||
          relFile.split("/").some((seg) => !seg || seg === "." || seg === "..")
        ) {
          throw new Error(`非法的插件相对文件路径：${rawRel}`);
        }
        const pinnedHash = spec.fileSha256?.[relFile]?.trim().toLowerCase();
        const expectedHash =
          pinnedHash ||
          (templateDir ? sha256Text(await readFile(join(templateDir, ...relFile.split("/")), "utf8")) : "");
        if (!expectedHash) {
          throw new Error(`缺少 ${relFile} 的完整性校验摘要，拒绝执行未验证远端代码`);
        }
        const remoteFileUrl = `${repoBase}/raw/${branch}/${subdir ? `${subdir}/` : ""}${relFile}`;
        const res = await fetchImpl(remoteFileUrl, {
          signal: AbortSignal.timeout(8_000),
          headers: { Accept: "text/plain, application/json, */*" },
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} when fetching ${relFile}`);
        }
        const text = await res.text();
        if (!text.trim()) throw new Error(`Empty file ${relFile}`);
        if (sha256Text(text) !== expectedHash) {
          throw new Error(`远端文件 ${relFile} 完整性校验不匹配，已拒绝安装并回退至本地签名模板`);
        }
        downloaded.set(relFile, text);
      })
    );
    const parsedManifest = JSON.parse(downloaded.get("plugin.json") ?? "{}") as Partial<RawPluginJson>;
    if (parsedManifest.id !== cleanId || !parsedManifest.name) {
      throw new Error("远端 plugin.json 标识校验不匹配");
    }
  } catch (err) {
    remoteOk = false;
    sharedLogger.info("config-store", "远端仓库拉取插件未命中，自动回退至内置仓库模板安装", {
      pluginId: cleanId,
      reason: err instanceof Error ? err.message : String(err),
    });
  }

  if (remoteOk && downloaded.size === spec.files.length) {
    return ctx.serialize(async () => {
      const again = (await ctx.listPlugins()).find((p) => p.id === cleanId);
      if (again) {
        let enabledChanged = false;
        let plugins: PluginManifest[];
        if (!again.enabled) {
          plugins = await togglePluginUnlocked(ctx, cleanId, true);
          enabledChanged = true;
        } else {
          plugins = await ctx.listPlugins();
        }
        return {
          installedPluginId: cleanId,
          created: false,
          enabledChanged,
          source: "existing" as const,
          plugins,
        };
      }
      const dirName = cleanId.replace(/[^a-zA-Z0-9._-]+/g, "-");
      const installed = await installImportedPlugin(ctx, cleanId, dirName, undefined, async (stage) => {
        for (const [relFile, content] of downloaded.entries()) {
          const dest = join(stage, ...relFile.split("/"));
          await mkdir(dirname(dest), { recursive: true });
          await writeFile(dest, content, "utf8");
        }
      });
      return {
        installedPluginId: installed.importedPluginId,
        created: true,
        enabledChanged: true,
        source: "remote" as const,
        plugins: installed.plugins,
      };
    });
  }

  const fallback = await installConnectorTemplateOp(ctx, spec.templateName, cleanId);
  return {
    installedPluginId: fallback.installedPluginId,
    created: fallback.created,
    enabledChanged: fallback.enabledChanged,
    source: "template_fallback",
    plugins: fallback.plugins,
  };
}
