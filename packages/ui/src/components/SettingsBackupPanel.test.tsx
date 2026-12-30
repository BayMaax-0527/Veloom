import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PREFERENCES as DEFAULT_APP_PREFERENCES } from "../app/AppTypes.js";
import type { ProjectRecord, StorageBreakdownResult } from "../../../shared/src/Types.js";
import { SettingsDataStorageSection } from "./SettingsDataStorageSection.js";

const SAMPLE_PROJECT: ProjectRecord = {
  id: "proj-alpha",
  name: "Alpha Workspace",
  path: "/tmp/projects/alpha",
  createdAt: "2026-12-28T00:00:00Z",
  lastOpenedAt: "2026-12-28T00:00:00Z",
};

const BASE_STORAGE: StorageBreakdownResult & { lastBackupPartial?: boolean } = {
  dataDir: "/tmp/veloom-data",
  databaseBytes: 10240,
  loomBytes: 2048,
  cacheAndDraftsBytes: 1024,
  backupsBytes: 4096,
  totalBytes: 17408,
  sessionCount: 4,
  loomSessionCount: 2,
  backupSessionsByProject: { "proj-alpha": { all: 3, loom: 1 } },
  scheduledRunCount: 1,
  autoBackupCount: 1,
  lastAutoBackupAt: "2026-12-28T01:00:00Z",
  autoBackupDir: "/tmp/veloom-data/auto-backups",
  autoBackupInAppData: true,
  lastBackupPartial: false,
};

function installMockVeloom(overrides: Record<string, unknown> = {}) {
  const settings = {
    getStorageBreakdown: vi.fn(async () => BASE_STORAGE),
    cleanupStorage: vi.fn(async () => ({ ok: true, freedBytes: 0, prunedRuns: 0 })),
    runAutoBackupNow: vi.fn(async () => ({ ok: true, fileCount: 5, totalCopies: 1 })),
    openDataDir: vi.fn(async () => ({ ok: true, path: BASE_STORAGE.dataDir })),
    openBackupDir: vi.fn(async () => ({ ok: true, path: BASE_STORAGE.autoBackupDir })),
    pickBackupDir: vi.fn(async () => ({ ok: true, dir: "/tmp/external-backups", insideProject: false })),
    listBackups: vi.fn(async () => ({
      dir: BASE_STORAGE.autoBackupDir!,
      isCustom: false,
      insideAppData: true,
      items: [],
      projectItems: [],
    })),
    inspectBackup: vi.fn(async () => ({
      ok: true,
      filePath: "/tmp/external-backups/full.vbackup",
      encrypted: true,
      scope: "global" as const,
      schema: "veloom-backup-encrypted-v1",
    })),
    exportBackup: vi.fn(async () => ({
      ok: true,
      savedPath: "/tmp/projects/alpha/.veloom-backups/project.vbackup",
      fileCount: 1,
      omittedCount: 0,
      encrypted: true,
      scope: "project" as const,
    })),
    restoreBackup: vi.fn(async () => ({
      ok: true,
      restoredFiles: 6,
      encrypted: true,
      scope: "global" as const,
      restoredProjects: [
        { id: "proj-missing", name: "已移动项目", path: "/old/machine/proj", pathMissing: true },
      ],
    })),
    exportDiagnostics: vi.fn(async () => ({ ok: true })),
    pickDirectory: vi.fn(async () => "/tmp/new-target"),
    ...overrides,
  };
  (window as unknown as { veloom: unknown }).veloom = {
    settings,
    projects: {
      rebindPath: vi.fn(async () => ({
        ok: true,
        project: { ...SAMPLE_PROJECT, id: "proj-missing", name: "已移动项目", path: "/tmp/rebound" },
      })),
    },
    quickInbox: {
      listDays: vi.fn(async () => []),
    },
    loom2: {
      inbox: {
        listDates: vi.fn(async () => []),
      },
    },
  };
  return settings;
}

describe("SettingsDataStorageSection lossless backup & sovereignty UI", () => {
  beforeEach(() => {
    cleanup();
  });

  afterEach(() => {
    cleanup();
  });

  it("warns when backup directory is inside app data and allows switching to external folder", async () => {
    const settings = installMockVeloom();
    const onUpdatePreferences = vi.fn(async () => DEFAULT_APP_PREFERENCES);
    render(
      <SettingsDataStorageSection
        preferences={DEFAULT_APP_PREFERENCES}
        onUpdatePreferences={onUpdatePreferences}
        project={SAMPLE_PROJECT}
      />
    );

    expect(await screen.findByText(/位于应用数据目录内/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "选择目录" }));

    await waitFor(() => {
      expect(settings.pickBackupDir).toHaveBeenCalledTimes(1);
      expect(onUpdatePreferences).toHaveBeenCalledWith({
        autoBackup: { backupDir: "/tmp/external-backups" },
      });
    });
  });

  it("validates passphrase for encrypted single-project export and invokes exportBackup with options", async () => {
    const settings = installMockVeloom();
    render(
      <SettingsDataStorageSection
        preferences={DEFAULT_APP_PREFERENCES}
        onUpdatePreferences={vi.fn(async () => DEFAULT_APP_PREFERENCES)}
        project={SAMPLE_PROJECT}
      />
    );

    await screen.findByText("仅当前项目");
    expect(await screen.findByText(/对话范围 全部对话（4 个会话）/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "仅当前项目" }));
    expect(await screen.findByText(/对话范围 全部对话（3 个会话）/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /加密/ }));

    // Short passphrase rejected inline
    fireEvent.change(screen.getByPlaceholderText("输入备份口令（至少 8 位）"), {
      target: { value: "123" },
    });
    fireEvent.click(screen.getByRole("button", { name: "导出备份" }));
    expect(screen.getByText("加密口令至少需要 8 个字符")).toBeTruthy();
    expect(settings.exportBackup).not.toHaveBeenCalled();

    // Matching valid passphrase succeeds
    fireEvent.change(screen.getByPlaceholderText("输入备份口令（至少 8 位）"), {
      target: { value: "strong-pass-99" },
    });
    fireEvent.change(screen.getByPlaceholderText("再次确认口令"), {
      target: { value: "strong-pass-99" },
    });
    fireEvent.click(screen.getByRole("button", { name: "导出备份" }));

    await waitFor(() => {
      expect(settings.exportBackup).toHaveBeenCalledWith({
        scope: "project",
        projectId: "proj-alpha",
        encrypted: true,
        passphrase: "strong-pass-99",
      });
    });
  });

  it("prompts for passphrase on encrypted restore and surfaces one-click Rebind for missing restored projects", async () => {
    const settings = installMockVeloom();
    const onRebindProject = vi.fn(async () => ({
      ...SAMPLE_PROJECT,
      id: "proj-missing",
      name: "已移动项目",
      path: "/tmp/rebound",
      pathMissing: false,
    }));

    render(
      <SettingsDataStorageSection
        preferences={DEFAULT_APP_PREFERENCES}
        onUpdatePreferences={vi.fn(async () => DEFAULT_APP_PREFERENCES)}
        project={SAMPLE_PROJECT}
        onRebindProject={onRebindProject}
      />
    );

    await screen.findByRole("button", { name: "从备份恢复" });
    fireEvent.click(screen.getByRole("button", { name: "从备份恢复" }));

    const passInput = await screen.findByPlaceholderText("输入备份口令");
    fireEvent.change(passInput, { target: { value: "strong-pass-99" } });
    fireEvent.click(screen.getByRole("button", { name: "开始还原" }));

    await waitFor(() => {
      expect(settings.restoreBackup).toHaveBeenCalledWith({
        filePath: "/tmp/external-backups/full.vbackup",
        passphrase: "strong-pass-99",
      });
    });

    const rebindBtn = await screen.findByRole("button", { name: "重新关联文件夹" });
    fireEvent.click(rebindBtn);
    await waitFor(() => {
      expect(onRebindProject).toHaveBeenCalledWith("proj-missing");
    });
  });
});
