import { nameSchema, stateValue } from "@veloom/shared/surface/SurfaceCatalog.js";
import {
  isWorkbenchWindowId,
  MAX_DETACHED_WORKBENCH_WINDOWS,
  type DetachedWorkbenchWindowId,
  type WorkbenchWindowId,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import { z } from "zod";
import { promptAttachmentSchema } from "./IpcAttachmentSchema.js";

const emptyTuple = z.tuple([]);
const boundedId = z.string().min(1).max(512);
const boundedPath = z.string().min(1).max(4096);
const optionalBoundedPath = z.string().max(4096).optional();
const nullableBoundedId = z.string().min(1).max(512).nullable();
const nullableBoundedPath = z.string().max(4096).nullable();
const nullableBoundedTitle = z.string().max(512).nullable();
const finiteCoord = z.number().finite().min(-32_768).max(32_768);
const finiteDimension = z.number().finite().min(0).max(16_384);
const windowDimension = z.number().finite().min(100).max(16_384);

export const workbenchWindowIdSchema = z
  .string()
  .min(1)
  .max(128)
  .refine((value): value is WorkbenchWindowId => isWorkbenchWindowId(value), {
    message: "Invalid workbench window ID",
  });

export const detachedWorkbenchWindowIdSchema = z
  .string()
  .min(5)
  .max(128)
  .refine(
    (value): value is DetachedWorkbenchWindowId =>
      value.startsWith("det-") && value.length > 4 && /^det-[A-Za-z0-9_-]+$/.test(value),
    { message: "Invalid detached workbench window ID" }
  );

export const workbenchScreenPointSchema = z.strictObject({
  x: finiteCoord,
  y: finiteCoord,
});

export const workbenchBoundsSchema = z.strictObject({
  x: finiteCoord,
  y: finiteCoord,
  width: windowDimension,
  height: windowDimension,
});

export const workbenchPartialBoundsSchema = workbenchBoundsSchema.partial();

export const workbenchTabStripRectSchema = z.strictObject({
  x: finiteCoord,
  y: finiteCoord,
  width: finiteDimension,
  height: finiteDimension,
});

export const workbenchTabItemRectSchema = workbenchTabStripRectSchema.extend({
  tabId: boundedId,
  index: z.number().int().min(0).max(500).optional(),
});

export const workbenchDropZonesPayloadSchema = z.strictObject({
  windowId: workbenchWindowIdSchema,
  tabStripRect: workbenchTabStripRectSchema.nullable(),
  tabRects: z.array(workbenchTabItemRectSchema).max(200),
  rightEdgeDockRect: workbenchTabStripRectSchema.nullish(),
});

const workbenchMarkdownEditorModeSchema = z.enum(["preview", "rich", "edit", "split"]);
const workbenchArtifactPreviewLangSchema = z.enum(["html", "svg", "veloom-chart", "veloom-ui", "veloom-app"]);
const planReviewStatusSchema = z.enum(["pending", "approved", "rejected", "dismissed"]);
const workbenchOriginKindSchema = z.enum(["space", "chat"]);
const workbenchMainNavTabSchema = z.enum(["chat", "space", "loom", "other"]);
const workbenchDockTargetModeSchema = z.enum(["chat_pane", "space_file"]);
const workbenchForwardTargetSessionModeSchema = z.enum(["current", "session", "new_chat"]);

const surfaceOwnerSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("chat"),
    sessionId: boundedId,
    messageId: boundedId,
    blockId: boundedId,
  }),
  z.strictObject({
    kind: z.literal("loomi"),
    turnId: boundedId,
    domain: z.enum(["work", "personal"]),
  }),
]);

const workbenchSurfaceLocationSchema = z.strictObject({
  owner: surfaceOwnerSchema,
  slot: z.number().int().min(0).max(1024),
  quick: z.boolean().optional(),
});

const workbenchSurfaceStateSchema = z
  .record(nameSchema, stateValue)
  .refine(
    (value) =>
      Object.keys(value).length <= 64 && new TextEncoder().encode(JSON.stringify(value)).length <= 32_768
  );

const searchLocationSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("spreadsheet"),
    sheet: z.string().max(256),
    row: z.number().int().min(0).max(1_048_576),
    column: z.number().int().min(0).max(16_384),
  }),
  z.strictObject({
    kind: z.literal("pdf"),
    page: z.number().int().min(1).max(100_000),
    quote: z.string().max(4000).optional(),
  }),
  z.strictObject({
    kind: z.literal("word"),
    paragraph: z.boolean().optional(),
    block: z.number().int().min(0).max(1_000_000),
  }),
  z.strictObject({
    kind: z.literal("ppt"),
    slide: z.number().int().min(1).max(100_000),
    blockId: z.string().max(256).optional(),
  }),
  z.strictObject({
    kind: z.literal("mindmap"),
    nodeId: boundedId,
  }),
  z.strictObject({
    kind: z.literal("audio"),
    seconds: z.number().finite().min(0).max(864_000),
  }),
  z.strictObject({
    kind: z.literal("line"),
    line: z.number().int().min(1).max(10_000_000),
    column: z.number().int().min(0).max(1_000_000),
    length: z.number().int().min(0).max(1_000_000).optional(),
  }),
]);

const fileEntrySchema = z.strictObject({
  name: z.string().min(1).max(1024),
  path: boundedPath,
  relativePath: z.string().max(4096),
  isDirectory: z.boolean(),
  size: z.number().finite().min(0),
  ext: z.string().max(64),
  mtimeMs: z.number().finite().optional(),
});

export const workbenchSerializedTabSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    id: boundedId,
    kind: z.literal("guide"),
    title: z.string().max(512),
  }),
  z.strictObject({
    id: z.literal("files"),
    kind: z.literal("files"),
    title: z.string().max(512),
  }),
  z.strictObject({
    id: z.literal("changes"),
    kind: z.literal("changes"),
    title: z.string().max(512),
    initialSubTab: z.enum(["git", "drafts"]).optional(),
    subTabSeq: z.number().int().min(0).optional(),
  }),
  z.strictObject({
    id: boundedId,
    kind: z.literal("terminal"),
    title: z.string().max(512),
    ptySessionId: boundedId.optional(),
  }),
  z.strictObject({
    id: boundedId,
    kind: z.literal("browser"),
    title: z.string().max(512),
    initialUrl: z.string().max(8192),
    currentUrl: z.string().max(8192),
  }),
  z.strictObject({
    id: boundedId,
    kind: z.literal("preview"),
    title: z.string().max(512),
    entry: fileEntrySchema,
    initialMode: workbenchMarkdownEditorModeSchema,
    targetLine: z.number().int().min(1).max(10_000_000).optional(),
    location: searchLocationSchema.optional(),
    lineSeq: z.number().int().min(0).optional(),
    dirty: z.boolean().optional(),
  }),
  z.strictObject({
    id: boundedId,
    kind: z.literal("artifact"),
    location: workbenchSurfaceLocationSchema.optional(),
    lang: workbenchArtifactPreviewLangSchema,
    code: z.string().max(4 * 1024 * 1024),
    title: z.string().max(512),
  }),
  z.strictObject({
    id: boundedId,
    kind: z.literal("plan_preview"),
    reviewId: boundedId,
    sessionId: boundedId,
    title: z.string().max(512),
    summary: z.string().max(4096).optional(),
    planMarkdown: z.string().max(512 * 1024),
    status: planReviewStatusSchema,
  }),
  z.strictObject({
    id: boundedId,
    kind: z.literal("sidechat"),
    sidechatId: boundedId,
    sessionId: boundedId.optional(),
    title: z.string().max(512),
  }),
  z.strictObject({
    id: boundedId,
    kind: z.literal("subagent"),
    subagentId: boundedId,
    sessionId: boundedId.optional(),
    title: z.string().max(512),
  }),
]);

export const workbenchTransferSnapshotSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("terminal"),
    ptySessionId: boundedId,
    cwd: optionalBoundedPath,
    shell: z.string().max(256).optional(),
    cols: z.number().int().min(10).max(500).optional(),
    rows: z.number().int().min(4).max(300).optional(),
  }),
  z.strictObject({
    kind: z.literal("mindmap"),
    filePath: optionalBoundedPath,
    docJson: z
      .string()
      .max(8 * 1024 * 1024)
      .optional(),
    viewport: z
      .strictObject({
        x: z.number().finite(),
        y: z.number().finite(),
        zoom: z.number().finite().min(0.05).max(16),
      })
      .optional(),
    selectedNodeIds: z.array(boundedId).max(512).optional(),
    undoStack: z
      .array(z.string().max(2 * 1024 * 1024))
      .max(64)
      .optional(),
    redoStack: z
      .array(z.string().max(2 * 1024 * 1024))
      .max(64)
      .optional(),
  }),
  z.strictObject({
    kind: z.literal("text"),
    filePath: optionalBoundedPath,
    scrollTop: z.number().finite().min(0).optional(),
    cursorPos: z.number().int().min(0).optional(),
    selectionStart: z.number().int().min(0).optional(),
    selectionEnd: z.number().int().min(0).optional(),
    mode: workbenchMarkdownEditorModeSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("office"),
    filePath: optionalBoundedPath,
    sheetName: z.string().max(256).optional(),
    slideIndex: z.number().int().min(0).max(100_000).optional(),
    pageNumber: z.number().int().min(1).max(100_000).optional(),
    zoom: z.number().finite().min(0.1).max(10).optional(),
    scrollTop: z.number().finite().min(0).optional(),
  }),
  z.strictObject({
    kind: z.literal("browser"),
    currentUrl: z.string().max(8192),
    history: z.array(z.string().max(8192)).max(200).optional(),
    historyIndex: z.number().int().min(0).max(200).optional(),
    scrollTop: z.number().finite().min(0).optional(),
  }),
  z.strictObject({
    kind: z.literal("artifact"),
    lang: workbenchArtifactPreviewLangSchema,
    code: z
      .string()
      .max(4 * 1024 * 1024)
      .optional(),
    location: workbenchSurfaceLocationSchema.optional(),
    surfaceState: workbenchSurfaceStateSchema.optional(),
    viewMode: z.enum(["preview", "source"]).optional(),
  }),
]);

export const workbenchTransferSnapshotMapSchema = z
  .record(boundedId, workbenchTransferSnapshotSchema)
  .refine((map) => Object.keys(map).length <= 64, {
    message: "Too many transfer snapshots in a single request",
  });

export const workbenchSyncMainGroupRequestSchema = z.strictObject({
  projectId: nullableBoundedId,
  projectRoot: nullableBoundedPath,
  projectName: nullableBoundedTitle,
  activeSessionId: nullableBoundedId,
  activeSessionTitle: nullableBoundedTitle.optional(),
  mainNavTab: workbenchMainNavTabSchema.optional(),
  tabs: z.array(workbenchSerializedTabSchema).max(120),
  activeTabId: z.string().max(512),
});

export const workbenchDetachRequestSchema = z.strictObject({
  sourceWindowId: workbenchWindowIdSchema,
  tabIds: z.array(boundedId).min(1).max(120),
  activeTabId: boundedId.optional(),
  bounds: workbenchPartialBoundsSchema.optional(),
  cursorScreenPoint: workbenchScreenPointSchema.optional(),
  transferSnapshots: workbenchTransferSnapshotMapSchema.optional(),
  originKind: workbenchOriginKindSchema.optional(),
  originSessionId: nullableBoundedId.optional(),
});

export const workbenchMergeRequestSchema = z.strictObject({
  sourceWindowId: workbenchWindowIdSchema,
  targetWindowId: workbenchWindowIdSchema,
  tabIds: z.array(boundedId).min(1).max(120),
  insertIndex: z.number().int().min(0).max(500).optional(),
  activateTabId: boundedId.optional(),
  transferSnapshots: workbenchTransferSnapshotMapSchema.optional(),
});

export const workbenchDockRequestSchema = z.strictObject({
  windowId: workbenchWindowIdSchema,
  insertIndex: z.number().int().min(0).max(500).optional(),
  transferSnapshots: workbenchTransferSnapshotMapSchema.optional(),
  dockMode: workbenchDockTargetModeSchema.optional(),
  targetSessionId: nullableBoundedId.optional(),
  allowProjectSwitch: z.boolean().optional(),
  spaceFilePath: boundedPath.optional(),
});

export const workbenchCloseEmptyWindowRequestSchema = z.strictObject({
  windowId: workbenchWindowIdSchema,
});

export const workbenchOpenFileInDetachedWindowRequestSchema = z.strictObject({
  projectId: nullableBoundedId.optional(),
  projectRoot: boundedPath,
  projectName: nullableBoundedTitle.optional(),
  entry: fileEntrySchema,
  initialMode: workbenchMarkdownEditorModeSchema.optional(),
  targetLine: z.number().int().min(1).max(10_000_000).optional(),
  location: searchLocationSchema.optional(),
  sessionId: nullableBoundedId.optional(),
  originKind: workbenchOriginKindSchema.optional(),
  originSessionId: nullableBoundedId.optional(),
  bounds: workbenchPartialBoundsSchema.optional(),
  transferSnapshots: workbenchTransferSnapshotMapSchema.optional(),
  forceNewWindow: z.boolean().optional(),
});

export const workbenchFindDetachedFileRequestSchema = z.strictObject({
  projectId: nullableBoundedId.optional(),
  projectRoot: nullableBoundedPath.optional(),
  filePath: boundedPath,
  focusIfFound: z.boolean().optional(),
});

export const workbenchMoveWindowRequestSchema = z.strictObject({
  windowId: workbenchWindowIdSchema,
  x: finiteCoord,
  y: finiteCoord,
  width: windowDimension.optional(),
  height: windowDimension.optional(),
});

export const workbenchDragStartRequestSchema = z.strictObject({
  sourceWindowId: workbenchWindowIdSchema,
  mode: z.enum(["tab", "pane", "window"]),
  tabIds: z.array(boundedId).min(1).max(120),
  label: z.string().max(256),
  iconKind: z.string().max(64).optional(),
  cursorScreenPoint: workbenchScreenPointSchema.optional(),
  windowOffset: workbenchScreenPointSchema.optional(),
  previewRect: workbenchTabStripRectSchema.optional(),
});

export const workbenchDragMoveRequestSchema = z.strictObject({
  sourceWindowId: workbenchWindowIdSchema,
  cursorScreenPoint: workbenchScreenPointSchema.optional(),
});

export const workbenchDragEndRequestSchema = z.strictObject({
  sourceWindowId: workbenchWindowIdSchema,
  cancelled: z.boolean().optional(),
  cursorScreenPoint: workbenchScreenPointSchema.optional(),
  transferSnapshots: workbenchTransferSnapshotMapSchema.optional(),
});

export const workbenchForwardToChatActionSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("send_selection"),
    text: z.string().min(1).max(400_000),
    sourceLabel: z.string().max(512).optional(),
    filePath: optionalBoundedPath,
    relativePath: optionalBoundedPath,
    lineRange: z.tuple([z.number().int().min(1), z.number().int().min(1)]).optional(),
    autoSend: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal("attach_file"),
    filePath: boundedPath,
    relativePath: optionalBoundedPath,
    name: z.string().max(1024).optional(),
    attachment: promptAttachmentSchema.optional(),
    prefillText: z.string().max(100_000).optional(),
  }),
  z.strictObject({
    type: z.literal("insert_sidechat_reply"),
    sidechatId: boundedId,
    text: z.string().min(1).max(400_000),
    sessionId: boundedId.optional(),
    autoSend: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal("open_session"),
    sessionId: boundedId,
    messageId: boundedId.optional(),
    focusComposer: z.boolean().optional(),
  }),
]);

export const workbenchForwardToChatPayloadSchema = z
  .strictObject({
    sourceWindowId: workbenchWindowIdSchema,
    projectId: nullableBoundedId,
    projectRoot: nullableBoundedPath.optional(),
    projectName: nullableBoundedTitle,
    sessionId: nullableBoundedId.optional(),
    targetSessionMode: workbenchForwardTargetSessionModeSchema.optional(),
    targetSessionTitle: nullableBoundedTitle.optional(),
    focusMainWindow: z.boolean().optional(),
    action: workbenchForwardToChatActionSchema,
  })
  .superRefine((val, ctx) => {
    if (val.targetSessionMode === "session" && !val.sessionId) {
      ctx.addIssue({
        code: "custom",
        path: ["sessionId"],
        message: "sessionId is required when targetSessionMode is 'session'",
      });
    }
    if (val.targetSessionMode === "new_chat" && val.sessionId != null) {
      ctx.addIssue({
        code: "custom",
        path: ["sessionId"],
        message: "sessionId must be null or omitted when targetSessionMode is 'new_chat'",
      });
    }
  });

export const workbenchPersistedDetachedWindowSchema = z.strictObject({
  windowId: detachedWorkbenchWindowIdSchema,
  projectId: nullableBoundedId,
  projectRoot: nullableBoundedPath,
  projectName: nullableBoundedTitle,
  activeSessionId: nullableBoundedId,
  originKind: workbenchOriginKindSchema.optional(),
  originSessionId: nullableBoundedId.optional(),
  bounds: workbenchBoundsSchema,
  tabs: z.array(workbenchSerializedTabSchema).max(120),
  activeTabId: z.string().max(512),
});

export const workbenchPersistedWindowLayoutSchema = z.strictObject({
  version: z.literal(1),
  updatedAt: z.string().min(1).max(80),
  windows: z.array(workbenchPersistedDetachedWindowSchema).max(MAX_DETACHED_WORKBENCH_WINDOWS),
});

export const WORKBENCH_IPC_SCHEMAS: Readonly<Record<string, z.ZodType>> = {
  "veloom:workbench:getState": z.union([emptyTuple, z.tuple([workbenchWindowIdSchema.optional()])]),
  "veloom:workbench:syncMainGroup": z.tuple([workbenchSyncMainGroupRequestSchema]),
  "veloom:workbench:detachTabs": z.tuple([workbenchDetachRequestSchema]),
  "veloom:workbench:mergeTabs": z.tuple([workbenchMergeRequestSchema]),
  "veloom:workbench:dockWindow": z.tuple([workbenchDockRequestSchema]),
  "veloom:workbench:closeEmptyWindow": z.tuple([workbenchCloseEmptyWindowRequestSchema]),
  "veloom:workbench:openFileInDetachedWindow": z.tuple([workbenchOpenFileInDetachedWindowRequestSchema]),
  "veloom:workbench:findDetachedFile": z.tuple([workbenchFindDetachedFileRequestSchema]),
  "veloom:workbench:consumeTransfer": z.tuple([boundedId]),
  "veloom:workbench:forwardToMainChat": z.tuple([workbenchForwardToChatPayloadSchema]),
  "veloom:workbench:reportDropZones": z.tuple([workbenchDropZonesPayloadSchema]),
  "veloom:workbench:dragStart": z.tuple([workbenchDragStartRequestSchema]),
  "veloom:workbench:dragMove": z.tuple([workbenchDragMoveRequestSchema]),
  "veloom:workbench:dragEnd": z.tuple([workbenchDragEndRequestSchema]),
  "veloom:workbench:moveWindow": z.tuple([workbenchMoveWindowRequestSchema]),
  "veloom:workbench:toggleMaximizeWindow": z.tuple([workbenchCloseEmptyWindowRequestSchema]),
  "veloom:workbench:requestCloseWindow": z.tuple([workbenchCloseEmptyWindowRequestSchema]),
  "veloom:workbench:restoreLayout": z.union([
    emptyTuple,
    z.tuple([workbenchPersistedWindowLayoutSchema.optional()]),
  ]),
  "veloom:workbench:listWindows": emptyTuple,
  "veloom:terminal:attach": z.union([
    z.tuple([boundedId]),
    z.tuple([boundedId, workbenchWindowIdSchema.optional()]),
  ]),
};
