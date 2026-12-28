import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { renameSyncWithWinRetry } from "@veloom/shared/WinFsHelpers.js";
import { type BrowserWindow, screen } from "electron";

export interface PersistedWindowBounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized?: boolean;
}

const DEFAULT_WIDTH = 1360;
const DEFAULT_HEIGHT = 860;
const MIN_WIDTH = 980;
const MIN_HEIGHT = 640;

function isPointVisibleOnAnyDisplay(x: number, y: number, width: number, height: number): boolean {
  try {
    const displays = screen.getAllDisplays();
    if (!displays.length) return false;
    const cx = x + Math.min(width, 200) / 2;
    const cy = y + 40;
    return displays.some(({ workArea }) => {
      return (
        cx >= workArea.x &&
        cx <= workArea.x + workArea.width &&
        cy >= workArea.y &&
        cy <= workArea.y + workArea.height
      );
    });
  } catch {
    return false;
  }
}

export function loadWindowState(dataDir: string): PersistedWindowBounds {
  const filePath = join(dataDir, "window-state.json");
  if (!existsSync(filePath)) {
    return { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT };
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<PersistedWindowBounds>;
    const width =
      typeof parsed.width === "number" && Number.isFinite(parsed.width)
        ? Math.max(MIN_WIDTH, Math.min(3840, Math.round(parsed.width)))
        : DEFAULT_WIDTH;
    const height =
      typeof parsed.height === "number" && Number.isFinite(parsed.height)
        ? Math.max(MIN_HEIGHT, Math.min(2160, Math.round(parsed.height)))
        : DEFAULT_HEIGHT;
    const maximized = parsed.maximized === true;
    if (
      typeof parsed.x === "number" &&
      typeof parsed.y === "number" &&
      Number.isFinite(parsed.x) &&
      Number.isFinite(parsed.y) &&
      isPointVisibleOnAnyDisplay(parsed.x, parsed.y, width, height)
    ) {
      return { x: Math.round(parsed.x), y: Math.round(parsed.y), width, height, maximized };
    }
    return { width, height, maximized };
  } catch {
    return { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT };
  }
}

export function saveWindowState(dataDir: string, win: BrowserWindow): void {
  if (!dataDir || win.isDestroyed() || process.env.VELOOM_SMOKE_TEST === "1") return;
  try {
    const maximized = win.isMaximized();
    const bounds = maximized ? win.getNormalBounds() : win.getBounds();
    const payload: PersistedWindowBounds = {
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.max(MIN_WIDTH, Math.round(bounds.width)),
      height: Math.max(MIN_HEIGHT, Math.round(bounds.height)),
      maximized,
    };
    const filePath = join(dataDir, "window-state.json");
    mkdirSync(dirname(filePath), { recursive: true });
    const tempPath = `${filePath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tempPath, JSON.stringify(payload, null, 2), "utf8");
      renameSyncWithWinRetry(tempPath, filePath);
    } catch {
      void moveToSystemTrash(tempPath).catch(() => {});
    }
  } catch {
    // ignore non-fatal window bounds persistence failure
  }
}

export function attachWindowStatePersistence(dataDir: string, win: BrowserWindow): void {
  if (!dataDir || process.env.VELOOM_SMOKE_TEST === "1") return;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const scheduleSave = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      saveWindowState(dataDir, win);
    }, 350);
  };
  win.on("resize", scheduleSave);
  win.on("move", scheduleSave);
  win.on("maximize", scheduleSave);
  win.on("unmaximize", scheduleSave);
  win.on("close", () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    saveWindowState(dataDir, win);
  });
}
