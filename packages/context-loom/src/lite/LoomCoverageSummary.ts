import type { DatabaseSync } from "node:sqlite";
import {
  buildSourceCoverageSummary as loomerBuildSourceCoverageSummary,
  type CategoryCoverageEntry,
  type CoverageCategoryState,
  isProjectVisibleSource,
  type SourceCoverageSummary,
} from "@loomer/core/memory";
import type { LiteDomain } from "@veloom/shared/LoomLite.js";
import { cachedNodeSqliteDriver } from "./LoomShortFts.js";

export {
  type CategoryCoverageEntry,
  type CoverageCategoryState,
  isProjectVisibleSource,
  type SourceCoverageSummary,
};

export function buildSourceCoverageSummary(
  db: DatabaseSync,
  options: {
    domain: LiteDomain;
    external: boolean;
    now: number;
    checkedSources?: readonly string[];
    truncated?: boolean;
    projectId?: string;
    sourceIds?: readonly string[];
  }
): SourceCoverageSummary {
  return loomerBuildSourceCoverageSummary(cachedNodeSqliteDriver(db), {
    ...options,
    locale: "zh-CN",
  });
}
