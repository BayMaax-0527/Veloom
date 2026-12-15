import { join } from "node:path";
import { ConfigStore } from "../../packages/config-store/src/Store.js";
import { decodeApiProfile, readApiProfilesOp } from "../../packages/config-store/src/StoreProfiles.js";
import { createElectronSecretCodec } from "../../apps/desktop/src/MainRuntime.js";
import { coreProvider } from "../../apps/desktop/src/CoreProvider.js";

/** Opt-in diagnostics only. Read encrypted configuration without triggering a profile migration. */
export async function selectedProfile() {
  const config = process.env.VELOOM_EVAL_CONFIG;
  if (!config) throw new Error("未提供本轮测试获准使用的配置目录");
  const codec = createElectronSecretCodec();
  const store = new ConfigStore(config, join(process.cwd(), "plugins"), codec);
  const prefs = await store.getAppPreferences();
  const id = prefs.loomBackgroundProviderId;
  const model = prefs.loomBackgroundModelId;
  if (id !== "api:opencode" || model !== process.env.VELOOM_EVAL_MODEL || !model)
    throw new Error("配置与锁定的测试模型不一致");
  const profiles = await readApiProfilesOp(join(config, "api-providers.json"), codec, true);
  const { profile: found, thoughtLevel } = coreProvider(prefs, profiles);
  if (!found) throw new Error("所选的模型服务不可用");
  const profile = decodeApiProfile(found, codec);
  if (!profile.apiKey || profile.credentialsUnavailable) throw new Error("加密配置暂时不可用");
  return { profile, model, thoughtLevel };
}
