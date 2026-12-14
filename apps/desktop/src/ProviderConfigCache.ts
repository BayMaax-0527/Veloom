import { resolve } from "node:path";
import type { ProviderConfigState, ProviderId } from "../../../packages/shared/src/Types.js";

interface ProjectProviderConfig {
  state?: ProviderConfigState;
  pending?: Promise<ProviderConfigState>;
}

export class ProviderConfigCache {
  private readonly projectsByProvider = new Map<ProviderId, Map<string, ProjectProviderConfig>>();

  scope(providerId: ProviderId, projectPath: string): ProjectProviderConfig {
    let projects = this.projectsByProvider.get(providerId);
    if (!projects) {
      projects = new Map();
      this.projectsByProvider.set(providerId, projects);
    }
    const key = providerId.startsWith("api:") ? "" : resolve(projectPath);
    let scope = projects.get(key);
    if (!scope) {
      scope = {};
      projects.set(key, scope);
    }
    return scope;
  }

  anyState(providerId: ProviderId): ProviderConfigState | null {
    const projects = this.projectsByProvider.get(providerId);
    if (!projects) return null;
    for (const entry of projects.values()) {
      if (entry.state) return entry.state;
    }
    return null;
  }

  delete(providerId: ProviderId): void {
    this.projectsByProvider.delete(providerId);
  }

  clear(): void {
    this.projectsByProvider.clear();
  }
}
