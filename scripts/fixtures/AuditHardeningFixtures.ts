import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import JSZip from "jszip";
import type { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";

const ELECTRON_STUB_URL =
  "data:text/javascript," +
  encodeURIComponent(
    [
      'export const app={getPath:()=>"/tmp",isPackaged:false,getAppPath:()=>"/tmp",on:()=>{},isReady:()=>false};',
      "export const net={fetch:globalThis.fetch};",
      'export const session={defaultSession:{webRequest:{onBeforeRequest:()=>{}},setProxy:async()=>{},resolveProxy:async()=>"DIRECT"}};',
      "export const protocol={handle:()=>{},registerSchemesAsPrivileged:()=>{}};",
      "export const dialog={showSaveDialog:async()=>({canceled:true}),showOpenDialog:async()=>({canceled:true,filePaths:[]})};",
      "export const shell={trashItem:async()=>{},openExternal:async()=>{},showItemInFolder:()=>{}};",
      "export const ipcMain={handle:()=>{},on:()=>{},removeHandler:()=>{}};",
      "export const globalShortcut={register:()=>false,unregister:()=>{},unregisterAll:()=>{}};",
      "export const nativeTheme={shouldUseDarkColors:false,on:()=>{}};",
      "export const safeStorage={isEncryptionAvailable:()=>false,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()};",
      "export const screen={getPrimaryDisplay:()=>({workAreaSize:{width:1280,height:800}})};",
      'export const clipboard={writeText:()=>{},readText:()=>""};',
      "export const nativeImage={createFromBuffer:()=>({isEmpty:()=>true})};",
      'export const systemPreferences={getMediaAccessStatus:()=>"granted"};',
      "export const webContents={getAllWebContents:()=>[]};",
      "export const Menu={buildFromTemplate:()=>({}),setApplicationMenu:()=>{}};",
      "export const Tray=class{};",
      "export const BrowserWindow=class{static getAllWindows(){return[];}};",
      "export const Notification=class{static isSupported(){return false;}};",
      "export default {app,net,session,protocol,dialog,shell,ipcMain,globalShortcut,nativeTheme,safeStorage,screen,clipboard,nativeImage,systemPreferences,webContents,Menu,Tray,BrowserWindow,Notification};",
    ].join("\n")
  );

let electronStubInstalled = false;

export function installElectronStubHook(): void {
  if (electronStubInstalled) return;
  electronStubInstalled = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "electron") return { shortCircuit: true, url: ELECTRON_STUB_URL };
      return nextResolve(specifier, context);
    },
  });
}

export async function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(await realpath(tmpdir()).catch(() => tmpdir()), prefix));
}

function makeBiffRec(type: number, payload: Buffer): Buffer {
  const hdr = Buffer.alloc(4);
  hdr.writeUInt16LE(type, 0);
  hdr.writeUInt16LE(payload.length, 2);
  return Buffer.concat([hdr, payload]);
}

export function buildBiff8DateWorkbook(serial: number, date1904: boolean, customFormatCode?: string): Buffer {
  const bof = Buffer.alloc(16);
  bof.writeUInt16LE(0x0600, 0);
  bof.writeUInt16LE(0x0005, 2);
  const dm = Buffer.alloc(2);
  dm.writeUInt16LE(date1904 ? 1 : 0, 0);
  const fmtRecs: Buffer[] = [];
  let dateFmtId = 14;
  if (customFormatCode) {
    dateFmtId = 164;
    const raw = Buffer.from(customFormatCode, "latin1");
    const fmt = Buffer.alloc(5 + raw.length);
    fmt.writeUInt16LE(dateFmtId, 0);
    fmt.writeUInt16LE(raw.length, 2);
    raw.copy(fmt, 5);
    fmtRecs.push(makeBiffRec(0x041e, fmt));
  }
  const xf0 = Buffer.alloc(20);
  const xf1 = Buffer.alloc(20);
  xf1.writeUInt16LE(dateFmtId, 2);
  const nameBuf = Buffer.from("Sheet1", "latin1");
  const bs = Buffer.alloc(8 + nameBuf.length);
  bs[6] = nameBuf.length;
  nameBuf.copy(bs, 8);
  const prefix = Buffer.concat([
    makeBiffRec(0x0809, bof),
    makeBiffRec(0x0022, dm),
    ...fmtRecs,
    makeBiffRec(0x00e0, xf0),
    makeBiffRec(0x00e0, xf1),
  ]);
  const bsRec = makeBiffRec(0x0085, bs);
  const eof = makeBiffRec(0x000a, Buffer.alloc(0));
  bsRec.writeUInt32LE(prefix.length + bsRec.length + eof.length, 4);
  const sBof = Buffer.alloc(16);
  sBof.writeUInt16LE(0x0600, 0);
  sBof.writeUInt16LE(0x0010, 2);
  const numDate = Buffer.alloc(14);
  numDate.writeUInt16LE(1, 4);
  numDate.writeDoubleLE(serial, 6);
  const numPlain = Buffer.alloc(14);
  numPlain.writeUInt16LE(1, 2);
  numPlain.writeDoubleLE(123.5, 6);
  return Buffer.concat([
    prefix,
    bsRec,
    eof,
    makeBiffRec(0x0809, sBof),
    makeBiffRec(0x0203, numDate),
    makeBiffRec(0x0203, numPlain),
    eof,
  ]);
}

export function buildOle2HeaderBuffer(opts: {
  sectorShift?: number;
  miniSectorShift?: number;
  numDifatSectors?: number;
  firstDifatSector?: number;
  totalSectors?: number;
}): Buffer {
  const sectorShift = opts.sectorShift ?? 9;
  const sectorSize = 1 << sectorShift;
  const buf = Buffer.alloc(((opts.totalSectors ?? 4) + 1) * sectorSize, 0);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(buf, 0);
  buf.writeUInt16LE(sectorShift, 30);
  buf.writeUInt16LE(opts.miniSectorShift ?? 6, 32);
  buf.writeUInt32LE(0xfffffffe, 48);
  buf.writeUInt32LE(4096, 56);
  buf.writeUInt32LE(0xfffffffe, 60);
  buf.writeUInt32LE(0, 64);
  buf.writeUInt32LE(opts.firstDifatSector ?? 0xfffffffe, 68);
  buf.writeUInt32LE(opts.numDifatSectors ?? 0, 72);
  for (let i = 0; i < 109; i += 1) buf.writeUInt32LE(0xffffffff, 76 + i * 4);
  return buf;
}

export function seedLoomThreeMemberAliasSources(store: LoomLiteDb, now: number): void {
  store.source({
    source_id: "mail:work",
    category: "mail",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
  });
  store.source({
    source_id: "sent:work",
    category: "sent",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
  });
  store.source({
    source_id: "cli:im",
    category: "cli",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
  });
  store.ingest({
    source_id: "sent:work",
    domain: "work",
    external_object: "sent-1",
    version_stamp: "v1",
    origin_class: "owner",
    actor_id: "owner@corp.com",
    actor_name: "Owner",
    recipient_scope: "alice@corp.com",
    title: "Q1",
    locator: "sent:1",
    raw_text: "Hi",
    metadata_json: JSON.stringify({ mail: { account: "owner@corp.com", sentBySelf: true } }),
    occurred_at: now - 3600_000,
    observed_at: now - 3600_000,
  });
  store.ingest({
    source_id: "mail:work",
    domain: "work",
    external_object: "mail-1",
    version_stamp: "v1",
    origin_class: "direct",
    actor_id: "alice@corp.com",
    actor_name: "小艾",
    recipient_scope: "owner@corp.com",
    title: "Re: Q1",
    locator: "mail:1",
    raw_text: "收到",
    metadata_json: JSON.stringify({ mail: { senderName: "小艾" } }),
    occurred_at: now - 3000_000,
    observed_at: now - 3000_000,
  });
  store.ingest({
    source_id: "cli:im",
    domain: "work",
    external_object: "im-1",
    version_stamp: "v1",
    origin_class: "direct",
    actor_id: "im_alice",
    actor_name: "小艾",
    title: "IM",
    locator: "im:1",
    raw_text: "好的",
    metadata_json: JSON.stringify({ audience: { email: "alice@corp.com", actorId: "im_alice" } }),
    occurred_at: now - 2000_000,
    observed_at: now - 2000_000,
  });
}

export function ingestPersonalCalendarEvent(
  store: LoomLiteDb,
  now: number,
  sourceId: string,
  extObj: string,
  title: string,
  startMs: number,
  attendees?: string[],
  opts?: { occurredAt?: number; durationMs?: number }
): string {
  const durationMs = opts?.durationMs ?? 1800_000;
  return store.ingest({
    source_id: sourceId,
    domain: "personal",
    external_object: extObj,
    version_stamp: "v1",
    origin_class: "direct",
    actor_id: "",
    actor_name: "",
    title,
    locator: `cal:${extObj}`,
    raw_text: title,
    metadata_json: JSON.stringify({
      calendar: {
        start: new Date(startMs).toISOString(),
        end: new Date(startMs + durationMs).toISOString(),
        ...(attendees ? { attendees } : {}),
      },
    }),
    occurred_at: opts?.occurredAt ?? startMs,
    observed_at: now,
  });
}

export function createMediaIngestTestHost(params: { dataDir: string; authProj: string; otherProj: string }) {
  const state = { workspaceNudged: false, transcribeCalled: false };
  const host = {
    dataDir: params.dataDir,
    resolveProjectFile: async (root: string, filePath: string) => ({
      verifiedRoot: await realpath(root),
      safePath: await realpath(filePath),
    }),
    getProtectedFilePatterns: async () => undefined,
    listProjects: () => [
      { id: "p-auth", path: params.authProj, name: "Auth" },
      { id: "p-other", path: params.otherProj, name: "Other" },
    ],
    transcribeAudioFile: async () => {
      state.transcribeCalled = true;
      return { ok: true, text: "hi", segments: [{ startSec: 0, endSec: 1, text: "hi" }], durationSec: 1 };
    },
    getLoomOverview: async () => ({
      enabled: true,
      options: {
        selection: { projectIds: ["p-auth"], personalProjectIds: [] },
        sources: [{ category: "workspace", account: "p-auth", localOnly: true }],
      },
    }),
    isCloudSpeechEngine: () => true,
    notifyWorkspaceChanged: async () => {
      state.workspaceNudged = true;
    },
    notifyCaptureSaved: () => {},
  };
  return { host, state };
}

export async function writeSingleEntryZip(
  zipPath: string,
  entryPath: string,
  content: string,
  unixPermissions?: number
): Promise<void> {
  const zip = new JSZip();
  zip.file(entryPath, content, unixPermissions ? { unixPermissions } : undefined);
  await writeFile(
    zipPath,
    await zip.generateAsync({ type: "nodebuffer", ...(unixPermissions ? { platform: "UNIX" } : {}) })
  );
}
